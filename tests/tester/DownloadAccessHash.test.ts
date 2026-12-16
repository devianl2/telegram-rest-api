import type { FastifyInstance } from "fastify";
import bigInt from "big-integer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Api } from "teleproto";
import { buildApp, documentMessage, installS3, installTelegram, until } from "./DownloadHarness";

// Values that appear nowhere else, so an assertion on one can only be satisfied by its own source.
const SUPPLIED_HASH = "909090909090909";
const CACHED_CHANNEL_ID = "555";
const CACHED_HASH = "717171717171717";
const CHANNEL_ID = "123";

type Fake = ReturnType<typeof installTelegram>;
type Responder = (request: { className?: string }, attempt: number) => unknown;

function telegramError(code: string): Error {
	return Object.assign(new Error(code), { errorMessage: code, code: 400 });
}

/**
 * Wires the fake client like a session whose entity cache is empty until a dialog
 * refresh happens, then knows the channel under CACHED_CHANNEL_ID / CACHED_HASH.
 */
function wire(tg: Fake, messageId: number, respond?: Responder) {
	let dialogsLoaded = false;
	tg.client.getDialogs.mockImplementation(async () => {
		dialogsLoaded = true;
		return [];
	});
	tg.client.getInputEntity.mockImplementation(async (entity: string) => {
		if (!dialogsLoaded) throw new Error(`Could not find the input entity for ${entity}`);
		if (entity === "456") return new Api.InputPeerSelf();
		return new Api.InputChannel({
			channelId: bigInt(CACHED_CHANNEL_ID),
			accessHash: bigInt(CACHED_HASH),
		});
	});
	const getMessages: Array<{ channelId: string; accessHash: string; ids: number[] }> = [];
	tg.client.invoke.mockImplementation(async (request: any) => {
		if (request.className !== "channels.GetMessages") {
			throw new Error(`unexpected request ${request.className}`);
		}
		getMessages.push({
			channelId: String(request.channel.channelId),
			accessHash: String(request.channel.accessHash),
			ids: request.id.map((entry: { id: number }) => entry.id),
		});
		const outcome = respond?.(request, getMessages.length);
		if (outcome instanceof Error) throw outcome;
		return { messages: [documentMessage(messageId)] };
	});
	return { getMessages };
}

describe("DownloadAttachments and StartDownloadAttachments access hash", () => {
	let app: FastifyInstance;
	let logged: string[];

	beforeEach(async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
		vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
		logged = [];
		const capture = (...args: unknown[]) => {
			logged.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
		};
		for (const method of ["log", "info", "warn", "error", "debug"] as const) {
			vi.spyOn(console, method).mockImplementation(capture);
		}
		vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
			capture(String(chunk));
			return true;
		}) as typeof process.stdout.write);
		vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
			capture(String(chunk));
			return true;
		}) as typeof process.stderr.write);
		app = await buildApp();
	});

	afterEach(async () => {
		await app.close();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	async function post(url: string, body: object) {
		let settled = false;
		const pending = app.inject({ method: "POST", url, payload: body }).finally(() => {
			settled = true;
		});
		for (let i = 0; i < 80 && !settled; i++) await vi.advanceTimersByTimeAsync(100);
		return pending;
	}

	const syncBody = (extra: object = {}) => ({
		sessionId: "sess-hash",
		peer: CHANNEL_ID,
		messageIds: [7],
		channel: CHANNEL_ID,
		...extra,
	});

	const startBody = (extra: object = {}) => ({
		sessionId: "sess-hash",
		peer: CHANNEL_ID,
		messageId: 7,
		channel: CHANNEL_ID,
		...extra,
	});

	function setup(respond?: Responder) {
		const tg = installTelegram({ messages: [documentMessage(7)], autoFinish: true });
		installS3();
		const wired = wire(tg, 7, respond);
		return { tg, ...wired };
	}

	describe("usable access hash", () => {
		it.each([
			["bare id", "123"],
			["-100 prefixed id", "-100123"],
		])("sync: fetches from the channel with the supplied hash when the session does not know it (%s)", async (_n, channel) => {
			const { tg, getMessages } = setup();

			const res = await post("/messages/DownloadAttachments", syncBody({ channel, accessHash: SUPPLIED_HASH }));

			expect(res.statusCode).toBe(200);
			expect(res.json().data[0].attachments).toHaveLength(1);
			expect(getMessages).toEqual([{ channelId: CHANNEL_ID, accessHash: SUPPLIED_HASH, ids: [7] }]);
			expect(tg.client.getDialogs).not.toHaveBeenCalled();
		});

		it("background: fetches from the channel with the supplied hash when the session does not know it", async () => {
			const { tg, getMessages } = setup();

			const res = await post("/messages/StartDownloadAttachments", startBody({ accessHash: SUPPLIED_HASH }));

			expect(res.statusCode).toBe(200);
			expect(res.json().data.status).toBe("done");
			expect(getMessages).toEqual([{ channelId: CHANNEL_ID, accessHash: SUPPLIED_HASH, ids: [7] }]);
			expect(tg.client.getDialogs).not.toHaveBeenCalled();
		});

		it("accepts a negative signed 64-bit hash", async () => {
			const hash = "-909090909090909";
			const { getMessages } = setup();

			const res = await post("/messages/DownloadAttachments", syncBody({ accessHash: hash }));

			expect(res.statusCode).toBe(200);
			expect(getMessages).toEqual([{ channelId: CHANNEL_ID, accessHash: hash, ids: [7] }]);
		});
	});

	describe("peer that is not the channel", () => {
		it.each(["456", "-100456", "somechannel"])(
			"sync: a hash with peer %s resolves through the entity cache and dialog refresh",
			async (peer) => {
				const { tg, getMessages } = setup();

				const res = await post("/messages/DownloadAttachments", syncBody({ peer, accessHash: SUPPLIED_HASH }));

				expect(res.statusCode).toBe(200);
				expect(tg.client.getInputEntity).toHaveBeenCalledWith(peer);
				expect(getMessages).toEqual([{ channelId: CACHED_CHANNEL_ID, accessHash: CACHED_HASH, ids: [7] }]);
			},
		);
	});

	describe("hash absent or not a whole number", () => {
		it.each([
			["absent", undefined],
			["empty", ""],
			["letters", "abc"],
			["exponent", "1e5"],
			["decimal", "12.5"],
			["above int64", "9223372036854775808"],
			["below int64", "-9223372036854775809"],
		])("sync: resolves through the entity cache and dialog refresh (%s)", async (_n, accessHash) => {
			const { tg, getMessages } = setup();
			const body = accessHash === undefined ? syncBody() : syncBody({ accessHash });

			const res = await post("/messages/DownloadAttachments", body);

			expect(res.statusCode).toBe(200);
			expect(tg.client.getDialogs).toHaveBeenCalled();
			expect(getMessages).toEqual([{ channelId: CACHED_CHANNEL_ID, accessHash: CACHED_HASH, ids: [7] }]);
		});

		it.each([
			["absent", undefined],
			["letters", "abc"],
			["decimal", "12.5"],
		])("background: resolves through the entity cache and dialog refresh (%s)", async (_n, accessHash) => {
			const { tg, getMessages } = setup();
			const body = accessHash === undefined ? startBody() : startBody({ accessHash });

			const res = await post("/messages/StartDownloadAttachments", body);

			expect(res.statusCode).toBe(200);
			expect(tg.client.getDialogs).toHaveBeenCalled();
			expect(getMessages).toEqual([{ channelId: CACHED_CHANNEL_ID, accessHash: CACHED_HASH, ids: [7] }]);
		});

		it("a hash with a non-numeric channel is ignored", async () => {
			const { getMessages } = setup();

			const res = await post(
				"/messages/DownloadAttachments",
				syncBody({ channel: "somechannel", accessHash: SUPPLIED_HASH }),
			);

			expect(res.statusCode).toBe(200);
			expect(getMessages).toEqual([{ channelId: CACHED_CHANNEL_ID, accessHash: CACHED_HASH, ids: [7] }]);
		});
	});

	describe("Telegram rejects the supplied hash", () => {
		it.each(["CHANNEL_INVALID", "CHANNEL_PRIVATE", "PEER_ID_INVALID"])(
			"sync: %s falls back to the pre-existing resolution exactly once",
			async (code) => {
				const { getMessages } = setup((_req, attempt) => (attempt === 1 ? telegramError(code) : undefined));

				const res = await post("/messages/DownloadAttachments", syncBody({ accessHash: SUPPLIED_HASH }));

				expect(res.statusCode).toBe(200);
				expect(getMessages).toEqual([
					{ channelId: CHANNEL_ID, accessHash: SUPPLIED_HASH, ids: [7] },
					{ channelId: CACHED_CHANNEL_ID, accessHash: CACHED_HASH, ids: [7] },
				]);
			},
		);

		it("background: CHANNEL_INVALID falls back to the pre-existing resolution exactly once", async () => {
			const { getMessages } = setup((_req, attempt) =>
				attempt === 1 ? telegramError("CHANNEL_INVALID") : undefined,
			);

			const res = await post("/messages/StartDownloadAttachments", startBody({ accessHash: SUPPLIED_HASH }));

			expect(res.statusCode).toBe(200);
			expect(res.json().data.status).toBe("done");
			expect(getMessages.map((m) => m.channelId)).toEqual([CHANNEL_ID, CACHED_CHANNEL_ID]);
		});

		it("sync: fails without further attempts when the fallback is rejected too", async () => {
			const { getMessages } = setup(() => telegramError("CHANNEL_INVALID"));

			const res = await post("/messages/DownloadAttachments", syncBody({ accessHash: SUPPLIED_HASH }));

			expect(res.statusCode).toBeGreaterThanOrEqual(400);
			expect(getMessages).toHaveLength(2);
			await vi.advanceTimersByTimeAsync(5_000);
			expect(getMessages).toHaveLength(2);
		});

		it("background: the job fails without further attempts when the fallback is rejected too", async () => {
			const { getMessages } = setup(() => telegramError("CHANNEL_PRIVATE"));

			const res = await post("/messages/StartDownloadAttachments", startBody({ accessHash: SUPPLIED_HASH }));
			const view = res.json().data;
			const final =
				view?.status === "failed"
					? view
					: (await post("/messages/GetDownloadStatus", { jobId: view.jobId })).json().data;

			expect(final.status).toBe("failed");
			expect(getMessages).toHaveLength(2);
			await vi.advanceTimersByTimeAsync(5_000);
			expect(getMessages).toHaveLength(2);
		});
	});

	describe("errors unrelated to the hash", () => {
		it.each(["FLOOD_WAIT_5", "MSG_ID_INVALID"])("sync: %s is returned with no fallback", async (code) => {
			const { tg, getMessages } = setup(() => telegramError(code));

			const res = await post("/messages/DownloadAttachments", syncBody({ accessHash: SUPPLIED_HASH }));

			expect(res.statusCode).toBeGreaterThanOrEqual(400);
			expect(getMessages).toEqual([{ channelId: CHANNEL_ID, accessHash: SUPPLIED_HASH, ids: [7] }]);
			expect(tg.client.getDialogs).not.toHaveBeenCalled();
		});

		it.each(["FLOOD_WAIT_5", "MSG_ID_INVALID"])("background: %s fails the job with no fallback", async (code) => {
			const { tg, getMessages } = setup(() => telegramError(code));

			const res = await post("/messages/StartDownloadAttachments", startBody({ accessHash: SUPPLIED_HASH }));
			const view = res.json().data;
			const final =
				view?.status === "failed"
					? view
					: (await post("/messages/GetDownloadStatus", { jobId: view.jobId })).json().data;

			expect(final.status).toBe("failed");
			expect(getMessages).toHaveLength(1);
			expect(tg.client.getDialogs).not.toHaveBeenCalled();
		});
	});

	describe("background job identity", () => {
		it("one job for no hash, a hash and a different hash", async () => {
			const tg = installTelegram({ messages: [documentMessage(7)] });
			installS3();
			const { getMessages } = wire(tg, 7);

			const first = await post("/messages/StartDownloadAttachments", startBody());
			await until(() => tg.downloads.length === 1);
			const second = await post("/messages/StartDownloadAttachments", startBody({ accessHash: SUPPLIED_HASH }));
			const third = await post("/messages/StartDownloadAttachments", startBody({ accessHash: "808080808080808" }));

			const ids = [first, second, third].map((r) => r.json().data.jobId);
			expect(ids[0]).toEqual(expect.any(String));
			expect(new Set(ids).size).toBe(1);
			expect(tg.downloadFile).toHaveBeenCalledTimes(1);
			expect(getMessages).toHaveLength(1);
		});

		it("one job when the hash comes first and is dropped later", async () => {
			const tg = installTelegram({ messages: [documentMessage(7)] });
			installS3();
			wire(tg, 7);

			const first = await post("/messages/StartDownloadAttachments", startBody({ accessHash: SUPPLIED_HASH }));
			await until(() => tg.downloads.length === 1);
			const second = await post("/messages/StartDownloadAttachments", startBody());

			expect(second.json().data.jobId).toBe(first.json().data.jobId);
			expect(tg.downloadFile).toHaveBeenCalledTimes(1);
		});
	});

	describe("logging", () => {
		it("never writes the hash on success, fallback or failure", async () => {
			const { getMessages } = setup((_req, attempt) =>
				attempt === 3 || attempt === 4 ? telegramError("CHANNEL_INVALID") : undefined,
			);

			await post("/messages/DownloadAttachments", syncBody({ accessHash: SUPPLIED_HASH }));
			await post("/messages/DownloadAttachments", syncBody({ accessHash: SUPPLIED_HASH, messageIds: [7] }));
			await post("/messages/StartDownloadAttachments", startBody({ accessHash: SUPPLIED_HASH }));
			await vi.advanceTimersByTimeAsync(5_000);

			expect(getMessages.some((m) => m.accessHash === SUPPLIED_HASH)).toBe(true);
			expect(logged.length).toBeGreaterThan(0);
			expect(logged.filter((line) => line.includes(SUPPLIED_HASH))).toEqual([]);
		});

		it("never writes the hash when Telegram rejects it and the request fails", async () => {
			setup(() => telegramError("CHANNEL_INVALID"));

			await post("/messages/DownloadAttachments", syncBody({ accessHash: SUPPLIED_HASH }));
			await post("/messages/StartDownloadAttachments", startBody({ accessHash: SUPPLIED_HASH }));
			await vi.advanceTimersByTimeAsync(5_000);

			expect(logged.length).toBeGreaterThan(0);
			expect(logged.filter((line) => line.includes(SUPPLIED_HASH))).toEqual([]);
		});
	});
});
