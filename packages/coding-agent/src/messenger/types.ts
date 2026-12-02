export type MessengerPlatform = "discord" | "telegram" | "slack";

export interface MessengerAttachment {
	url: string;
	proxyUrl?: string;
	filename: string;
	size: number;
	contentType?: string;
	width?: number;
	height?: number;
	description?: string;
	durationSecs?: number;
	isVoiceMessage?: boolean;
}

export interface MessengerEmbedMedia {
	url?: string;
	proxyUrl?: string;
	width?: number;
	height?: number;
}

export interface MessengerEmbed {
	type?: string;
	title?: string;
	description?: string;
	url?: string;
	author?: string;
	image?: MessengerEmbedMedia;
	thumbnail?: MessengerEmbedMedia;
	video?: MessengerEmbedMedia;
}

export type MessengerStickerFormat = "png" | "apng" | "lottie" | "gif" | "unknown";

export interface MessengerSticker {
	id: string;
	name: string;
	format: MessengerStickerFormat;
	url?: string;
}

export interface MessengerMediaContext {
	authorId?: string;
	authorName?: string;
	text?: string;
	attachments?: MessengerAttachment[];
	embeds?: MessengerEmbed[];
	stickers?: MessengerSticker[];
}

export interface MessengerMessage {
	platform: MessengerPlatform;
	accountId: string;
	channelId: string;
	senderId: string;
	messageId: string;
	text: string;
	threadId?: string;
	parentChannelId?: string;
	direct: boolean;
	mentioned: boolean;
	attachments?: MessengerAttachment[];
	embeds?: MessengerEmbed[];
	stickers?: MessengerSticker[];
	/** Replied-to message context (1-hop, e.g. Discord referenced_message). */
	replyTo?: MessengerMediaContext;
	/** Forwarded message snapshots (e.g. Discord message_snapshots). */
	forwarded?: MessengerMediaContext[];
}

export function hasMessengerMediaContext(context: MessengerMediaContext | undefined): boolean {
	if (!context) return false;
	return Boolean(
		context.text?.trim() || context.attachments?.length || context.embeds?.length || context.stickers?.length,
	);
}

export function hasMessengerMedia(message: MessengerMessage): boolean {
	if (message.attachments?.length || message.embeds?.length || message.stickers?.length) return true;
	if (hasMessengerMediaContext(message.replyTo)) return true;
	if (message.forwarded?.some(hasMessengerMediaContext)) return true;
	return false;
}

/** Report a short, human-readable description of the work in progress. */
export type MessengerActivityReporter = (text: string) => void;

export interface MessengerAdapter {
	platform: MessengerPlatform;
	start(onMessage: (message: MessengerMessage) => Promise<void>, signal: AbortSignal): Promise<void>;
	send(message: MessengerMessage, text: string, signal?: AbortSignal): Promise<void>;
	prepare?(message: MessengerMessage, signal?: AbortSignal): Promise<MessengerMessage>;
	status?(
		message: MessengerMessage,
		status: "processing" | "success" | "failure",
		signal?: AbortSignal,
	): Promise<void>;
	/** Remove an in-progress status after cancellation without adding a terminal status. */
	clearStatus?(message: MessengerMessage, signal?: AbortSignal): Promise<void>;
	/**
	 * Show `text` (one sanitized line) as the request's single in-progress status, editing it in place on
	 * later calls; `undefined` removes it. The gateway serializes and throttles calls per request.
	 */
	activity?(message: MessengerMessage, text: string | undefined, signal?: AbortSignal): Promise<void>;
	/** Forget request-local cosmetic activity state after the gateway finishes cleanup retries. */
	releaseActivity?(message: MessengerMessage): void;
}

export interface MessengerPlatformConfig {
	tokenEnv: string;
	appTokenEnv?: string;
	allowedUserIds: string[];
	allowedChannelIds?: string[];
	/** Dedicated operator-approved directory for Discord output files. */
	artifactDir?: string;
}

export interface MessengerConfig {
	cwd: string;
	sessionDir: string;
	toolNames: string[];
	platforms: Partial<Record<MessengerPlatform, MessengerPlatformConfig>>;
}

export interface MessengerTransportDeps {
	fetch?: typeof fetch;
	WebSocket?: typeof WebSocket;
}

export type MessengerReply = (
	message: MessengerMessage,
	signal: AbortSignal,
	onActivity?: MessengerActivityReporter,
) => Promise<string>;
/** A partially initialized SDK must not be retried inside a live gateway. */
export class MessengerFatalError extends Error {
	constructor() {
		super("Messenger session initialization failed; restart required");
		this.name = "MessengerFatalError";
	}
}
