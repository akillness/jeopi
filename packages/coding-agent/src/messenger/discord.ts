import { isRecord, logger } from "jeopi-utils";
import { readMessengerArtifacts } from "./artifacts";
import { MessengerHttpError, messengerFetchJson } from "./http";
import type {
	MessengerAdapter,
	MessengerAttachment,
	MessengerEmbed,
	MessengerEmbedMedia,
	MessengerMediaContext,
	MessengerMessage,
	MessengerPlatformConfig,
	MessengerSticker,
	MessengerStickerFormat,
	MessengerTransportDeps,
} from "./types";
import { hasMessengerMediaContext } from "./types";

const DISCORD_VOICE_MESSAGE_FLAG = 1 << 13;
const MAX_QUOTED_TEXT_LENGTH = 4_000;
const MAX_DESCRIPTION_LENGTH = 2_000;
const DISCORD_SNOWFLAKE = /^\d+$/;

function optionalTrimmedString(value: unknown, maxLength?: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (!trimmed) return undefined;
	if (maxLength && trimmed.length > maxLength) return `${trimmed.slice(0, maxLength)}… (truncated)`;
	return trimmed;
}

function optionalPositiveInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function optionalNonNegativeNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function extractDiscordAttachments(
	rawAttachments: unknown,
	parentIsVoiceMessage: boolean,
): MessengerAttachment[] | undefined {
	if (!Array.isArray(rawAttachments) || rawAttachments.length === 0) return undefined;
	const attachments: MessengerAttachment[] = [];
	for (const item of rawAttachments) {
		if (!isRecord(item)) continue;
		const url = optionalTrimmedString(item.url);
		const filename = optionalTrimmedString(item.filename);
		const size = optionalNonNegativeNumber(item.size);
		if (!url || !filename || size === undefined) continue;
		const proxyUrl = optionalTrimmedString(item.proxy_url);
		const contentType = optionalTrimmedString(item.content_type);
		const width = optionalPositiveInt(item.width);
		const height = optionalPositiveInt(item.height);
		const description = optionalTrimmedString(item.description, MAX_DESCRIPTION_LENGTH);
		const durationSecs = optionalNonNegativeNumber(item.duration_secs);
		const isVoiceMessage =
			parentIsVoiceMessage ||
			typeof item.waveform === "string" ||
			(typeof item.flags === "number" && (item.flags & DISCORD_VOICE_MESSAGE_FLAG) !== 0);
		attachments.push({
			url,
			...(proxyUrl ? { proxyUrl } : {}),
			filename,
			size,
			...(contentType ? { contentType } : {}),
			...(width !== undefined ? { width } : {}),
			...(height !== undefined ? { height } : {}),
			...(description ? { description } : {}),
			...(durationSecs !== undefined ? { durationSecs } : {}),
			...(isVoiceMessage ? { isVoiceMessage: true } : {}),
		});
	}
	return attachments.length > 0 ? attachments : undefined;
}

function extractDiscordEmbedMedia(rawMedia: unknown): MessengerEmbedMedia | undefined {
	if (!isRecord(rawMedia)) return undefined;
	const url = optionalTrimmedString(rawMedia.url);
	const proxyUrl = optionalTrimmedString(rawMedia.proxy_url);
	if (!url && !proxyUrl) return undefined;
	const width = optionalPositiveInt(rawMedia.width);
	const height = optionalPositiveInt(rawMedia.height);
	return {
		...(url ? { url } : {}),
		...(proxyUrl ? { proxyUrl } : {}),
		...(width !== undefined ? { width } : {}),
		...(height !== undefined ? { height } : {}),
	};
}

function extractDiscordEmbeds(rawEmbeds: unknown): MessengerEmbed[] | undefined {
	if (!Array.isArray(rawEmbeds) || rawEmbeds.length === 0) return undefined;
	const embeds: MessengerEmbed[] = [];
	for (const item of rawEmbeds) {
		if (!isRecord(item)) continue;
		const type = optionalTrimmedString(item.type);
		const title = optionalTrimmedString(item.title, MAX_DESCRIPTION_LENGTH);
		const description = optionalTrimmedString(item.description, MAX_QUOTED_TEXT_LENGTH);
		const url = optionalTrimmedString(item.url);
		const author = isRecord(item.author) ? optionalTrimmedString(item.author.name, 200) : undefined;
		const image = extractDiscordEmbedMedia(item.image);
		const thumbnail = extractDiscordEmbedMedia(item.thumbnail);
		const video = extractDiscordEmbedMedia(item.video);
		if (!title && !description && !url && !image && !thumbnail && !video) continue;
		embeds.push({
			...(type ? { type } : {}),
			...(title ? { title } : {}),
			...(description ? { description } : {}),
			...(url ? { url } : {}),
			...(author ? { author } : {}),
			...(image ? { image } : {}),
			...(thumbnail ? { thumbnail } : {}),
			...(video ? { video } : {}),
		});
	}
	return embeds.length > 0 ? embeds : undefined;
}

function mapDiscordStickerFormat(formatType: unknown): MessengerStickerFormat {
	switch (formatType) {
		case 1:
			return "png";
		case 2:
			return "apng";
		case 3:
			return "lottie";
		case 4:
			return "gif";
		default:
			return "unknown";
	}
}

function extractDiscordStickers(rawStickers: unknown): MessengerSticker[] | undefined {
	if (!Array.isArray(rawStickers) || rawStickers.length === 0) return undefined;
	const stickers: MessengerSticker[] = [];
	for (const item of rawStickers) {
		if (!isRecord(item)) continue;
		const id = optionalTrimmedString(item.id);
		const name = optionalTrimmedString(item.name, 200);
		if (!id || !name) continue;
		const format = mapDiscordStickerFormat(item.format_type);
		let url: string | undefined;
		if (DISCORD_SNOWFLAKE.test(id)) {
			if (format === "png" || format === "apng") {
				url = `https://media.discordapp.net/stickers/${id}.png`;
			} else if (format === "gif") {
				url = `https://media.discordapp.net/stickers/${id}.gif`;
			}
		}
		stickers.push({ id, name, format, ...(url ? { url } : {}) });
	}
	return stickers.length > 0 ? stickers : undefined;
}

function extractDiscordMediaContext(rawMessage: unknown): MessengerMediaContext | undefined {
	if (!isRecord(rawMessage)) return undefined;
	const isVoiceMessage = typeof rawMessage.flags === "number" && (rawMessage.flags & DISCORD_VOICE_MESSAGE_FLAG) !== 0;
	const authorId = isRecord(rawMessage.author) ? optionalTrimmedString(rawMessage.author.id) : undefined;
	const authorName = isRecord(rawMessage.author)
		? (optionalTrimmedString(rawMessage.author.global_name, 200) ??
			optionalTrimmedString(rawMessage.author.username, 200))
		: undefined;
	const text = optionalTrimmedString(rawMessage.content, MAX_QUOTED_TEXT_LENGTH);
	const attachments = extractDiscordAttachments(rawMessage.attachments, isVoiceMessage);
	const embeds = extractDiscordEmbeds(rawMessage.embeds);
	const stickers = extractDiscordStickers(rawMessage.sticker_items);
	const context: MessengerMediaContext = {
		...(authorId ? { authorId } : {}),
		...(authorName ? { authorName } : {}),
		...(text ? { text } : {}),
		...(attachments ? { attachments } : {}),
		...(embeds ? { embeds } : {}),
		...(stickers ? { stickers } : {}),
	};
	return hasMessengerMediaContext(context) ? context : undefined;
}

function extractDiscordForwarded(rawSnapshots: unknown): MessengerMediaContext[] | undefined {
	if (!Array.isArray(rawSnapshots) || rawSnapshots.length === 0) return undefined;
	const forwarded: MessengerMediaContext[] = [];
	for (const snapshot of rawSnapshots) {
		if (!isRecord(snapshot) || !isRecord(snapshot.message)) continue;
		const context = extractDiscordMediaContext(snapshot.message);
		if (context) forwarded.push(context);
	}
	return forwarded.length > 0 ? forwarded : undefined;
}

function extractEmbeddedReferencedMessage(value: Record<string, unknown>): Record<string, unknown> | undefined {
	if (value.type !== 19 || !isRecord(value.referenced_message)) return undefined;
	if (isRecord(value.message_reference) && typeof value.message_reference.message_id === "string") {
		if (value.referenced_message.id !== value.message_reference.message_id) return undefined;
	}
	return value.referenced_message;
}

function normalizeMessage(value: unknown, accountId: string): MessengerMessage | undefined {
	if (!isRecord(value) || !isRecord(value.author)) return;
	if (value.author.bot || value.webhook_id || value.author.id === accountId) return;
	if (
		typeof value.id !== "string" ||
		!value.id ||
		typeof value.channel_id !== "string" ||
		!value.channel_id ||
		typeof value.author.id !== "string" ||
		!value.author.id ||
		typeof value.content !== "string" ||
		(value.type !== undefined && value.type !== 0 && value.type !== 19)
	)
		return;
	const mentioned =
		Array.isArray(value.mentions) && value.mentions.some(user => isRecord(user) && user.id === accountId);
	const text = value.content.replaceAll(`<@${accountId}>`, "").replaceAll(`<@!${accountId}>`, "").trim();
	const isVoiceMessage = typeof value.flags === "number" && (value.flags & DISCORD_VOICE_MESSAGE_FLAG) !== 0;
	const attachments = extractDiscordAttachments(value.attachments, isVoiceMessage) ?? [];
	const embeds = extractDiscordEmbeds(value.embeds);
	const stickers = extractDiscordStickers(value.sticker_items);
	const forwarded = extractDiscordForwarded(value.message_snapshots);
	const embeddedReference = extractEmbeddedReferencedMessage(value);
	const replyTo = extractDiscordMediaContext(embeddedReference);
	const pendingReplyLookup =
		value.type === 19 &&
		isRecord(value.message_reference) &&
		typeof value.message_reference.message_id === "string" &&
		value.referenced_message === undefined &&
		(value.guild_id === undefined || mentioned);
	if (
		!text &&
		attachments.length === 0 &&
		!embeds?.length &&
		!stickers?.length &&
		!forwarded?.length &&
		!replyTo &&
		!pendingReplyLookup
	) {
		return;
	}
	return {
		platform: "discord",
		accountId,
		channelId: value.channel_id,
		senderId: value.author.id,
		messageId: value.id,
		text,
		direct: value.guild_id === undefined,
		attachments,
		...(embeds ? { embeds } : {}),
		...(stickers ? { stickers } : {}),
		...(replyTo ? { replyTo } : {}),
		...(forwarded ? { forwarded } : {}),
		mentioned,
	};
}
// Protocol: https://docs.discord.com/developers/events/gateway
// Close codes: https://docs.discord.com/developers/topics/opcodes-and-status-codes
// REST messages: https://docs.discord.com/developers/resources/message#create-message
export const DISCORD_API = "https://discord.com/api/v10";
export const DISCORD_GATEWAY_INTENTS = (1 << 9) | (1 << 12) | (1 << 15);
const PERMANENT_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
const MAX_CLASSIFICATION_PENDING = 100;

// Discord strips boundary whitespace. Invisible guards preserve it in message content;
// they are part of the delivered text, and consume one UTF-16 unit each.
const DISCORD_WHITESPACE = /^[\s\u0085\u001c-\u001f]$/u;
const DISCORD_BOUNDARY_GUARD = "\u200b";
// SUPPRESS_EMBEDS | SUPPRESS_NOTIFICATIONS: a status line never unfurls links or pings on creation.
const DISCORD_ACTIVITY_FLAGS = (1 << 2) | (1 << 12);

function splitDiscordText(text: string): { chunks: string[]; needsAttachment: boolean } {
	const chunks: string[] = [];
	let needsAttachment = false;
	for (let start = 0; start < text.length; ) {
		const leadingGuard = DISCORD_WHITESPACE.test(text[start]) ? DISCORD_BOUNDARY_GUARD : "";
		let fallback = 0;
		let end = Math.min(start + 2_000 - leadingGuard.length, text.length);
		for (; end > start; end--) {
			const last = text.charCodeAt(end - 1);
			if (end < text.length && last >= 0xd800 && last <= 0xdbff) continue;
			const trailingWhitespace = DISCORD_WHITESPACE.test(text[end - 1]);
			if (end - start + leadingGuard.length + Number(trailingWhitespace) > 2_000) continue;
			if (!fallback) fallback = end;
			if (end === text.length || (!trailingWhitespace && !DISCORD_WHITESPACE.test(text[end]))) break;
		}
		if (end === start) end = fallback;
		const chunk = text.slice(start, end);
		const trailingGuard = DISCORD_WHITESPACE.test(chunk[chunk.length - 1]) ? DISCORD_BOUNDARY_GUARD : "";
		if (leadingGuard || trailingGuard) needsAttachment = true;
		chunks.push(`${leadingGuard}${chunk}${trailingGuard}`);
		start = end;
	}
	return { chunks, needsAttachment };
}

class DiscordConfigurationError extends Error {}

export interface DiscordClock {
	/** Schedule once and return an idempotent cancellation function. */
	schedule(callback: () => void, delayMs: number): () => void;
	random(): number;
}

export interface DiscordTransportDeps extends MessengerTransportDeps {
	clock?: DiscordClock;
}

const defaultClock: DiscordClock = {
	schedule(callback, delayMs) {
		const timer = setTimeout(callback, delayMs);
		return () => clearTimeout(timer);
	},
	random: Math.random,
};

function waitForReconnect(delayMs: number, signal: AbortSignal, clock: DiscordClock): Promise<void> {
	if (signal.aborted) return Promise.resolve();
	const result = Promise.withResolvers<void>();
	const finish = (): void => {
		cancel();
		signal.removeEventListener("abort", finish);
		result.resolve();
	};
	const cancel = clock.schedule(finish, delayMs);
	signal.addEventListener("abort", finish, { once: true });
	if (signal.aborted) finish();
	return result.promise;
}

interface DiscordSession {
	id?: string;
	url?: string;
	sequence: number | null;
}

export function discordGatewayUrl(value: unknown): string {
	let url: URL;
	try {
		if (typeof value !== "string") throw new Error();
		url = new URL(value);
	} catch {
		throw new DiscordConfigurationError("Discord returned an invalid Gateway URL");
	}
	if (
		url.protocol !== "wss:" ||
		!/^gateway(?:-[a-z0-9-]+)?\.discord\.gg$/.test(url.hostname) ||
		url.username ||
		url.password ||
		url.port ||
		url.hash ||
		url.pathname !== "/"
	) {
		throw new DiscordConfigurationError("Discord returned an untrusted Gateway URL");
	}
	url.search = "?v=10&encoding=json";
	return url.href;
}

function clearSession(session: DiscordSession): void {
	session.id = undefined;
	session.url = undefined;
	session.sequence = null;
}

function connectGateway(
	url: string,
	token: string,
	accountId: string,
	session: DiscordSession,
	onMessage: (message: MessengerMessage, raw: unknown) => Promise<void>,
	signal: AbortSignal,
	WebSocketImpl: typeof WebSocket,
	clock: DiscordClock,
): Promise<void> {
	if (signal.aborted) return Promise.resolve();
	const result = Promise.withResolvers<void>();
	let socket: WebSocket;
	try {
		socket = new WebSocketImpl(url);
	} catch {
		clearSession(session);
		return Promise.resolve();
	}
	let finished = false;
	let hello = false;
	let established = false;
	let acknowledged = true;
	let cancelHeartbeat: (() => void) | undefined;
	let cancelHandshake: (() => void) | undefined;

	const finish = (error?: Error): void => {
		if (finished) return;
		finished = true;
		// A failed resume handshake must fall back to the initial Gateway.
		if (!established) clearSession(session);
		cancelHeartbeat?.();
		cancelHandshake?.();
		signal.removeEventListener("abort", abort);
		socket.removeEventListener("message", receive);
		socket.removeEventListener("close", close);
		socket.removeEventListener("error", failed);
		try {
			// Normal shutdown invalidates the session; reconnects must preserve it.
			socket.close(signal.aborted ? 1000 : 4000);
		} catch {
			// A failed handshake can already have closed the underlying socket.
		}
		if (error) result.reject(error);
		else result.resolve();
	};
	const abort = (): void => finish();
	const failed = (): void => finish();
	const send = (op: number, d: unknown): void => {
		if (finished) return;
		try {
			socket.send(JSON.stringify({ op, d }));
		} catch {
			finish();
		}
	};
	const heartbeat = (): void => {
		acknowledged = false;
		send(1, session.sequence);
	};
	const close = (event: CloseEvent): void => {
		if (PERMANENT_CLOSE_CODES.has(event.code)) {
			const reason =
				event.code === 4004
					? "authentication failed"
					: event.code === 4013 || event.code === 4014
						? "message intents are invalid or not enabled"
						: "Gateway configuration is unsupported";
			finish(new DiscordConfigurationError(`Discord ${reason} (Gateway ${event.code})`));
			return;
		}
		if ([1000, 1001, 4003, 4007, 4009].includes(event.code)) clearSession(session);
		finish();
	};
	const receive = (event: MessageEvent): void => {
		if (finished || signal.aborted) return;
		let packet: unknown;
		try {
			if (typeof event.data !== "string") return;
			packet = JSON.parse(event.data);
		} catch {
			finish();
			return;
		}
		if (!isRecord(packet)) return;
		if (packet.op === 10) {
			if (hello) return;
			if (
				!isRecord(packet.d) ||
				typeof packet.d.heartbeat_interval !== "number" ||
				!Number.isFinite(packet.d.heartbeat_interval) ||
				packet.d.heartbeat_interval <= 0 ||
				packet.d.heartbeat_interval > 300_000
			) {
				finish(new DiscordConfigurationError("Discord returned an invalid heartbeat interval"));
				return;
			}
			hello = true;
			const interval = packet.d.heartbeat_interval;
			const tick = (): void => {
				if (finished) return;
				if (!acknowledged) {
					finish();
					return;
				}
				heartbeat();
				if (!finished) cancelHeartbeat = clock.schedule(tick, interval);
			};
			cancelHeartbeat = clock.schedule(tick, clock.random() * interval);
			if (session.id && session.sequence !== null) {
				send(6, { token, session_id: session.id, seq: session.sequence });
			} else {
				send(2, {
					token,
					intents: DISCORD_GATEWAY_INTENTS,
					properties: { os: process.platform, browser: "jeopi", device: "jeopi" },
				});
			}
		} else if (packet.op === 11) {
			acknowledged = true;
		} else if (packet.op === 1) {
			// Unsolicited requests must not shorten the scheduled ACK deadline.
			send(1, session.sequence);
		} else if (packet.op === 7 || packet.op === 9) {
			if (packet.op === 9 && packet.d !== true) clearSession(session);
			finish();
		} else if (packet.op === 0) {
			if (typeof packet.s === "number" && Number.isSafeInteger(packet.s)) session.sequence = packet.s;
			if (packet.t === "READY") {
				if (!isRecord(packet.d) || typeof packet.d.session_id !== "string" || !packet.d.session_id) {
					finish(new DiscordConfigurationError("Discord returned an invalid Gateway session"));
					return;
				}
				try {
					session.url = discordGatewayUrl(packet.d.resume_gateway_url);
				} catch {
					finish(new DiscordConfigurationError("Discord returned an untrusted resume Gateway URL"));
					return;
				}
				session.id = packet.d.session_id;
				established = true;
				cancelHandshake?.();
			} else if (packet.t === "RESUMED") {
				established = true;
				cancelHandshake?.();
			} else if (packet.t === "MESSAGE_CREATE") {
				const message = normalizeMessage(packet.d, accountId);
				if (message) {
					// The gateway owns authorization, deduplication and its bounded work queue.
					void Promise.resolve()
						.then(() => {
							if (!signal.aborted) return onMessage(message, packet.d);
						})
						.catch(() => logger.warn("Discord message handler failed"));
				}
			}
		}
	};
	socket.addEventListener("message", receive);
	socket.addEventListener("close", close);
	socket.addEventListener("error", failed);
	signal.addEventListener("abort", abort, { once: true });
	cancelHandshake = clock.schedule(() => finish(), 35_000);
	if (signal.aborted) finish();
	return result.promise;
}

export function createDiscordAdapter(
	config: MessengerPlatformConfig,
	env: Record<string, string | undefined> = process.env,
	deps: DiscordTransportDeps = {},
): MessengerAdapter {
	const token = env[config.tokenEnv]?.trim();
	const clock = deps.clock ?? defaultClock;
	const createdThreads = new Map<string, { parentChannelId: string; senderId: string }>();
	const classificationTails = new Map<string, Promise<void>>();
	const messageClassifications = new Map<string, Promise<void>>();
	const pendingClassifications = new Set<string>();
	const rememberThread = (threadId: string, parentChannelId: string, senderId: string): void => {
		createdThreads.set(threadId, { parentChannelId, senderId });
		if (createdThreads.size > 10_000) {
			const oldest = createdThreads.keys().next().value;
			if (oldest !== undefined) createdThreads.delete(oldest);
		}
	};
	const activityMessages = new Map<string, string>();
	const headers = (): Record<string, string> => {
		if (!token) throw new DiscordConfigurationError("Discord bot token is missing");
		return { Authorization: `Bot ${token}`, "Content-Type": "application/json" };
	};
	return {
		platform: "discord",
		async start(onMessage, signal) {
			const session: DiscordSession = { sequence: null };
			let accountId: string | undefined;
			let initialUrl: string | undefined;
			let delay = 5_000;
			while (!signal.aborted) {
				let retryDelay = delay;
				try {
					if (!accountId) {
						const user = await messengerFetchJson(
							`${DISCORD_API}/users/@me`,
							{ headers: headers() },
							signal,
							deps.fetch,
						);
						if (signal.aborted) return;
						if (!isRecord(user) || typeof user.id !== "string" || !user.id || user.bot !== true) {
							throw new DiscordConfigurationError("Discord credentials must identify a bot account");
						}
						accountId = user.id;
					}
					if (!initialUrl) {
						const gateway = await messengerFetchJson(
							`${DISCORD_API}/gateway/bot`,
							{ headers: headers() },
							signal,
							deps.fetch,
						);
						if (!isRecord(gateway))
							throw new DiscordConfigurationError("Discord returned invalid Gateway discovery");
						if (isRecord(gateway.session_start_limit) && gateway.session_start_limit.remaining === 0) {
							throw new DiscordConfigurationError("Discord Gateway session start limit is exhausted");
						}
						initialUrl = discordGatewayUrl(gateway.url);
					}
					const lookup = async (url: string): Promise<unknown> => {
						for (let attempt = 0; ; attempt++) {
							try {
								return await messengerFetchJson(url, { headers: headers() }, signal, deps.fetch);
							} catch (error) {
								if (
									!(error instanceof MessengerHttpError) ||
									error.status !== 429 ||
									attempt >= 3 ||
									signal.aborted
								) {
									throw error;
								}
								await waitForReconnect(error.retryAfterMs ?? 1_000, signal, clock);
								if (signal.aborted) throw error;
							}
						}
					};
					const needsReplyRestLookup = (value: unknown, channelId: string): boolean => {
						if (!isRecord(value) || value.type !== 19 || !isRecord(value.message_reference)) return false;
						const reference = value.message_reference;
						return (
							typeof reference.message_id === "string" &&
							reference.message_id.length > 0 &&
							(!reference.channel_id || reference.channel_id === channelId) &&
							value.referenced_message === undefined
						);
					};
					const resolveReferencedMessage = async (
						value: unknown,
						channelId: string,
					): Promise<Record<string, unknown> | undefined> => {
						if (!isRecord(value) || value.type !== 19 || !isRecord(value.message_reference)) return undefined;
						const reference = value.message_reference;
						if (
							typeof reference.message_id !== "string" ||
							!reference.message_id ||
							(reference.channel_id && reference.channel_id !== channelId)
						)
							return undefined;
						let original = value.referenced_message;
						if (original === undefined) {
							try {
								original = await lookup(
									`${DISCORD_API}/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(reference.message_id)}`,
								);
							} catch {
								if (!signal.aborted) logger.warn("Discord reply lookup failed");
								return undefined;
							}
						}
						if (!isRecord(original) || original.id !== reference.message_id) return undefined;
						return original;
					};
					const isBotAuthor = (value: Record<string, unknown> | undefined): boolean =>
						Boolean(value && isRecord(value.author) && value.author.id === accountId);
					const isBotReply = async (value: unknown, channelId: string): Promise<boolean> =>
						isBotAuthor(await resolveReferencedMessage(value, channelId));
					const forward = (message: MessengerMessage): void => {
						if (signal.aborted) return;
						try {
							void onMessage(message).catch(() => logger.warn("Discord message handler failed"));
						} catch {
							logger.warn("Discord message handler failed");
						}
					};
					const classify = async (message: MessengerMessage, raw: unknown): Promise<void> => {
						if (!config.allowedUserIds.includes(message.senderId)) {
							forward(message);
							return;
						}
						let referenced: Record<string, unknown> | undefined;
						let referencedResolved = false;
						const getReferenced = async (): Promise<Record<string, unknown> | undefined> => {
							if (!referencedResolved) {
								referencedResolved = true;
								referenced = await resolveReferencedMessage(raw, message.channelId);
							}
							return referenced;
						};
						const attachReplyAndForward = async (finalMessage: MessengerMessage): Promise<void> => {
							if (
								!finalMessage.replyTo &&
								isRecord(raw) &&
								raw.type === 19 &&
								(!config.allowedChannelIds ||
									config.allowedChannelIds.includes(finalMessage.channelId) ||
									(Boolean(finalMessage.parentChannelId) &&
										config.allowedChannelIds.includes(finalMessage.parentChannelId!)))
							) {
								const replyTo = extractDiscordMediaContext(await getReferenced());
								if (replyTo) finalMessage = { ...finalMessage, replyTo };
							}
							forward(finalMessage);
						};
						if (message.direct) {
							await attachReplyAndForward(message);
							return;
						}
						if (!message.mentioned && isRecord(raw) && raw.type === 19 && isBotAuthor(await getReferenced())) {
							message = { ...message, mentioned: true };
						}
						const thread = createdThreads.get(message.channelId);
						if (thread && thread.senderId === message.senderId) {
							await attachReplyAndForward({
								...message,
								threadId: message.channelId,
								parentChannelId: thread.parentChannelId,
							});
							return;
						}
						try {
							const channel = await lookup(`${DISCORD_API}/channels/${encodeURIComponent(message.channelId)}`);
							if (
								!isRecord(channel) ||
								typeof channel.type !== "number" ||
								![10, 11, 12].includes(channel.type) ||
								typeof channel.parent_id !== "string" ||
								!channel.parent_id ||
								(config.allowedChannelIds &&
									!config.allowedChannelIds.includes(message.channelId) &&
									!config.allowedChannelIds.includes(channel.parent_id))
							) {
								await attachReplyAndForward(message);
								return;
							}
							if (!message.mentioned && channel.owner_id !== accountId) {
								let before = message.messageId;
								for (;;) {
									const history = await lookup(
										`${DISCORD_API}/channels/${encodeURIComponent(message.channelId)}/messages?limit=100&before=${encodeURIComponent(before)}`,
									);
									if (!Array.isArray(history)) return;
									let invoked = false;
									for (const entry of history) {
										if (
											!isRecord(entry) ||
											!isRecord(entry.author) ||
											entry.author.bot ||
											entry.webhook_id ||
											typeof entry.author.id !== "string" ||
											!config.allowedUserIds.includes(entry.author.id)
										)
											continue;
										if (
											(Array.isArray(entry.mentions) &&
												entry.mentions.some(user => isRecord(user) && user.id === accountId)) ||
											(await isBotReply(entry, message.channelId))
										) {
											invoked = true;
											break;
										}
									}
									if (invoked) break;
									if (history.length < 100) {
										await attachReplyAndForward(message);
										return;
									}
									const last = history[history.length - 1];
									if (!isRecord(last) || typeof last.id !== "string" || !last.id || last.id === before) return;
									before = last.id;
								}
							}
							await attachReplyAndForward({
								...message,
								threadId: message.channelId,
								parentChannelId: channel.parent_id,
							});
						} catch {
							if (!signal.aborted) logger.warn("Discord thread lookup failed");
						}
						return;
					};
					const deliver = (message: MessengerMessage, raw: unknown): Promise<void> => {
						if (signal.aborted) return Promise.resolve();
						const allowedSender = config.allowedUserIds.includes(message.senderId);
						const directReplyLookup =
							message.direct &&
							allowedSender &&
							(!config.allowedChannelIds || config.allowedChannelIds.includes(message.channelId)) &&
							needsReplyRestLookup(raw, message.channelId);
						if ((message.direct && !directReplyLookup) || !allowedSender) {
							forward(message);
							return Promise.resolve();
						}
						const key = `${message.channelId}:${message.messageId}`;
						if (pendingClassifications.has(key) || pendingClassifications.size >= MAX_CLASSIFICATION_PENDING) {
							return Promise.resolve();
						}
						pendingClassifications.add(key);
						const previous = Promise.all([
							classificationTails.get(message.channelId),
							messageClassifications.get(message.channelId),
						]);
						const current = previous
							.then(() => (signal.aborted ? undefined : classify(message, raw)))
							.catch(() => logger.warn("Discord classification failed"));
						classificationTails.set(message.channelId, current);
						messageClassifications.set(message.messageId, current);
						void current.then(() => {
							pendingClassifications.delete(key);
							if (messageClassifications.get(message.messageId) === current)
								messageClassifications.delete(message.messageId);
							if (classificationTails.get(message.channelId) === current)
								classificationTails.delete(message.channelId);
						});
						return current;
					};
					await connectGateway(
						session.url ?? initialUrl,
						token!,
						accountId,
						session,
						deliver,
						signal,
						deps.WebSocket ?? WebSocket,
						clock,
					);
				} catch (error) {
					if (signal.aborted) return;
					if (error instanceof DiscordConfigurationError) throw error;
					if (
						error instanceof MessengerHttpError &&
						error.status >= 400 &&
						error.status < 500 &&
						error.status !== 429
					) {
						throw new DiscordConfigurationError(
							`Discord authentication or configuration failed (HTTP ${error.status})`,
						);
					}
					if (error instanceof MessengerHttpError && error.retryAfterMs !== undefined) {
						retryDelay = Math.max(retryDelay, error.retryAfterMs);
					}
					logger.warn("Discord connection failed; retrying");
				}
				if (signal.aborted) return;
				try {
					await waitForReconnect(retryDelay, signal, clock);
				} catch {
					if (signal.aborted) return;
					throw new Error("Discord reconnect wait failed");
				}
				delay = Math.min(delay * 2, 30_000);
			}
		},
		async prepare(message, signal) {
			if (message.direct) return message;
			if (message.threadId) {
				if (message.parentChannelId) rememberThread(message.threadId, message.parentChannelId, message.senderId);
				return message;
			}
			const channel = await messengerFetchJson(
				`${DISCORD_API}/channels/${encodeURIComponent(message.channelId)}`,
				{ headers: headers() },
				signal,
				deps.fetch,
			);
			if (!isRecord(channel) || typeof channel.type !== "number")
				throw new Error("Discord channel type unavailable");
			if ([10, 11, 12].includes(channel.type)) {
				if (typeof channel.parent_id !== "string" || !channel.parent_id)
					throw new Error("Discord thread parent unavailable");
				rememberThread(message.channelId, channel.parent_id, message.senderId);
				return { ...message, threadId: message.channelId, parentChannelId: channel.parent_id };
			}
			if (channel.type !== 0 && channel.type !== 5) throw new Error("Discord channel cannot host a reply thread");
			const thread = await messengerFetchJson(
				`${DISCORD_API}/channels/${encodeURIComponent(message.channelId)}/messages/${encodeURIComponent(message.messageId)}/threads`,
				{ method: "POST", headers: headers(), body: JSON.stringify({ name: `Request ${message.messageId}` }) },
				signal,
				deps.fetch,
			);
			if (!isRecord(thread) || typeof thread.id !== "string" || !thread.id)
				throw new Error("Discord thread creation returned no ID");
			rememberThread(thread.id, message.channelId, message.senderId);
			return { ...message, threadId: thread.id };
		},
		async status(message, state, signal) {
			const base = `${DISCORD_API}/channels/${encodeURIComponent(message.channelId)}/messages/${encodeURIComponent(message.messageId)}/reactions`;
			const processing = encodeURIComponent("⏳");
			if (state !== "processing") {
				try {
					await messengerFetchJson(
						`${base}/${processing}/@me`,
						{ method: "DELETE", headers: headers() },
						signal,
						deps.fetch,
					);
				} catch {
					logger.warn("Discord processing reaction removal failed");
				}
			}
			const emoji = state === "processing" ? "⏳" : state === "success" ? "✅" : "❌";
			try {
				await messengerFetchJson(
					`${base}/${encodeURIComponent(emoji)}/@me`,
					{ method: "PUT", headers: headers() },
					signal,
					deps.fetch,
				);
			} finally {
				if (state === "processing" && signal?.aborted) {
					try {
						await messengerFetchJson(
							`${base}/${processing}/@me`,
							{ method: "DELETE", headers: headers() },
							AbortSignal.timeout(3_000),
							deps.fetch,
						);
					} catch {
						logger.warn("Discord late processing reaction removal failed");
					}
				}
			}
		},
		async clearStatus(message, signal) {
			const base = `${DISCORD_API}/channels/${encodeURIComponent(message.channelId)}/messages/${encodeURIComponent(message.messageId)}/reactions`;
			await messengerFetchJson(
				`${base}/${encodeURIComponent("⏳")}/@me`,
				{ method: "DELETE", headers: headers() },
				signal,
				deps.fetch,
			);
		},
		releaseActivity(message) {
			activityMessages.delete(JSON.stringify([message.threadId ?? message.channelId, message.messageId]));
		},
		async activity(message, text, signal) {
			const channelId = message.threadId ?? message.channelId;
			const key = JSON.stringify([channelId, message.messageId]);
			const messages = `${DISCORD_API}/channels/${encodeURIComponent(channelId)}/messages`;
			const statusId = activityMessages.get(key);
			if (text === undefined) {
				if (!statusId) return;
				try {
					await messengerFetchJson(
						`${messages}/${encodeURIComponent(statusId)}`,
						{ method: "DELETE", headers: headers() },
						signal,
						deps.fetch,
					);
				} catch (error) {
					// Keep the ID so the caller can retry; a missing message is already removed.
					if (!(error instanceof MessengerHttpError && error.status === 404)) throw error;
				}
				activityMessages.delete(key);
				return;
			}
			const content = `⏳ ${text}`;
			if (statusId) {
				try {
					// Edits re-parse mentions with default allowances unless allowed_mentions is repeated.
					await messengerFetchJson(
						`${messages}/${encodeURIComponent(statusId)}`,
						{
							method: "PATCH",
							headers: headers(),
							body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
						},
						signal,
						deps.fetch,
					);
					return;
				} catch (error) {
					if (!(error instanceof MessengerHttpError && error.status === 404)) throw error;
					activityMessages.delete(key);
				}
			}
			const created = await messengerFetchJson(
				messages,
				{
					method: "POST",
					headers: headers(),
					body: JSON.stringify({ content, allowed_mentions: { parse: [] }, flags: DISCORD_ACTIVITY_FLAGS }),
				},
				signal,
				deps.fetch,
			);
			if (!isRecord(created) || typeof created.id !== "string" || !created.id)
				throw new Error("Discord activity message returned no ID");
			if (signal?.aborted) {
				try {
					await messengerFetchJson(
						`${messages}/${encodeURIComponent(created.id)}`,
						{ method: "DELETE", headers: headers() },
						AbortSignal.timeout(3_000),
						deps.fetch,
					);
				} catch {
					logger.warn("Discord late activity removal failed");
				}
				return;
			}
			activityMessages.set(key, created.id);
		},
		async send(message, text, signal) {
			let files: { name: string; data: Uint8Array }[] = [];
			if (config.artifactDir) {
				try {
					const result = await readMessengerArtifacts(config.artifactDir, message, text);
					text = result.text;
					files = result.files;
				} catch {
					await messengerFetchJson(
						`${DISCORD_API}/channels/${encodeURIComponent(message.threadId ?? message.channelId)}/messages`,
						{
							method: "POST",
							headers: headers(),
							body: JSON.stringify({
								content: "File delivery failed: check the output path and size (maximum 8 MiB).",
								allowed_mentions: { parse: [], replied_user: false },
							}),
						},
						signal,
						deps.fetch,
					);
					throw new Error("Discord artifact delivery failed");
				}
			}
			const { chunks, needsAttachment } = splitDiscordText(text);
			for (let index = 0; index < chunks.length + Number(needsAttachment); index++) {
				for (let attempt = 0; ; attempt++) {
					try {
						const attachment = index === chunks.length;
						const requestHeaders = headers();
						let body: string | FormData;
						if (attachment) {
							delete requestHeaders["Content-Type"];
							const form = new FormData();
							form.append(
								"payload_json",
								JSON.stringify({ allowed_mentions: { parse: [], replied_user: false } }),
							);
							form.append("files[0]", new Blob([text], { type: "text/plain; charset=utf-8" }), "response.txt");
							body = form;
						} else {
							body = JSON.stringify({
								content: chunks[index],
								allowed_mentions: { parse: [], replied_user: false },
								...(index === 0 &&
								message.messageId &&
								(!message.threadId || message.threadId === message.channelId)
									? { message_reference: { message_id: message.messageId, fail_if_not_exists: false } }
									: {}),
							});
						}
						await messengerFetchJson(
							`${DISCORD_API}/channels/${encodeURIComponent(message.threadId ?? message.channelId)}/messages`,
							{
								method: "POST",
								headers: requestHeaders,
								body,
							},
							signal,
							deps.fetch,
						);
						break;
					} catch (error) {
						if (error instanceof MessengerHttpError && error.status === 429 && attempt < 3 && !signal?.aborted) {
							try {
								await waitForReconnect(
									error.retryAfterMs ?? 1_000,
									signal ?? new AbortController().signal,
									clock,
								);
								if (!signal?.aborted) continue;
							} catch {
								// Cancellation or timer failure stops delivery without replaying prior chunks.
							}
						}
						logger.warn("Discord reply partially delivered", {
							deliveredChunks: Math.min(index, chunks.length),
							totalChunks: chunks.length,
							...(index === chunks.length ? { attachmentFailed: true } : {}),
						});
						throw error;
					}
				}
			}
			for (const file of files) {
				const requestHeaders = headers();
				delete requestHeaders["Content-Type"];
				const form = new FormData();
				form.append("payload_json", JSON.stringify({ allowed_mentions: { parse: [], replied_user: false } }));
				form.append("files[0]", new Blob([file.data]), file.name);
				for (let attempt = 0; ; attempt++) {
					try {
						await messengerFetchJson(
							`${DISCORD_API}/channels/${encodeURIComponent(message.threadId ?? message.channelId)}/messages`,
							{ method: "POST", headers: requestHeaders, body: form },
							signal,
							deps.fetch,
						);
						break;
					} catch (error) {
						if (error instanceof MessengerHttpError && error.status === 429 && attempt < 3 && !signal?.aborted) {
							await waitForReconnect(error.retryAfterMs ?? 1_000, signal ?? new AbortController().signal, clock);
							continue;
						}
						if (!signal?.aborted) {
							await messengerFetchJson(
								`${DISCORD_API}/channels/${encodeURIComponent(message.threadId ?? message.channelId)}/messages`,
								{
									method: "POST",
									headers: headers(),
									body: JSON.stringify({
										content: "File upload failed; some files may not have been delivered.",
										allowed_mentions: { parse: [], replied_user: false },
									}),
								},
								signal,
								deps.fetch,
							).catch(() => {});
						}
						throw error;
					}
				}
			}
		},
	};
}
