import bigInt from "big-integer";
import Fastify, { FastifyInstance } from "fastify";
import { vi } from "vitest";
import { Api } from "teleproto";
import { MessageRoute } from "../../src/routes/message/MessageRoute";
import { S3UploadService } from "../../src/services/S3UploadService";
import { TelegramClientService } from "../../src/telegram/TelegramClientService";

export interface PendingDownload {
	signal?: AbortSignal;
	progress(bytes: number): void;
	finish(data?: Buffer): void;
	fail(error: Error): void;
}

export const DC_ID = 2;

export function documentMessage(id: number): Api.Message {
	const document = new Api.Document({
		id: bigInt(id * 10),
		accessHash: bigInt(1),
		fileReference: Buffer.from([1]),
		date: 0,
		mimeType: "application/pdf",
		size: bigInt(100),
		dcId: DC_ID,
		attributes: [],
	});
	return new Api.Message({
		id,
		peerId: new Api.PeerUser({ userId: bigInt(1) }),
		date: 0,
		message: "",
		media: new Api.MessageMediaDocument({ document }),
	});
}

export function plainMessage(id: number): Api.Message {
	return new Api.Message({
		id,
		peerId: new Api.PeerUser({ userId: bigInt(1) }),
		date: 0,
		message: "text only",
	});
}

/**
 * Fake Telegram client. A download stays pending until the test settles it; on
 * abort it resolves with partial bytes, the way teleproto does, so a route
 * that ignores the abort would upload truncated data.
 */
export function installTelegram(options: { messages: Api.Message[]; autoFinish?: boolean }) {
	const downloads: PendingDownload[] = [];
	const balances = new Map<string, unknown>();

	const downloadFile = vi.fn(
		(_location: unknown, opts: { signal?: AbortSignal; progressCallback?: (n: unknown) => void }) =>
			new Promise<Buffer>((resolve, reject) => {
				let settled = false;
				const settle = (fn: () => void) => {
					if (settled) return;
					settled = true;
					fn();
				};
				opts.signal?.addEventListener("abort", () =>
					settle(() => resolve(Buffer.from("partial"))),
				);
				downloads.push({
					signal: opts.signal,
					progress: (bytes) => opts.progressCallback?.(bigInt(bytes)),
					finish: (data = Buffer.from("full-file-bytes")) => settle(() => resolve(data)),
					fail: (error) => settle(() => reject(error)),
				});
				if (options.autoFinish) downloads[downloads.length - 1].finish();
			}),
	);

	const client = {
		getInputEntity: vi.fn().mockResolvedValue(new Api.InputPeerSelf()),
		getDialogs: vi.fn().mockResolvedValue([]),
		invoke: vi.fn(async (request: { id: Array<{ id: number }> }) => {
			const wanted = request.id.map((entry) => entry.id);
			return { messages: options.messages.filter((m) => wanted.includes(m.id)) };
		}),
		downloadFile,
		_media: { _balances: balances },
	};

	vi.spyOn(TelegramClientService, "isPooled").mockReturnValue(true);
	vi.spyOn(TelegramClientService, "initialize").mockResolvedValue({
		getClient: () => client,
		destroy: vi.fn().mockResolvedValue(undefined),
	} as unknown as TelegramClientService);

	return {
		client,
		downloads,
		downloadFile,
		/** Puts the session's downloads on this DC under a flood wait. */
		setFloodWait(seconds: number) {
			balances.set(`${DC_ID}:download`, { floodWaitUntil: Date.now() + seconds * 1000 });
		},
	};
}

export function installS3(existing: string | null = null) {
	vi.spyOn(S3UploadService, "isConfigured").mockReturnValue(true);
	const exists = vi.spyOn(S3UploadService, "exists").mockResolvedValue(existing);
	const upload = vi
		.spyOn(S3UploadService, "upload")
		.mockImplementation(async (_buffer, name) => `https://s3.test/${name}`);
	return { exists, upload };
}

export async function buildApp(): Promise<FastifyInstance> {
	const app = Fastify();
	await new MessageRoute().register(app);
	return app;
}

/** Lets pending promise chains run, moving the fake clock by 1 ms per round. */
export async function until(condition: () => boolean, rounds = 300): Promise<void> {
	for (let i = 0; i < rounds && !condition(); i++) {
		await vi.advanceTimersByTimeAsync(1);
	}
	if (!condition()) throw new Error("condition not reached");
}
