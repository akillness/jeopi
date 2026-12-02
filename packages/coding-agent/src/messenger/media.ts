import * as path from "node:path";
import type { ImageContent } from "jeopi-ai";
import { parseImageMetadata, prompt } from "jeopi-utils";
import mediaPromptTemplate from "../prompts/system/messenger-media.md" with { type: "text" };
import {
	ensureSupportedImageInput,
	MAX_IMAGE_INPUT_BYTES,
	SUPPORTED_INPUT_IMAGE_MIME_TYPES,
} from "../utils/image-loading";
import { prepareMessengerArtifactDirectory, renderMessengerArtifactPrompt, stageMessengerInputFile } from "./artifacts";
import type {
	MessengerAttachment,
	MessengerEmbed,
	MessengerEmbedMedia,
	MessengerMediaContext,
	MessengerMessage,
	MessengerSticker,
} from "./types";

export const MAX_DISCORD_ATTACHMENTS_PER_SOURCE = 10;
export const MAX_DISCORD_MEDIA_DOWNLOADS = 10;
export const MAX_DISCORD_INLINE_IMAGES = 10;
export const MAX_DISCORD_MEDIA_BYTES = MAX_IMAGE_INPUT_BYTES;
export const MAX_DISCORD_INLINE_TEXT_FILE_BYTES = 64 * 1024;
export const MAX_DISCORD_INLINE_TEXT_TOTAL_BYTES = 128 * 1024;

const MAX_REDIRECT_HOPS = 2;
const DEFAULT_MEDIA_TIMEOUT_MS = 30_000;
const MAX_EMBED_DESCRIPTION_SUMMARY = 600;
const DISCORD_IMAGE_PROXY_HOST = /^images-ext-\d+\.discordapp\.net$/u;

const RASTER_IMAGE_EXTENSIONS = new Set([
	".png",
	".jpg",
	".jpeg",
	".gif",
	".webp",
	".bmp",
	".tif",
	".tiff",
	".avif",
	".heic",
	".heif",
	".ico",
]);

const TEXT_MIME_EXACT = new Set([
	"application/json",
	"application/ld+json",
	"application/xml",
	"application/xhtml+xml",
	"application/javascript",
	"application/x-javascript",
	"application/typescript",
	"application/x-typescript",
	"application/yaml",
	"application/x-yaml",
	"application/toml",
	"application/x-sh",
	"application/x-shellscript",
	"application/sql",
	"application/graphql",
	"image/svg+xml",
]);

const TEXT_EXTENSIONS = new Set([
	".txt",
	".md",
	".markdown",
	".json",
	".json5",
	".jsonl",
	".yaml",
	".yml",
	".toml",
	".xml",
	".svg",
	".csv",
	".tsv",
	".log",
	".ini",
	".cfg",
	".conf",
	".env",
	".sh",
	".bash",
	".zsh",
	".fish",
	".ps1",
	".bat",
	".py",
	".rb",
	".js",
	".mjs",
	".cjs",
	".ts",
	".mts",
	".cts",
	".tsx",
	".jsx",
	".html",
	".htm",
	".css",
	".scss",
	".less",
	".sql",
	".graphql",
	".gql",
	".rs",
	".go",
	".java",
	".kt",
	".kts",
	".c",
	".h",
	".cc",
	".cpp",
	".hpp",
	".cs",
	".swift",
	".php",
	".lua",
	".r",
	".tex",
	".diff",
	".patch",
	".dockerfile",
	".gitignore",
	".editorconfig",
]);

const TEXT_BASENAMES = new Set(["dockerfile", "makefile", "license", "readme"]);

const EXTENSION_LANGUAGES: Record<string, string> = {
	".md": "markdown",
	".markdown": "markdown",
	".json": "json",
	".json5": "json",
	".jsonl": "json",
	".yaml": "yaml",
	".yml": "yaml",
	".toml": "toml",
	".xml": "xml",
	".svg": "xml",
	".html": "html",
	".htm": "html",
	".css": "css",
	".scss": "scss",
	".sh": "bash",
	".bash": "bash",
	".zsh": "bash",
	".py": "python",
	".rb": "ruby",
	".js": "javascript",
	".mjs": "javascript",
	".cjs": "javascript",
	".ts": "typescript",
	".mts": "typescript",
	".cts": "typescript",
	".tsx": "tsx",
	".jsx": "jsx",
	".sql": "sql",
	".rs": "rust",
	".go": "go",
	".java": "java",
	".kt": "kotlin",
	".c": "c",
	".h": "c",
	".cc": "cpp",
	".cpp": "cpp",
	".hpp": "cpp",
	".cs": "csharp",
	".swift": "swift",
	".php": "php",
	".diff": "diff",
	".patch": "diff",
	".csv": "csv",
	".txt": "text",
	".log": "text",
};

export interface PreparedDiscordMediaInput {
	contextPrompt: string;
	images: ImageContent[];
}

export interface PrepareDiscordMediaOptions {
	fetchImpl?: typeof fetch;
	timeoutMs?: number;
}

interface RenderedMediaItem {
	summary: string;
	inlineText?: {
		fence: string;
		language: string;
		content: string;
	};
}

interface RenderedQuotedSection {
	heading: string;
	author?: string;
	text?: string;
	items: RenderedMediaItem[];
}

interface MediaProcessingState {
	artifactDirectory?: string;
	messageId: string;
	signal: AbortSignal;
	fetchImpl: typeof fetch;
	timeoutMs: number;
	images: ImageContent[];
	stagedPaths: string[];
	stagedIndex: number;
	downloadsUsed: number;
	inlineTextRemaining: number;
	seenUrls: Map<string, string>;
}

class MediaAbortError extends Error {
	constructor() {
		super("Media download aborted");
		this.name = "MediaAbortError";
	}
}

export function validateDiscordMediaUrl(rawUrl: string): URL | undefined {
	let url: URL;
	try {
		url = new URL(rawUrl);
	} catch {
		return undefined;
	}
	if (url.protocol !== "https:" || url.port || url.username || url.password) return undefined;
	if (url.hostname === "cdn.discordapp.com") {
		if (
			url.pathname.startsWith("/attachments/") ||
			url.pathname.startsWith("/ephemeral-attachments/") ||
			url.pathname.startsWith("/stickers/") ||
			url.pathname.startsWith("/embeds/")
		) {
			return url;
		}
		return undefined;
	}
	if (url.hostname === "media.discordapp.net") {
		if (
			url.pathname.startsWith("/attachments/") ||
			url.pathname.startsWith("/ephemeral-attachments/") ||
			url.pathname.startsWith("/stickers/") ||
			url.pathname.startsWith("/external/")
		) {
			return url;
		}
		return undefined;
	}
	if (DISCORD_IMAGE_PROXY_HOST.test(url.hostname) && url.pathname.startsWith("/")) {
		return url;
	}
	return undefined;
}

function parseBaseMime(contentType: string | undefined): string | undefined {
	if (!contentType) return undefined;
	const mime = contentType.split(";")[0]?.trim().toLowerCase();
	return mime || undefined;
}

function isRasterImageHint(mime: string | undefined, filename: string): boolean {
	if (mime === "image/svg+xml") return false;
	if (mime?.startsWith("image/")) return true;
	const ext = path.extname(filename).toLowerCase();
	return Boolean(ext && RASTER_IMAGE_EXTENSIONS.has(ext));
}

function isTextHint(mime: string | undefined, filename: string): boolean {
	if (mime?.startsWith("text/")) return true;
	if (mime && (TEXT_MIME_EXACT.has(mime) || mime.endsWith("+json") || mime.endsWith("+xml"))) return true;
	const lowerBase = path.basename(filename).toLowerCase();
	if (TEXT_BASENAMES.has(lowerBase)) return true;
	const ext = path.extname(lowerBase);
	return Boolean(ext && TEXT_EXTENSIONS.has(ext));
}

function shouldDownloadAttachment(attachment: MessengerAttachment, hasArtifactDir: boolean): boolean {
	if (hasArtifactDir) return true;
	const mime = parseBaseMime(attachment.contentType);
	if (isRasterImageHint(mime, attachment.filename)) return true;
	if (isTextHint(mime, attachment.filename)) return attachment.size <= MAX_DISCORD_INLINE_TEXT_FILE_BYTES;
	if (!mime || mime === "application/octet-stream") {
		if (attachment.size <= MAX_DISCORD_INLINE_TEXT_FILE_BYTES) return true;
		return !path.extname(attachment.filename);
	}
	return false;
}

function formatByteSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function formatDuration(seconds: number): string {
	const rounded = Math.round(seconds * 10) / 10;
	return `${rounded}s`;
}

function sanitizeInlineLabel(value: string, maxLength = 200): string {
	const collapsed = value.replace(/\s+/gu, " ").trim();
	if (collapsed.length <= maxLength) return collapsed;
	return `${collapsed.slice(0, maxLength)}…`;
}

function computeSafeFence(content: string): string {
	let longestRun = 2;
	const matches = content.match(/`+/gu);
	if (matches) {
		for (const match of matches) {
			if (match.length > longestRun) longestRun = match.length;
		}
	}
	return "`".repeat(longestRun + 1);
}

function inferCodeLanguage(filename: string, mime: string | undefined): string {
	const ext = path.extname(filename).toLowerCase();
	if (ext && EXTENSION_LANGUAGES[ext]) return EXTENSION_LANGUAGES[ext];
	if (mime === "application/json" || mime?.endsWith("+json")) return "json";
	if (mime === "application/xml" || mime === "image/svg+xml" || mime?.endsWith("+xml")) return "xml";
	return "text";
}

function decodeUtf8Text(bytes: Uint8Array): string | undefined {
	if (bytes.includes(0)) return undefined;
	let controlCount = 0;
	for (let i = 0; i < bytes.length; i++) {
		const b = bytes[i];
		if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) controlCount++;
	}
	if (bytes.length > 0 && controlCount / bytes.length > 0.01) return undefined;
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return undefined;
	}
}

async function withAbort<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) throw new MediaAbortError();
	const stopped = Promise.withResolvers<never>();
	const abort = (): void => stopped.reject(new MediaAbortError());
	signal.addEventListener("abort", abort, { once: true });
	try {
		return await Promise.race([operation(), stopped.promise]);
	} finally {
		signal.removeEventListener("abort", abort);
	}
}

type FetchMediaResult = { ok: true; bytes: Uint8Array; contentType?: string } | { ok: false; reason: string };

async function fetchDiscordMediaBytes(rawUrl: string, state: MediaProcessingState): Promise<FetchMediaResult> {
	if (state.signal.aborted) throw new MediaAbortError();
	let currentUrl = rawUrl;
	for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
		const validated = validateDiscordMediaUrl(currentUrl);
		if (!validated) {
			return {
				ok: false,
				reason: hop === 0 ? "untrusted media URL" : "redirect to untrusted host blocked",
			};
		}
		const downloadSignal = AbortSignal.any([state.signal, AbortSignal.timeout(state.timeoutMs)]);
		let response: Response;
		try {
			response = await withAbort(
				() => state.fetchImpl(validated, { signal: downloadSignal, redirect: "manual" }),
				downloadSignal,
			);
		} catch (error) {
			if (state.signal.aborted) throw error instanceof MediaAbortError ? error : new MediaAbortError();
			if (downloadSignal.aborted) return { ok: false, reason: "download timed out" };
			return { ok: false, reason: "download failed" };
		}
		if (response.status >= 300 && response.status < 400) {
			void response.body?.cancel().catch(() => {});
			const location = response.headers.get("location");
			if (!location) return { ok: false, reason: "invalid redirect response" };
			if (hop >= MAX_REDIRECT_HOPS) return { ok: false, reason: "too many redirects" };
			try {
				currentUrl = new URL(location, validated).toString();
			} catch {
				return { ok: false, reason: "invalid redirect URL" };
			}
			continue;
		}
		if (!response.ok) {
			void response.body?.cancel().catch(() => {});
			return { ok: false, reason: `HTTP ${response.status}` };
		}
		const contentLengthHeader = response.headers.get("content-length");
		if (contentLengthHeader) {
			const declaredLength = Number(contentLengthHeader);
			if (Number.isFinite(declaredLength) && declaredLength > MAX_DISCORD_MEDIA_BYTES) {
				void response.body?.cancel().catch(() => {});
				return { ok: false, reason: "exceeds 20 MiB download limit" };
			}
		}
		if (!response.body) return { ok: false, reason: "empty response body" };
		const reader = response.body.getReader();
		const chunks: Uint8Array[] = [];
		let totalBytes = 0;
		try {
			while (true) {
				const { done, value } = await withAbort(() => reader.read(), downloadSignal);
				if (done) break;
				totalBytes += value.byteLength;
				if (totalBytes > MAX_DISCORD_MEDIA_BYTES) {
					return { ok: false, reason: "exceeds 20 MiB download limit" };
				}
				chunks.push(value);
			}
		} catch (error) {
			if (state.signal.aborted) throw error instanceof MediaAbortError ? error : new MediaAbortError();
			if (downloadSignal.aborted) return { ok: false, reason: "download timed out" };
			return { ok: false, reason: "download interrupted" };
		} finally {
			void reader.cancel().catch(() => {});
		}
		return {
			ok: true,
			bytes: Buffer.concat(chunks),
			contentType: response.headers.get("content-type") ?? undefined,
		};
	}
	return { ok: false, reason: "too many redirects" };
}

async function resolveImageContent(
	bytes: Uint8Array,
	declaredMime: string | undefined,
	filename: string,
): Promise<{ image: ImageContent; width?: number; height?: number } | undefined> {
	const metadata = parseImageMetadata(bytes);
	if (metadata) {
		return {
			image: {
				type: "image",
				data: Buffer.from(bytes).toString("base64"),
				mimeType: metadata.mimeType,
			},
			width: metadata.width,
			height: metadata.height,
		};
	}
	if (!isRasterImageHint(declaredMime, filename)) return undefined;
	if (declaredMime && SUPPORTED_INPUT_IMAGE_MIME_TYPES.has(declaredMime)) return undefined;
	const ext = path.extname(filename).toLowerCase();
	if (!declaredMime && (ext === ".png" || ext === ".jpg" || ext === ".jpeg" || ext === ".gif" || ext === ".webp")) {
		return undefined;
	}
	const converted = await ensureSupportedImageInput({
		type: "image",
		data: Buffer.from(bytes).toString("base64"),
		mimeType: declaredMime ?? "image/x-unknown",
	});
	if (!converted) return undefined;
	const convertedMeta = parseImageMetadata(Buffer.from(converted.data, "base64"));
	if (!convertedMeta) return undefined;
	return { image: converted, width: convertedMeta.width, height: convertedMeta.height };
}

function buildAttachmentDetails(
	attachment: MessengerAttachment,
	resolvedMime: string | undefined,
	resolvedWidth: number | undefined,
	resolvedHeight: number | undefined,
	extras: string[],
): string {
	const parts: string[] = [];
	if (resolvedMime) parts.push(resolvedMime);
	parts.push(formatByteSize(attachment.size));
	const width = resolvedWidth ?? attachment.width;
	const height = resolvedHeight ?? attachment.height;
	if (width && height) parts.push(`${width}x${height}`);
	if (attachment.durationSecs !== undefined) parts.push(formatDuration(attachment.durationSecs));
	if (attachment.description) parts.push(`alt: "${sanitizeInlineLabel(attachment.description, 300)}"`);
	parts.push(...extras);
	const kind = attachment.isVoiceMessage ? "Voice message" : "Attachment";
	return `${kind} \`${sanitizeInlineLabel(attachment.filename, 120)}\` (${parts.join(", ")})`;
}

async function processAttachments(
	attachments: MessengerAttachment[] | undefined,
	state: MediaProcessingState,
): Promise<RenderedMediaItem[]> {
	if (!attachments?.length) return [];
	const items: RenderedMediaItem[] = [];
	const visible = attachments.slice(0, MAX_DISCORD_ATTACHMENTS_PER_SOURCE);
	for (const attachment of visible) {
		if (state.signal.aborted) throw new MediaAbortError();
		const declaredMime = parseBaseMime(attachment.contentType);
		if (!Number.isFinite(attachment.size) || attachment.size < 0) {
			items.push({
				summary: buildAttachmentDetails(attachment, declaredMime, undefined, undefined, [
					"skipped: invalid declared size",
				]),
			});
			continue;
		}
		if (attachment.size > MAX_DISCORD_MEDIA_BYTES) {
			items.push({
				summary: buildAttachmentDetails(attachment, declaredMime, undefined, undefined, [
					"skipped: exceeds 20 MiB download limit",
				]),
			});
			continue;
		}
		const fetchUrl =
			(validateDiscordMediaUrl(attachment.url) ? attachment.url : undefined) ??
			(attachment.proxyUrl && validateDiscordMediaUrl(attachment.proxyUrl) ? attachment.proxyUrl : undefined);
		if (!fetchUrl) {
			items.push({
				summary: buildAttachmentDetails(attachment, declaredMime, undefined, undefined, [
					"skipped: untrusted media URL",
				]),
			});
			continue;
		}
		const alreadySeen = state.seenUrls.get(fetchUrl);
		if (alreadySeen) {
			items.push({
				summary: buildAttachmentDetails(attachment, declaredMime, undefined, undefined, [alreadySeen]),
			});
			continue;
		}
		if (!shouldDownloadAttachment(attachment, Boolean(state.artifactDirectory))) {
			const note =
				isTextHint(declaredMime, attachment.filename) && attachment.size > MAX_DISCORD_INLINE_TEXT_FILE_BYTES
					? "metadata only: text file exceeds 64 KiB inline limit"
					: "metadata only";
			items.push({
				summary: buildAttachmentDetails(attachment, declaredMime, undefined, undefined, [note]),
			});
			continue;
		}
		if (state.downloadsUsed >= MAX_DISCORD_MEDIA_DOWNLOADS) {
			items.push({
				summary: buildAttachmentDetails(attachment, declaredMime, undefined, undefined, [
					`skipped: max ${MAX_DISCORD_MEDIA_DOWNLOADS} media downloads per message reached`,
				]),
			});
			continue;
		}
		state.downloadsUsed += 1;
		const downloaded = await fetchDiscordMediaBytes(fetchUrl, state);
		if (!downloaded.ok) {
			items.push({
				summary: buildAttachmentDetails(attachment, declaredMime, undefined, undefined, [
					`download failed: ${downloaded.reason}`,
				]),
			});
			continue;
		}
		const responseMime = parseBaseMime(downloaded.contentType);
		const effectiveMime = declaredMime ?? responseMime;
		const extras: string[] = [];
		if (state.artifactDirectory) {
			try {
				const stagedPath = await stageMessengerInputFile(
					state.artifactDirectory,
					state.messageId,
					state.stagedIndex++,
					attachment.filename,
					downloaded.bytes,
				);
				state.stagedPaths.push(stagedPath);
				extras.push(`saved: ${stagedPath}`);
			} catch {
				extras.push("staging failed");
			}
		}
		const resolvedImage = await resolveImageContent(downloaded.bytes, effectiveMime, attachment.filename);
		const markSeen = (note: string): void => {
			state.seenUrls.set(fetchUrl, note);
			if (attachment.proxyUrl && validateDiscordMediaUrl(attachment.proxyUrl)) {
				state.seenUrls.set(attachment.proxyUrl, note);
			}
		};
		if (resolvedImage) {
			if (state.images.length < MAX_DISCORD_INLINE_IMAGES) {
				state.images.push(resolvedImage.image);
				const label = `[Image #${state.images.length}]`;
				markSeen(`same as ${label}`);
				items.push({
					summary: `${label} ${buildAttachmentDetails(
						attachment,
						resolvedImage.image.mimeType,
						resolvedImage.width,
						resolvedImage.height,
						extras,
					)}`,
				});
			} else {
				extras.push(`image attachment limit (${MAX_DISCORD_INLINE_IMAGES}) reached`);
				items.push({
					summary: buildAttachmentDetails(
						attachment,
						resolvedImage.image.mimeType,
						resolvedImage.width,
						resolvedImage.height,
						extras,
					),
				});
			}
			continue;
		}
		if (isRasterImageHint(effectiveMime, attachment.filename)) {
			extras.push("unsupported image format");
			items.push({
				summary: buildAttachmentDetails(attachment, effectiveMime, undefined, undefined, extras),
			});
			continue;
		}
		const textEligible =
			downloaded.bytes.byteLength <= MAX_DISCORD_INLINE_TEXT_FILE_BYTES &&
			state.inlineTextRemaining >= downloaded.bytes.byteLength &&
			(isTextHint(effectiveMime, attachment.filename) ||
				!effectiveMime ||
				effectiveMime === "application/octet-stream");
		if (textEligible) {
			const decoded = decodeUtf8Text(downloaded.bytes);
			if (decoded !== undefined) {
				if (decoded.length === 0) {
					markSeen("empty file");
					extras.push("empty file");
					items.push({
						summary: buildAttachmentDetails(
							attachment,
							effectiveMime ?? "text/plain",
							undefined,
							undefined,
							extras,
						),
					});
					continue;
				}
				state.inlineTextRemaining -= downloaded.bytes.byteLength;
				markSeen("already inlined above");
				extras.push("inlined below");
				items.push({
					summary: buildAttachmentDetails(attachment, effectiveMime ?? "text/plain", undefined, undefined, extras),
					inlineText: {
						fence: computeSafeFence(decoded),
						language: inferCodeLanguage(attachment.filename, effectiveMime),
						content: decoded,
					},
				});
				continue;
			}
		}
		items.push({
			summary: buildAttachmentDetails(attachment, effectiveMime, undefined, undefined, extras),
		});
	}
	if (attachments.length > MAX_DISCORD_ATTACHMENTS_PER_SOURCE) {
		const omitted = attachments.length - MAX_DISCORD_ATTACHMENTS_PER_SOURCE;
		items.push({
			summary: `${omitted} additional attachment(s) omitted (max ${MAX_DISCORD_ATTACHMENTS_PER_SOURCE} per message)`,
		});
	}
	return items;
}

function selectEmbedVisual(embed: MessengerEmbed): { kind: string; media: MessengerEmbedMedia } | undefined {
	if (embed.image?.proxyUrl || embed.image?.url) return { kind: "image", media: embed.image };
	if (embed.thumbnail?.proxyUrl || embed.thumbnail?.url) return { kind: "thumbnail", media: embed.thumbnail };
	return undefined;
}

async function processEmbeds(
	embeds: MessengerEmbed[] | undefined,
	state: MediaProcessingState,
): Promise<RenderedMediaItem[]> {
	if (!embeds?.length) return [];
	const items: RenderedMediaItem[] = [];
	for (const embed of embeds) {
		if (state.signal.aborted) throw new MediaAbortError();
		const metaParts: string[] = [];
		if (embed.type) metaParts.push(embed.type);
		if (embed.author) metaParts.push(`by ${sanitizeInlineLabel(embed.author, 100)}`);
		if (embed.url) metaParts.push(`url: ${embed.url}`);
		if (embed.video?.url || embed.video?.proxyUrl) {
			const videoDims =
				embed.video.width && embed.video.height ? ` (${embed.video.width}x${embed.video.height})` : "";
			metaParts.push(`video: ${embed.video.url ?? embed.video.proxyUrl}${videoDims}`);
		}
		const titlePart = embed.title ? ` "${sanitizeInlineLabel(embed.title, 160)}"` : "";
		const descPart = embed.description
			? ` — ${sanitizeInlineLabel(embed.description, MAX_EMBED_DESCRIPTION_SUMMARY)}`
			: "";
		const visual = selectEmbedVisual(embed);
		let imagePrefix = "";
		if (visual) {
			const candidateUrls = [visual.media.proxyUrl, visual.media.url].filter((u): u is string => Boolean(u));
			const trustedUrl = candidateUrls.find(u => Boolean(validateDiscordMediaUrl(u)));
			const displayUrl = trustedUrl ?? candidateUrls[0];
			if (displayUrl) {
				if (!trustedUrl) {
					metaParts.push(`${visual.kind} url: ${displayUrl} (external URL not fetched)`);
				} else {
					const alreadySeen = state.seenUrls.get(trustedUrl);
					if (alreadySeen) {
						metaParts.push(`${visual.kind}: ${alreadySeen}`);
					} else if (state.images.length >= MAX_DISCORD_INLINE_IMAGES) {
						metaParts.push(`${visual.kind} skipped: image limit reached`);
					} else if (state.downloadsUsed >= MAX_DISCORD_MEDIA_DOWNLOADS) {
						metaParts.push(`${visual.kind} skipped: download limit reached`);
					} else {
						state.downloadsUsed += 1;
						const downloaded = await fetchDiscordMediaBytes(trustedUrl, state);
						if (!downloaded.ok) {
							metaParts.push(`${visual.kind} download failed: ${downloaded.reason}`);
						} else {
							const resolved = await resolveImageContent(
								downloaded.bytes,
								parseBaseMime(downloaded.contentType),
								"",
							);
							if (resolved) {
								state.images.push(resolved.image);
								const label = `[Image #${state.images.length}]`;
								imagePrefix = `${label} `;
								state.seenUrls.set(trustedUrl, `same as ${label}`);
								const dims =
									(resolved.width ?? visual.media.width) && (resolved.height ?? visual.media.height)
										? `, ${resolved.width ?? visual.media.width}x${resolved.height ?? visual.media.height}`
										: "";
								metaParts.push(`${visual.kind}: ${resolved.image.mimeType}${dims}`);
							} else {
								metaParts.push(`${visual.kind}: unsupported image format`);
							}
						}
					}
				}
			}
		}
		const details = metaParts.length > 0 ? ` (${metaParts.join(", ")})` : "";
		items.push({
			summary: `${imagePrefix}Embed${titlePart}${details}${descPart}`,
		});
	}
	return items;
}

async function processStickers(
	stickers: MessengerSticker[] | undefined,
	state: MediaProcessingState,
): Promise<RenderedMediaItem[]> {
	if (!stickers?.length) return [];
	const items: RenderedMediaItem[] = [];
	for (const sticker of stickers) {
		if (state.signal.aborted) throw new MediaAbortError();
		const name = sanitizeInlineLabel(sticker.name, 120);
		if (!sticker.url || !validateDiscordMediaUrl(sticker.url)) {
			items.push({
				summary: `Sticker \`${name}\` (${sticker.format} — metadata only)`,
			});
			continue;
		}
		const alreadySeen = state.seenUrls.get(sticker.url);
		if (alreadySeen) {
			items.push({ summary: `Sticker \`${name}\` (${sticker.format}, ${alreadySeen})` });
			continue;
		}
		if (state.images.length >= MAX_DISCORD_INLINE_IMAGES || state.downloadsUsed >= MAX_DISCORD_MEDIA_DOWNLOADS) {
			items.push({ summary: `Sticker \`${name}\` (${sticker.format} — skipped: media limit reached)` });
			continue;
		}
		state.downloadsUsed += 1;
		const downloaded = await fetchDiscordMediaBytes(sticker.url, state);
		if (!downloaded.ok) {
			items.push({
				summary: `Sticker \`${name}\` (${sticker.format} — download failed: ${downloaded.reason})`,
			});
			continue;
		}
		const resolved = await resolveImageContent(
			downloaded.bytes,
			parseBaseMime(downloaded.contentType),
			`${sticker.id}.${sticker.format === "gif" ? "gif" : "png"}`,
		);
		if (resolved) {
			state.images.push(resolved.image);
			const label = `[Image #${state.images.length}]`;
			state.seenUrls.set(sticker.url, `same as ${label}`);
			items.push({
				summary: `${label} Sticker \`${name}\` (${sticker.format}, ${resolved.image.mimeType})`,
			});
		} else {
			items.push({
				summary: `Sticker \`${name}\` (${sticker.format} — unsupported sticker image)`,
			});
		}
	}
	return items;
}

async function processQuotedContext(
	heading: string,
	context: MessengerMediaContext,
	state: MediaProcessingState,
): Promise<RenderedQuotedSection | undefined> {
	const items: RenderedMediaItem[] = [
		...(await processAttachments(context.attachments, state)),
		...(await processEmbeds(context.embeds, state)),
		...(await processStickers(context.stickers, state)),
	];
	const text = context.text?.trim() || undefined;
	if (!text && items.length === 0) return undefined;
	const author = context.authorName ?? context.authorId;
	return {
		heading,
		...(author ? { author: sanitizeInlineLabel(author, 100) } : {}),
		...(text ? { text } : {}),
		items,
	};
}

export async function prepareDiscordMediaInput(
	artifactRoot: string | undefined,
	message: MessengerMessage,
	signal: AbortSignal,
	options: PrepareDiscordMediaOptions = {},
): Promise<PreparedDiscordMediaInput> {
	if (message.platform !== "discord") return { contextPrompt: "", images: [] };
	if (signal.aborted) throw new MediaAbortError();
	const artifactDirectory = artifactRoot ? await prepareMessengerArtifactDirectory(artifactRoot, message) : undefined;
	const state: MediaProcessingState = {
		artifactDirectory,
		messageId: message.messageId,
		signal,
		fetchImpl: options.fetchImpl ?? fetch,
		timeoutMs: options.timeoutMs ?? DEFAULT_MEDIA_TIMEOUT_MS,
		images: [],
		stagedPaths: [],
		stagedIndex: 0,
		downloadsUsed: 0,
		inlineTextRemaining: MAX_DISCORD_INLINE_TEXT_TOTAL_BYTES,
		seenUrls: new Map(),
	};
	const directItems: RenderedMediaItem[] = [
		...(await processAttachments(message.attachments, state)),
		...(await processEmbeds(message.embeds, state)),
		...(await processStickers(message.stickers, state)),
	];
	const sections: RenderedQuotedSection[] = [];
	if (message.replyTo) {
		const section = await processQuotedContext("[Replied message]", message.replyTo, state);
		if (section) sections.push(section);
	}
	if (message.forwarded?.length) {
		for (const [index, forwarded] of message.forwarded.entries()) {
			const heading = message.forwarded.length > 1 ? `[Forwarded message #${index + 1}]` : "[Forwarded message]";
			const section = await processQuotedContext(heading, forwarded, state);
			if (section) sections.push(section);
		}
	}
	const artifactGuidance = artifactDirectory
		? renderMessengerArtifactPrompt(artifactDirectory, state.stagedPaths).trim()
		: undefined;
	if (directItems.length === 0 && sections.length === 0 && !artifactGuidance) {
		return { contextPrompt: "", images: [] };
	}
	const contextPrompt = prompt
		.render(mediaPromptTemplate, {
			directItems,
			sections,
			artifactGuidance,
		})
		.trim();
	return { contextPrompt, images: state.images };
}
