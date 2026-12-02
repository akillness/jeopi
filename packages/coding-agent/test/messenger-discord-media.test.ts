import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "jeopi-agent-core";
import type { AssistantMessage, Context, ImageContent, UserMessage } from "jeopi-ai";
import { AssistantMessageEventStream } from "jeopi-ai/utils/event-stream";
import { getBundledModel } from "jeopi-catalog/models";
import { ModelRegistry } from "jeopi-cli/config/model-registry";
import { ExtensionRuntime } from "jeopi-cli/extensibility/extensions/loader";
import * as sdk from "jeopi-cli/sdk";
import { AgentSession, type AgentSessionEvent } from "jeopi-cli/session/agent-session";
import { AuthStorage } from "jeopi-cli/session/auth-storage";
import { convertToLlm } from "jeopi-cli/session/messages";
import { EventBus } from "jeopi-cli/utils/event-bus";
import { createDiscordAdapter, type DiscordClock } from "../src/messenger/discord";
import { isMessengerMessageAllowed } from "../src/messenger/gateway";
import { createLiveDiscordBridge } from "../src/messenger/live-session";
import { MAX_DISCORD_MEDIA_BYTES, prepareDiscordMediaInput, validateDiscordMediaUrl } from "../src/messenger/media";
import { createMessengerSessionBridge } from "../src/messenger/session";
import type { MessengerConfig, MessengerMessage } from "../src/messenger/types";
import { createAssistantMessage } from "./helpers/agent-session-setup";

const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const TINY_PNG_BYTES = Buffer.from(TINY_PNG_BASE64, "base64");
const TINY_GIF_BASE64 = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const TINY_GIF_BYTES = Buffer.from(TINY_GIF_BASE64, "base64");

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await fs.rm(dir, { recursive: true, force: true });
	}
});

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	await fs.chmod(dir, 0o700);
	tempDirs.push(dir);
	return dir;
}

function makeDiscordConfig(artifactDir?: string): MessengerConfig {
	return {
		cwd: "/tmp",
		sessionDir: "/tmp/sessions",
		toolNames: [],
		platforms: {
			discord: {
				tokenEnv: "DISCORD_BOT_TOKEN",
				allowedUserIds: ["user-1"],
				allowedChannelIds: ["chan-1"],
				...(artifactDir ? { artifactDir } : {}),
			},
		},
	};
}

function makeDiscordMessage(overrides: Partial<MessengerMessage> = {}): MessengerMessage {
	return {
		platform: "discord",
		accountId: "bot-42",
		channelId: "chan-1",
		senderId: "user-1",
		messageId: "msg-1",
		text: "",
		direct: true,
		mentioned: false,
		...overrides,
	};
}

const NOOP_CLOCK: DiscordClock = { random: () => 0, schedule: () => () => {} };

class FakeDiscordSocket extends EventTarget {
	readyState: number = WebSocket.OPEN;
	sent: unknown[] = [];
	closed = false;

	send(data: string): void {
		const parsed = JSON.parse(data) as { op?: number };
		this.sent.push(parsed);
		if (parsed.op === 2) {
			queueMicrotask(() => {
				this.dispatchEvent(
					new MessageEvent("message", {
						data: JSON.stringify({
							op: 0,
							s: 1,
							t: "READY",
							d: {
								session_id: "sess-1",
								resume_gateway_url: "wss://gateway.discord.gg",
								user: { id: "bot-42" },
							},
						}),
					}),
				);
			});
		}
	}

	close(code = 1000, reason = ""): void {
		if (this.closed) return;
		this.closed = true;
		this.readyState = WebSocket.CLOSED;
		this.dispatchEvent(new CloseEvent("close", { code, reason }));
	}

	emitHello(): void {
		this.dispatchEvent(
			new MessageEvent("message", {
				data: JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }),
			}),
		);
	}

	emitMessageCreate(payload: Record<string, unknown>, seq = 2): void {
		this.dispatchEvent(
			new MessageEvent("message", {
				data: JSON.stringify({ op: 0, s: seq, t: "MESSAGE_CREATE", d: payload }),
			}),
		);
	}
}

function makeFakeWebSocket(socket: FakeDiscordSocket): typeof WebSocket {
	function BoundSocket(_url: string | URL): FakeDiscordSocket {
		queueMicrotask(() => socket.emitHello());
		return socket;
	}
	return BoundSocket as unknown as typeof WebSocket;
}

async function flushMicrotasks(turns = 12): Promise<void> {
	for (let i = 0; i < turns; i++) {
		await Bun.sleep(10);
	}
}

describe("Discord media allowlist gating", () => {
	it("accepts media-only Discord messages without artifactDir configured", () => {
		const config = makeDiscordConfig(undefined);
		expect(
			isMessengerMessageAllowed(
				makeDiscordMessage({
					text: "",
					attachments: [
						{
							url: "https://cdn.discordapp.com/attachments/1/2/photo.png",
							filename: "photo.png",
							size: TINY_PNG_BYTES.byteLength,
							contentType: "image/png",
						},
					],
				}),
				config,
			),
		).toBe(true);
		expect(
			isMessengerMessageAllowed(
				makeDiscordMessage({
					text: "",
					embeds: [{ title: "Preview", image: { proxyUrl: "https://images-ext-1.discordapp.net/x.png" } }],
				}),
				config,
			),
		).toBe(true);
		expect(
			isMessengerMessageAllowed(
				makeDiscordMessage({
					text: "",
					stickers: [
						{
							id: "1234567890",
							name: "wave",
							format: "png",
							url: "https://media.discordapp.net/stickers/1234567890.png",
						},
					],
				}),
				config,
			),
		).toBe(true);
		expect(
			isMessengerMessageAllowed(
				makeDiscordMessage({
					text: "",
					forwarded: [{ text: "forwarded content" }],
				}),
				config,
			),
		).toBe(true);
		expect(isMessengerMessageAllowed(makeDiscordMessage({ text: "   " }), config)).toBe(false);
		expect(
			isMessengerMessageAllowed(
				makeDiscordMessage({
					platform: "telegram",
					text: "",
					attachments: [
						{
							url: "https://cdn.discordapp.com/attachments/1/2/photo.png",
							filename: "photo.png",
							size: 10,
						},
					],
				}),
				{
					...config,
					platforms: {
						telegram: { tokenEnv: "TG", allowedUserIds: ["user-1"] },
					},
				},
			),
		).toBe(false);
	});
});

describe("Discord adapter media extraction and reply enrichment", () => {
	it("extracts full attachment metadata, embeds, stickers, forwarded snapshots, and filters malformed entries", async () => {
		const socket = new FakeDiscordSocket();
		const received: MessengerMessage[] = [];
		const adapter = createDiscordAdapter(
			{ tokenEnv: "DISCORD_BOT_TOKEN", allowedUserIds: ["user-1"] },
			{ DISCORD_BOT_TOKEN: "token" },
			{
				fetch: (async input => {
					const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
					if (url.endsWith("/users/@me")) {
						return Response.json({ id: "bot-42", bot: true });
					}
					if (url.endsWith("/gateway/bot")) {
						return Response.json({ url: "wss://gateway.discord.gg" });
					}
					throw new Error(`Unexpected fetch: ${url}`);
				}) as typeof fetch,
				WebSocket: makeFakeWebSocket(socket),
				clock: NOOP_CLOCK,
			},
		);
		const controller = new AbortController();
		const running = adapter.start(async msg => {
			received.push(msg);
		}, controller.signal);
		await flushMicrotasks();

		// 1. Rich attachment + voice message + malformed attachment + embed + stickers
		socket.emitMessageCreate(
			{
				id: "m-rich",
				channel_id: "dm-1",
				author: { id: "user-1" },
				content: "",
				flags: 1 << 13,
				attachments: [
					{
						url: "https://cdn.discordapp.com/attachments/1/2/pic.png",
						proxy_url: "https://media.discordapp.net/attachments/1/2/pic.png",
						filename: "pic.png",
						size: TINY_PNG_BYTES.byteLength,
						content_type: "image/png",
						width: 640,
						height: 480,
						description: "architecture diagram",
					},
					{
						url: "https://cdn.discordapp.com/attachments/1/2/voice-message.ogg",
						filename: "voice-message.ogg",
						size: 4096,
						content_type: "audio/ogg",
						duration_secs: 4.5,
						waveform: "AAAA",
					},
					{ url: "", filename: "broken.png", size: 10 },
					{ bad: true },
				],
				embeds: [
					{
						type: "gifv",
						title: "Reaction",
						url: "https://tenor.com/view/123",
						thumbnail: {
							url: "https://media.tenor.com/a.png",
							proxy_url: "https://images-ext-1.discordapp.net/external/abc/a.png",
							width: 320,
							height: 240,
						},
					},
				],
				sticker_items: [
					{ id: "123456789012345678", name: "party", format_type: 1 },
					{ id: "987654321098765432", name: "anim", format_type: 3 },
					{ id: "../traversal", name: "bad", format_type: 1 },
				],
			},
			2,
		);

		// 2. Forwarded message with empty outer content
		socket.emitMessageCreate(
			{
				id: "m-fwd",
				channel_id: "dm-1",
				author: { id: "user-1" },
				content: "",
				message_reference: { type: 1, message_id: "orig-1", channel_id: "other-chan" },
				message_snapshots: [
					{
						message: {
							content: "Forwarded bug report",
							attachments: [
								{
									url: "https://cdn.discordapp.com/attachments/9/8/bug.png",
									filename: "bug.png",
									size: 512,
									content_type: "image/png",
								},
							],
						},
					},
				],
			},
			3,
		);

		// 3. Embedded referenced_message mismatch is ignored
		socket.emitMessageCreate(
			{
				id: "m-mismatch",
				type: 19,
				channel_id: "dm-1",
				author: { id: "user-1" },
				content: "check this",
				message_reference: { message_id: "expected-id", channel_id: "dm-1" },
				referenced_message: { id: "wrong-id", content: "spoofed", author: { id: "other" } },
			},
			4,
		);

		await flushMicrotasks();
		controller.abort();
		await running;

		expect(received).toHaveLength(3);
		const rich = received[0];
		expect(rich.attachments).toEqual([
			{
				url: "https://cdn.discordapp.com/attachments/1/2/pic.png",
				proxyUrl: "https://media.discordapp.net/attachments/1/2/pic.png",
				filename: "pic.png",
				size: TINY_PNG_BYTES.byteLength,
				contentType: "image/png",
				width: 640,
				height: 480,
				description: "architecture diagram",
				isVoiceMessage: true,
			},
			{
				url: "https://cdn.discordapp.com/attachments/1/2/voice-message.ogg",
				filename: "voice-message.ogg",
				size: 4096,
				contentType: "audio/ogg",
				durationSecs: 4.5,
				isVoiceMessage: true,
			},
		]);
		expect(rich.embeds).toEqual([
			{
				type: "gifv",
				title: "Reaction",
				url: "https://tenor.com/view/123",
				thumbnail: {
					url: "https://media.tenor.com/a.png",
					proxyUrl: "https://images-ext-1.discordapp.net/external/abc/a.png",
					width: 320,
					height: 240,
				},
			},
		]);
		expect(rich.stickers).toEqual([
			{
				id: "123456789012345678",
				name: "party",
				format: "png",
				url: "https://media.discordapp.net/stickers/123456789012345678.png",
			},
			{ id: "987654321098765432", name: "anim", format: "lottie" },
			{ id: "../traversal", name: "bad", format: "png" },
		]);

		const fwd = received[1];
		expect(fwd.text).toBe("");
		expect(fwd.forwarded).toEqual([
			{
				text: "Forwarded bug report",
				attachments: [
					{
						url: "https://cdn.discordapp.com/attachments/9/8/bug.png",
						filename: "bug.png",
						size: 512,
						contentType: "image/png",
					},
				],
			},
		]);

		const mismatch = received[2];
		expect(mismatch.replyTo).toBeUndefined();
	});

	it("enriches missing referenced_message via single REST lookup for guild mention, guild bot-reply, and DM reply, while skipping deleted/unauthorized/disallowed lookups", async () => {
		const socket = new FakeDiscordSocket();
		const received: MessengerMessage[] = [];
		const restCalls: string[] = [];

		const adapter = createDiscordAdapter(
			{
				tokenEnv: "DISCORD_BOT_TOKEN",
				allowedUserIds: ["user-1"],
				allowedChannelIds: ["chan-1", "dm-1"],
			},
			{ DISCORD_BOT_TOKEN: "token" },
			{
				fetch: (async input => {
					const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
					if (url.endsWith("/users/@me")) return Response.json({ id: "bot-42", bot: true });
					if (url.endsWith("/gateway/bot")) return Response.json({ url: "wss://gateway.discord.gg" });
					restCalls.push(url);
					if (url.endsWith("/channels/chan-1/messages/ref-human")) {
						return Response.json({
							id: "ref-human",
							author: { id: "user-2", global_name: "Alice" },
							content: "Original screenshot",
							attachments: [
								{
									url: "https://cdn.discordapp.com/attachments/1/2/orig.png",
									filename: "orig.png",
									size: TINY_PNG_BYTES.byteLength,
									content_type: "image/png",
								},
							],
						});
					}
					if (url.endsWith("/channels/chan-1/messages/ref-bot")) {
						return Response.json({
							id: "ref-bot",
							author: { id: "bot-42", bot: true, username: "jeopi" },
							content: "Previous bot answer",
						});
					}
					if (url.endsWith("/channels/dm-1/messages/ref-dm")) {
						return Response.json({
							id: "ref-dm",
							author: { id: "user-1", username: "bob" },
							content: "Earlier DM image",
							attachments: [
								{
									url: "https://cdn.discordapp.com/attachments/1/2/dm.png",
									filename: "dm.png",
									size: TINY_PNG_BYTES.byteLength,
									content_type: "image/png",
								},
							],
						});
					}
					if (url.endsWith("/channels/chan-1")) {
						return Response.json({ id: "chan-1", type: 0 });
					}
					if (url.endsWith("/channels/forbidden")) {
						return Response.json({ id: "forbidden", type: 0 });
					}
					return new Response("not found", { status: 404 });
				}) as typeof fetch,
				WebSocket: makeFakeWebSocket(socket),
				clock: NOOP_CLOCK,
			},
		);

		const controller = new AbortController();
		const running = adapter.start(async msg => {
			received.push(msg);
		}, controller.signal);
		await flushMicrotasks();

		// 1. Guild mention + reply to human (referenced_message omitted) -> REST lookup enriches replyTo
		socket.emitMessageCreate(
			{
				id: "m-guild-mention",
				type: 19,
				guild_id: "g-1",
				channel_id: "chan-1",
				author: { id: "user-1" },
				mentions: [{ id: "bot-42" }],
				content: "<@bot-42>",
				message_reference: { message_id: "ref-human", channel_id: "chan-1" },
			},
			2,
		);

		// 2. Guild reply to bot without mention -> single REST lookup sets BOTH mentioned=true AND replyTo
		socket.emitMessageCreate(
			{
				id: "m-guild-bot-reply",
				type: 19,
				guild_id: "g-1",
				channel_id: "chan-1",
				author: { id: "user-1" },
				mentions: [],
				content: "explain more",
				message_reference: { message_id: "ref-bot", channel_id: "chan-1" },
			},
			3,
		);

		// 3. DM reply with omitted referenced_message -> REST lookup enriches replyTo
		socket.emitMessageCreate(
			{
				id: "m-dm-reply",
				type: 19,
				channel_id: "dm-1",
				author: { id: "user-1" },
				content: "what is this?",
				message_reference: { message_id: "ref-dm", channel_id: "dm-1" },
			},
			4,
		);

		// 4. Deleted referenced_message (null) -> zero REST lookup
		socket.emitMessageCreate(
			{
				id: "m-deleted-ref",
				type: 19,
				channel_id: "dm-1",
				author: { id: "user-1" },
				content: "deleted original",
				message_reference: { message_id: "ref-deleted", channel_id: "dm-1" },
				referenced_message: null,
			},
			5,
		);

		// 5. Unauthorized user reply -> zero REST lookup
		socket.emitMessageCreate(
			{
				id: "m-unauth",
				type: 19,
				channel_id: "dm-1",
				author: { id: "stranger" },
				content: "hi",
				message_reference: { message_id: "ref-stranger", channel_id: "dm-1" },
			},
			6,
		);

		// 6. Disallowed channel guild mention reply -> zero message REST lookup
		socket.emitMessageCreate(
			{
				id: "m-forbidden",
				type: 19,
				guild_id: "g-1",
				channel_id: "forbidden",
				author: { id: "user-1" },
				mentions: [{ id: "bot-42" }],
				content: "<@bot-42> check",
				message_reference: { message_id: "ref-forbidden", channel_id: "forbidden" },
			},
			7,
		);

		await flushMicrotasks(20);
		controller.abort();
		await running;

		const byId = new Map(received.map(m => [m.messageId, m]));
		expect(byId.get("m-guild-mention")?.replyTo).toEqual({
			authorId: "user-2",
			authorName: "Alice",
			text: "Original screenshot",
			attachments: [
				{
					url: "https://cdn.discordapp.com/attachments/1/2/orig.png",
					filename: "orig.png",
					size: TINY_PNG_BYTES.byteLength,
					contentType: "image/png",
				},
			],
		});
		expect(byId.get("m-guild-bot-reply")?.mentioned).toBe(true);
		expect(byId.get("m-guild-bot-reply")?.replyTo?.text).toBe("Previous bot answer");
		expect(byId.get("m-dm-reply")?.replyTo?.attachments?.[0]?.filename).toBe("dm.png");
		expect(byId.get("m-deleted-ref")?.replyTo).toBeUndefined();

		// Verify ref-bot was fetched ONLY ONCE, and deleted/stranger/forbidden were NEVER fetched
		expect(restCalls.filter(u => u.includes("ref-bot"))).toHaveLength(1);
		expect(restCalls.some(u => u.includes("ref-deleted"))).toBe(false);
		expect(restCalls.some(u => u.includes("ref-stranger"))).toBe(false);
		expect(restCalls.some(u => u.includes("ref-forbidden"))).toBe(false);
	});
});

describe("prepareDiscordMediaInput", () => {
	it("validates allowed Discord media hosts and rejects untrusted URLs", () => {
		expect(validateDiscordMediaUrl("https://cdn.discordapp.com/attachments/1/2/a.png")).toBeDefined();
		expect(validateDiscordMediaUrl("https://cdn.discordapp.com/ephemeral-attachments/1/2/a.png")).toBeDefined();
		expect(validateDiscordMediaUrl("https://media.discordapp.net/stickers/123.png")).toBeDefined();
		expect(
			validateDiscordMediaUrl("https://media.discordapp.net/external/abc/https/example.com/a.png"),
		).toBeDefined();
		expect(validateDiscordMediaUrl("https://images-ext-1.discordapp.net/external/abc/a.png")).toBeDefined();
		expect(validateDiscordMediaUrl("https://images-ext-2.discordapp.net/external/abc/a.png")).toBeDefined();

		expect(validateDiscordMediaUrl("http://cdn.discordapp.com/attachments/1/2/a.png")).toBeUndefined();
		expect(validateDiscordMediaUrl("https://cdn.discordapp.com:8443/attachments/1/2/a.png")).toBeUndefined();
		expect(validateDiscordMediaUrl("https://user:pass@cdn.discordapp.com/attachments/1/2/a.png")).toBeUndefined();
		expect(validateDiscordMediaUrl("https://cdn.discordapp.com/avatars/1/a.png")).toBeUndefined();
		expect(validateDiscordMediaUrl("https://cdn.discordapp.com/attachments/../../avatars/1/a.png")).toBeUndefined();
		expect(validateDiscordMediaUrl("https://cdn.discordapp.com.evil.test/attachments/1/2/a.png")).toBeUndefined();
		expect(validateDiscordMediaUrl("https://evil.example/a.png")).toBeUndefined();
	});

	it("delivers images in-memory, inlines small UTF-8 text/code safely, and keeps large/non-image files as metadata without artifactDir", async () => {
		const fetched: string[] = [];
		const codeContent = "```ts\nconst x = 1;\n```";
		const svgContent = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
		const message = makeDiscordMessage({
			attachments: [
				{
					url: "https://cdn.discordapp.com/attachments/1/2/shot.bin",
					filename: "shot.bin",
					size: TINY_PNG_BYTES.byteLength,
					description: "crash dialog",
				},
				{
					url: "https://cdn.discordapp.com/attachments/1/2/snippet.md",
					filename: "snippet.md",
					size: Buffer.byteLength(codeContent),
					contentType: "text/markdown; charset=utf-8",
				},
				{
					url: "https://cdn.discordapp.com/attachments/1/2/icon.svg",
					filename: "icon.svg",
					size: Buffer.byteLength(svgContent),
					contentType: "image/svg+xml",
				},
				{
					url: "https://cdn.discordapp.com/attachments/1/2/voice-message.ogg",
					filename: "voice-message.ogg",
					size: 32_768,
					contentType: "audio/ogg",
					durationSecs: 4.5,
					isVoiceMessage: true,
				},
				{
					url: "https://cdn.discordapp.com/attachments/1/2/manual.pdf",
					filename: "manual.pdf",
					size: 512_000,
					contentType: "application/pdf",
				},
				{
					url: "https://cdn.discordapp.com/attachments/1/2/fake.png",
					filename: "fake.png",
					size: 10,
					contentType: "image/png",
				},
			],
		});

		const prepared = await prepareDiscordMediaInput(undefined, message, new AbortController().signal, {
			fetchImpl: (async input => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				fetched.push(url);
				if (url.endsWith("shot.bin")) return new Response(TINY_PNG_BYTES);
				if (url.endsWith("snippet.md"))
					return new Response(codeContent, { headers: { "content-type": "text/markdown" } });
				if (url.endsWith("icon.svg"))
					return new Response(svgContent, { headers: { "content-type": "image/svg+xml" } });
				if (url.endsWith("fake.png"))
					return new Response("not an img", { headers: { "content-type": "image/png" } });
				throw new Error(`Unexpected fetch: ${url}`);
			}) as typeof fetch,
		});

		// Voice message & PDF must NOT be fetched into RAM when artifactDir is unset
		expect(fetched).toEqual([
			"https://cdn.discordapp.com/attachments/1/2/shot.bin",
			"https://cdn.discordapp.com/attachments/1/2/snippet.md",
			"https://cdn.discordapp.com/attachments/1/2/icon.svg",
			"https://cdn.discordapp.com/attachments/1/2/fake.png",
		]);
		// Only real PNG is attached in images[] (corrupt fake.png & svg are excluded)
		expect(prepared.images).toEqual([{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }]);
		expect(prepared.contextPrompt).toContain(
			`[Image #1] Attachment \`shot.bin\` (image/png, ${TINY_PNG_BYTES.byteLength} B, 1x1, alt: "crash dialog")`,
		);
		expect(prepared.contextPrompt).toContain("````markdown");
		expect(prepared.contextPrompt).toContain(codeContent);
		expect(prepared.contextPrompt).toContain(svgContent);
		expect(prepared.contextPrompt).toContain(
			"Voice message `voice-message.ogg` (audio/ogg, 32.0 KiB, 4.5s, metadata only)",
		);
		expect(prepared.contextPrompt).toContain("Attachment `manual.pdf` (application/pdf, 500.0 KiB, metadata only)");
		expect(prepared.contextPrompt).toContain("Attachment `fake.png` (image/png, 10 B, unsupported image format)");
	});

	it("processes embeds, stickers, replied messages, and forwarded snapshots in deterministic image order and blocks external URLs", async () => {
		const fetched: string[] = [];
		const message = makeDiscordMessage({
			attachments: [
				{
					url: "https://cdn.discordapp.com/attachments/1/2/direct.png",
					proxyUrl: "https://media.discordapp.net/attachments/1/2/direct.png",
					filename: "direct.png",
					size: TINY_PNG_BYTES.byteLength,
					contentType: "image/png",
				},
			],
			embeds: [
				// Duplicate of direct attachment proxyUrl -> must not re-fetch
				{
					title: "Duplicate Embed",
					image: { proxyUrl: "https://media.discordapp.net/attachments/1/2/direct.png" },
				},
				// Proxied external embed -> fetched via Discord image proxy
				{
					type: "gifv",
					title: "Cat GIF",
					url: "https://tenor.com/view/cat",
					thumbnail: {
						url: "https://media.tenor.com/cat.gif",
						proxyUrl: "https://images-ext-1.discordapp.net/external/cat/cat.gif",
					},
				},
				// External-only embed -> NEVER fetched
				{
					title: "Untrusted",
					image: { url: "https://evil.example/tracker.png" },
				},
			],
			stickers: [
				{
					id: "1234567890",
					name: "wave",
					format: "png",
					url: "https://media.discordapp.net/stickers/1234567890.png",
				},
				{ id: "999", name: "vector", format: "lottie" },
			],
			replyTo: {
				authorName: "Alice",
				text: "Look at this error",
				attachments: [
					{
						url: "https://cdn.discordapp.com/attachments/1/2/reply.gif",
						filename: "reply.gif",
						size: TINY_GIF_BYTES.byteLength,
						contentType: "image/gif",
					},
				],
			},
			forwarded: [
				{
					text: "Forwarded screenshot",
					attachments: [
						{
							url: "https://cdn.discordapp.com/attachments/1/2/fwd.png",
							filename: "fwd.png",
							size: TINY_PNG_BYTES.byteLength,
							contentType: "image/png",
						},
					],
				},
			],
		});

		const prepared = await prepareDiscordMediaInput(undefined, message, new AbortController().signal, {
			fetchImpl: (async input => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				fetched.push(url);
				if (url.endsWith(".gif")) return new Response(TINY_GIF_BYTES);
				return new Response(TINY_PNG_BYTES);
			}) as typeof fetch,
		});

		expect(fetched).toEqual([
			"https://cdn.discordapp.com/attachments/1/2/direct.png",
			"https://images-ext-1.discordapp.net/external/cat/cat.gif",
			"https://media.discordapp.net/stickers/1234567890.png",
			"https://cdn.discordapp.com/attachments/1/2/reply.gif",
			"https://cdn.discordapp.com/attachments/1/2/fwd.png",
		]);
		expect(prepared.images.map(img => img.mimeType)).toEqual([
			"image/png",
			"image/gif",
			"image/png",
			"image/gif",
			"image/png",
		]);
		expect(prepared.contextPrompt).toContain("[Image #1] Attachment `direct.png`");
		expect(prepared.contextPrompt).toContain("same as [Image #1]");
		expect(prepared.contextPrompt).toContain('[Image #2] Embed "Cat GIF"');
		expect(prepared.contextPrompt).toContain("external URL not fetched");
		expect(prepared.contextPrompt).toContain("[Image #3] Sticker `wave`");
		expect(prepared.contextPrompt).toContain("Sticker `vector` (lottie — metadata only)");
		expect(prepared.contextPrompt).toContain("[Replied message] (from Alice)");
		expect(prepared.contextPrompt).toContain("[Image #4] Attachment `reply.gif`");
		expect(prepared.contextPrompt).toContain("[Forwarded message]");
		expect(prepared.contextPrompt).toContain("[Image #5] Attachment `fwd.png`");
	});

	it("follows safe Discord-to-Discord redirects, blocks redirects to untrusted hosts, enforces streaming byte cap, and degrades partially", async () => {
		const fetched: string[] = [];
		const oneMiB = new Uint8Array(1024 * 1024);
		const message = makeDiscordMessage({
			attachments: [
				// 1. Safe redirect cdn.discordapp.com -> media.discordapp.net
				{
					url: "https://cdn.discordapp.com/attachments/1/2/redirect-ok.png",
					filename: "redirect-ok.png",
					size: TINY_PNG_BYTES.byteLength,
					contentType: "image/png",
				},
				// 2. Malicious redirect -> evil.example (must be blocked before calling evil.example)
				{
					url: "https://cdn.discordapp.com/attachments/1/2/redirect-evil.png",
					filename: "redirect-evil.png",
					size: TINY_PNG_BYTES.byteLength,
					contentType: "image/png",
				},
				// 3. Declared oversized (> 20 MiB)
				{
					url: "https://cdn.discordapp.com/attachments/1/2/huge.png",
					filename: "huge.png",
					size: MAX_DISCORD_MEDIA_BYTES + 1,
					contentType: "image/png",
				},
				// 4. Streaming body lies about size and streams > 20 MiB
				{
					url: "https://cdn.discordapp.com/attachments/1/2/stream-bomb.png",
					filename: "stream-bomb.png",
					size: 100,
					contentType: "image/png",
				},
				// 5. HTTP 404
				{
					url: "https://cdn.discordapp.com/attachments/1/2/missing.png",
					filename: "missing.png",
					size: 100,
					contentType: "image/png",
				},
			],
		});

		const prepared = await prepareDiscordMediaInput(undefined, message, new AbortController().signal, {
			fetchImpl: (async input => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				fetched.push(url);
				if (url.endsWith("redirect-ok.png") && url.includes("cdn.discordapp.com")) {
					return new Response(null, {
						status: 302,
						headers: { location: "https://media.discordapp.net/attachments/1/2/redirect-ok.png" },
					});
				}
				if (url === "https://media.discordapp.net/attachments/1/2/redirect-ok.png") {
					return new Response(TINY_PNG_BYTES, { headers: { "content-type": "image/png" } });
				}
				if (url.endsWith("redirect-evil.png")) {
					return new Response(null, { status: 302, headers: { location: "https://evil.example/secret" } });
				}
				if (url.endsWith("stream-bomb.png")) {
					let sent = 0;
					return new Response(
						new ReadableStream({
							pull(controller) {
								if (sent++ < 25) {
									controller.enqueue(oneMiB);
								} else {
									controller.close();
								}
							},
						}),
					);
				}
				if (url.endsWith("missing.png")) {
					return new Response("gone", { status: 404 });
				}
				throw new Error(`Unexpected fetch: ${url}`);
			}) as typeof fetch,
		});

		expect(fetched.some(u => u.includes("evil.example"))).toBe(false);
		expect(fetched.some(u => u.includes("huge.png"))).toBe(false);
		expect(prepared.images).toHaveLength(1);
		expect(prepared.contextPrompt).toContain("[Image #1] Attachment `redirect-ok.png`");
		expect(prepared.contextPrompt).toContain("redirect to untrusted host blocked");
		expect(prepared.contextPrompt).toContain("exceeds 20 MiB download limit");
		expect(prepared.contextPrompt).toContain("HTTP 404");
	});

	it("propagates caller abort signals immediately instead of degrading silently", async () => {
		const aborted = new AbortController();
		aborted.abort();
		let calls = 0;
		await expect(
			prepareDiscordMediaInput(
				undefined,
				makeDiscordMessage({
					attachments: [
						{
							url: "https://cdn.discordapp.com/attachments/1/2/a.png",
							filename: "a.png",
							size: TINY_PNG_BYTES.byteLength,
							contentType: "image/png",
						},
					],
				}),
				aborted.signal,
				{
					fetchImpl: (async () => {
						calls++;
						return new Response(TINY_PNG_BYTES);
					}) as unknown as typeof fetch,
				},
			),
		).rejects.toThrow("Media download aborted");
		expect(calls).toBe(0);

		const midAbort = new AbortController();
		let canceled = false;
		const promise = prepareDiscordMediaInput(
			undefined,
			makeDiscordMessage({
				attachments: [
					{
						url: "https://cdn.discordapp.com/attachments/1/2/stalled.png",
						filename: "stalled.png",
						size: TINY_PNG_BYTES.byteLength,
						contentType: "image/png",
					},
				],
			}),
			midAbort.signal,
			{
				fetchImpl: (async () =>
					new Response(
						new ReadableStream({
							start() {
								queueMicrotask(() => midAbort.abort());
							},
							cancel() {
								canceled = true;
							},
						}),
					)) as unknown as typeof fetch,
			},
		);
		await expect(promise).rejects.toThrow("Media download aborted");
		expect(canceled).toBe(true);
	});

	it("stages attachments privately with artifactDir, delivers images in-memory too, and survives retries without EEXIST", async () => {
		const artifactDir = await makeTempDir("jeopi-discord-media-artifacts-");
		const message = makeDiscordMessage({
			attachments: [
				{
					url: "https://cdn.discordapp.com/attachments/1/2/diagram.png",
					filename: "diagram.png",
					size: TINY_PNG_BYTES.byteLength,
					contentType: "image/png",
				},
			],
		});
		const mockFetch = (async () => new Response(TINY_PNG_BYTES)) as unknown as typeof fetch;

		const first = await prepareDiscordMediaInput(artifactDir, message, new AbortController().signal, {
			fetchImpl: mockFetch,
		});
		const second = await prepareDiscordMediaInput(artifactDir, message, new AbortController().signal, {
			fetchImpl: mockFetch,
		});

		expect(first.images).toHaveLength(1);
		expect(second.images).toHaveLength(1);
		expect(first.contextPrompt).toContain("[Image #1] Attachment `diagram.png`");
		expect(first.contextPrompt).toContain("saved:");
		expect(first.contextPrompt).toContain("[artifact:relative/path]");
		const savedMatch = first.contextPrompt.match(/saved: ([^\s),]+)/u);
		expect(savedMatch?.[1]).toBeDefined();
		const stat = await fs.lstat(savedMatch![1]!);
		expect(stat.mode & 0o777).toBe(0o600);
		expect(second.contextPrompt).toContain(`saved: ${savedMatch![1]!}`);
	});
});

describe("End-to-end Discord media delivery in standalone session and live session bridges", () => {
	it("passes Discord images through createMessengerSessionBridge into real AgentSession and LLM context without artifactDir", async () => {
		const cwd = await makeTempDir("jeopi-media-session-cwd-");
		const sessionDir = await makeTempDir("jeopi-media-session-dir-");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled claude-sonnet-4-5 model");
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.setRuntimeApiKey(model.provider, "test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
		const capturedContexts: Context[] = [];

		const spy = spyOn(sdk, "createAgentSession").mockImplementation(async options => {
			if (!options?.sessionManager || !options.settings) {
				throw new Error("Expected sessionManager and settings");
			}
			const agent = new Agent({
				initialState: {
					systemPrompt: ["You are a test assistant."],
					model,
					thinkingLevel: undefined,
					tools: [],
					messages: options.sessionManager.buildSessionContext().messages,
				},
				getApiKey: () => "test-key",
				convertToLlm,
				streamFn: (_model, context) => {
					capturedContexts.push(context);
					const stream = new AssistantMessageEventStream();
					queueMicrotask(() => {
						const msg = createAssistantMessage("I see the 1x1 PNG image.");
						stream.push({ type: "start", partial: msg });
						stream.push({ type: "done", reason: "stop", message: msg });
					});
					return stream;
				},
			});
			const session = new AgentSession({
				agent,
				sessionManager: options.sessionManager,
				settings: options.settings,
				modelRegistry: options.modelRegistry ?? modelRegistry,
				toolRegistry: new Map(),
			});
			return {
				session,
				extensionsResult: { extensions: [], errors: [], runtime: new ExtensionRuntime() },
				setToolUIContext() {},
				eventBus: new EventBus(),
			} as never;
		});

		const bridge = createMessengerSessionBridge(
			{
				cwd,
				sessionDir,
				toolNames: [],
				platforms: { discord: { tokenEnv: "DISCORD_BOT_TOKEN", allowedUserIds: ["user-1"] } },
			},
			{
				agentDir: cwd,
				authStorage,
				modelRegistry,
				model,
				fetch: (async () => new Response(TINY_PNG_BYTES)) as unknown as typeof fetch,
			},
		);

		try {
			const reply = await bridge.reply(
				makeDiscordMessage({
					text: "",
					attachments: [
						{
							url: "https://cdn.discordapp.com/attachments/1/2/error.png",
							filename: "error.png",
							size: TINY_PNG_BYTES.byteLength,
							contentType: "image/png",
							description: "red banner",
						},
					],
				}),
				new AbortController().signal,
			);

			expect(reply).toBe("I see the 1x1 PNG image.");
			expect(capturedContexts).toHaveLength(1);
			const userMsg = capturedContexts[0].messages.find(m => m.role === "user");
			expect(userMsg).toBeDefined();
			expect(Array.isArray(userMsg?.content)).toBe(true);
			const blocks = userMsg!.content as Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
			const textBlock = blocks.find(b => b.type === "text");
			const imageBlock = blocks.find(b => b.type === "image");
			expect(textBlock?.text).toContain(
				`[Image #1] Attachment \`error.png\` (image/png, ${TINY_PNG_BYTES.byteLength} B, 1x1, alt: "red banner")`,
			);
			expect(imageBlock?.type).toBe("image");
			expect(["image/png", "image/webp"]).toContain(imageBlock?.mimeType ?? "");
			expect(imageBlock?.data?.length).toBeGreaterThan(0);
		} finally {
			await bridge.close();
			authStorage.close();
			spy.mockRestore();
		}
	});

	it("delivers Discord image-only messages through createLiveDiscordBridge with multimodal images and matching turn capture", async () => {
		const socket = new FakeDiscordSocket();
		const sentReplies: string[] = [];
		const capturedPrompts: Array<{ text: string; images?: ImageContent[] }> = [];
		const listeners = new Set<(event: AgentSessionEvent) => void>();
		const messages: Array<UserMessage | AssistantMessage> = [];

		const session = {
			sessionId: "live-sess-1",
			sessionFile: "/tmp/live-sess-1.jsonl",
			isStreaming: false,
			isCompacting: false,
			isBashRunning: false,
			isEvalRunning: false,
			messages,
			state: { messages },
			waitForIdle: async () => {},
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			prompt: async (text: string, options?: { images?: ImageContent[] }) => {
				capturedPrompts.push({ text, images: options?.images });
				const userMessage: UserMessage = {
					role: "user",
					content: [{ type: "text", text }, ...(options?.images ?? [])],
					timestamp: Date.now(),
				};
				const assistantMessage: AssistantMessage = {
					role: "assistant",
					content: [{ type: "text", text: "Analyzed your Discord image!" }],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "test",
					usage: {
						input: 10,
						output: 10,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 20,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: Date.now(),
				};
				messages.push(userMessage, assistantMessage);
				for (const listener of listeners) {
					listener({ type: "message_end", message: userMessage } as AgentSessionEvent);
					listener({ type: "message_end", message: assistantMessage } as AgentSessionEvent);
					listener({ type: "agent_end", messages: [userMessage, assistantMessage] } as AgentSessionEvent);
				}
				return true;
			},
		} as unknown as AgentSession;

		const bridge = createLiveDiscordBridge(
			{
				session,
				sessionManager: {
					getSessionId: () => "live-sess-1",
					getSessionFile: () => "/tmp/live-sess-1.jsonl",
				},
			} as never,
			makeDiscordConfig(undefined),
			{
				env: { DISCORD_BOT_TOKEN: "bot-token" },
				transport: {
					fetch: (async (input, init) => {
						const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
						if (url.endsWith("/users/@me")) return Response.json({ id: "bot-42", bot: true });
						if (url.endsWith("/gateway/bot")) return Response.json({ url: "wss://gateway.discord.gg" });
						if (url === "https://cdn.discordapp.com/attachments/1/2/live.png") {
							return new Response(TINY_PNG_BYTES, { headers: { "content-type": "image/png" } });
						}
						if (url.includes("/reactions/")) return new Response(null, { status: 204 });
						if (url.endsWith("/channels/chan-1/messages") && init?.method === "POST") {
							const body = JSON.parse(String(init.body)) as { content?: string };
							if (body.content) sentReplies.push(body.content);
							return Response.json({ id: "reply-1" });
						}
						if (url.endsWith("/channels/chan-1")) return Response.json({ id: "chan-1", type: 0 });
						return Response.json({});
					}) as typeof fetch,
					WebSocket: makeFakeWebSocket(socket),
					clock: NOOP_CLOCK,
				},
			},
			{ acknowledgeFullControl: true },
		);

		const running = bridge.run();
		await flushMicrotasks();

		socket.emitMessageCreate(
			{
				id: "live-msg-1",
				channel_id: "chan-1",
				author: { id: "user-1" },
				content: "",
				attachments: [
					{
						url: "https://cdn.discordapp.com/attachments/1/2/live.png",
						filename: "live.png",
						size: TINY_PNG_BYTES.byteLength,
						content_type: "image/png",
					},
				],
			},
			2,
		);

		await flushMicrotasks(25);
		await bridge.close();
		await running;

		expect(capturedPrompts).toHaveLength(1);
		expect(capturedPrompts[0].images).toEqual([{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }]);
		expect(capturedPrompts[0].text).toContain("[Image #1] Attachment `live.png`");
		expect(sentReplies).toContain("Analyzed your Discord image!");
	});
});
