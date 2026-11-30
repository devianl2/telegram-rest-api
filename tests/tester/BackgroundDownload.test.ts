import http from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TelegramClientService } from "../../src/telegram/TelegramClientService";
import {
	buildApp,
	documentMessage,
	installS3,
	installTelegram,
	plainMessage,
	until,
} from "./DownloadHarness";

const startBody = { sessionId: "sess-bg", peer: "456", messageId: 7 };

type JobView = {
	status: "done" | "running" | "failed";
	jobId: string;
	messageId: number;
	attachments?: Array<{ file_unique_id: string; file_type: string; url: string }>;
	error?: { code: number; message: string; retryAfter?: number };
};

describe("background attachment downloads", () => {
	let app: FastifyInstance;

	beforeEach(async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
		vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		app = await buildApp();
	});

	afterEach(async () => {
		await app.close();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	/** Sends the request and moves the fake clock until it is answered; reports the clock time used. */
	async function post(url: string, body: object) {
		let settled = false;
		const startedAt = Date.now();
		const pending = app.inject({ method: "POST", url, payload: body }).finally(() => {
			settled = true;
		});
		for (let i = 0; i < 80 && !settled; i++) await vi.advanceTimersByTimeAsync(100);
		const res = await pending;
		return { res, elapsedMs: Date.now() - startedAt };
	}

	async function start(body: object = startBody) {
		const { res, elapsedMs } = await post("/messages/StartDownloadAttachments", body);
		return { res, elapsedMs, view: res.json().data as JobView };
	}

	async function status(jobId: string) {
		const { res } = await post("/messages/GetDownloadStatus", { jobId });
		return { res, view: res.json().data as JobView };
	}

	describe("StartDownloadAttachments", () => {
		it.each([
			["sessionId", { peer: "456", messageId: 7 }],
			["peer", { sessionId: "s", messageId: 7 }],
			["messageId", { sessionId: "s", peer: "456" }],
		])("answers 400 without %s", async (_name, body) => {
			installTelegram({ messages: [documentMessage(7)] });
			installS3();
			const { res } = await post("/messages/StartDownloadAttachments", body);
			expect(res.statusCode).toBe(400);
		});

		it("answers 500 when S3 is not configured and starts no download", async () => {
			const tg = installTelegram({ messages: [documentMessage(7)] });
			const s3 = installS3();
			const { S3UploadService } = await import("../../src/services/S3UploadService");
			vi.mocked(S3UploadService.isConfigured).mockReturnValue(false);

			const { res } = await post("/messages/StartDownloadAttachments", startBody);

			expect(res.statusCode).toBe(500);
			expect(tg.downloadFile).not.toHaveBeenCalled();
			expect(s3.upload).not.toHaveBeenCalled();
		});

		it("answers done at once, without downloading, when the file is already on S3", async () => {
			const tg = installTelegram({ messages: [documentMessage(7)] });
			const s3 = installS3("https://s3.test/already-there.pdf");

			const { res, view, elapsedMs } = await start();

			expect(res.statusCode).toBe(200);
			expect(view.status).toBe("done");
			expect(view.messageId).toBe(7);
			expect(view.jobId).toEqual(expect.any(String));
			expect(view.attachments).toEqual([
				{
					file_unique_id: expect.any(String),
					file_type: expect.any(String),
					url: "https://s3.test/already-there.pdf",
				},
			]);
			expect(elapsedMs).toBeLessThan(500);
			expect(tg.downloadFile).not.toHaveBeenCalled();
			expect(s3.upload).not.toHaveBeenCalled();
		});

		it("answers done with no attachments for a message without media", async () => {
			const tg = installTelegram({ messages: [plainMessage(7)] });
			installS3();

			const { res, view } = await start();

			expect(res.statusCode).toBe(200);
			expect(view.status).toBe("done");
			expect(view.attachments ?? []).toEqual([]);
			expect(tg.downloadFile).not.toHaveBeenCalled();
		});

		it("answers done with the uploaded URL when the download finishes quickly", async () => {
			const tg = installTelegram({ messages: [documentMessage(7)], autoFinish: true });
			const s3 = installS3();

			const { view } = await start();

			expect(view.status).toBe("done");
			expect(view.attachments).toHaveLength(1);
			expect(view.attachments?.[0].url).toMatch(/^https:\/\/s3\.test\//);
			expect(tg.downloadFile).toHaveBeenCalledTimes(1);
			expect(s3.upload).toHaveBeenCalledTimes(1);
		});

		it("answers running within about 2 s while the download is stuck, then done once it finishes", async () => {
			const tg = installTelegram({ messages: [documentMessage(7)] });
			const s3 = installS3();

			const { res, view, elapsedMs } = await start();

			expect(res.statusCode).toBe(200);
			expect(view.status).toBe("running");
			expect(view.messageId).toBe(7);
			expect(view.jobId).toEqual(expect.any(String));
			expect(view.attachments).toBeUndefined();
			expect(elapsedMs).toBeLessThanOrEqual(2_500);

			const polled = await status(view.jobId);
			expect(polled.res.statusCode).toBe(200);
			expect(polled.view).toMatchObject({ status: "running", jobId: view.jobId, messageId: 7 });

			tg.downloads[0].finish();
			await vi.advanceTimersByTimeAsync(10);

			const done = await status(view.jobId);
			expect(done.view.status).toBe("done");
			expect(done.view.jobId).toBe(view.jobId);
			expect(done.view.attachments).toEqual([
				{
					file_unique_id: expect.any(String),
					file_type: expect.any(String),
					url: expect.stringMatching(/^https:\/\/s3\.test\//),
				},
			]);
			expect(s3.upload).toHaveBeenCalledTimes(1);
		});

		it("answers failed with a numeric code and a message when the download errors", async () => {
			const tg = installTelegram({ messages: [documentMessage(7)] });
			const s3 = installS3();
			const pending = post("/messages/StartDownloadAttachments", startBody);
			await until(() => tg.downloads.length === 1);
			tg.downloads[0].fail(Object.assign(new Error("disk exploded"), { code: 500 }));
			const { res } = await pending;
			const view = res.json().data as JobView;

			expect(res.statusCode).toBe(200);
			expect(view.status).toBe("failed");
			expect(view.error).toMatchObject({ code: expect.any(Number), message: expect.stringContaining("disk exploded") });
			expect(view.attachments).toBeUndefined();
			expect(s3.upload).not.toHaveBeenCalled();

			const polled = await status(view.jobId);
			expect(polled.view).toMatchObject({ status: "failed", jobId: view.jobId, error: view.error });
		});
	});

	describe("one download per message", () => {
		it("returns the same job and starts no second download while the first runs", async () => {
			const tg = installTelegram({ messages: [documentMessage(7)] });
			installS3();

			const first = await start();
			const second = await start();

			expect(first.view.status).toBe("running");
			expect(second.view.status).toBe("running");
			expect(second.view.jobId).toBe(first.view.jobId);
			expect(tg.downloadFile).toHaveBeenCalledTimes(1);
		});

		it("keeps jobs apart for another message, peer or session", async () => {
			const tg = installTelegram({ messages: [documentMessage(7), documentMessage(8)] });
			installS3();

			const base = await start();
			const otherMessage = await start({ ...startBody, messageId: 8 });
			const otherPeer = await start({ ...startBody, peer: "789" });
			const otherSession = await start({ ...startBody, sessionId: "sess-other" });

			const ids = [base, otherMessage, otherPeer, otherSession].map((r) => r.view.jobId);
			expect(new Set(ids).size).toBe(4);
			expect(tg.downloadFile).toHaveBeenCalledTimes(4);
		});

		it("creates a new job and a new download after a failed one", async () => {
			const tg = installTelegram({ messages: [documentMessage(7)] });
			installS3();

			const pending = post("/messages/StartDownloadAttachments", startBody);
			await until(() => tg.downloads.length === 1);
			tg.downloads[0].fail(Object.assign(new Error("first attempt broke"), { code: 500 }));
			const failed = (await pending).res.json().data as JobView;
			expect(failed.status).toBe("failed");

			const retry = await start();

			expect(retry.view.jobId).not.toBe(failed.jobId);
			expect(retry.view.status).toBe("running");
			expect(tg.downloadFile).toHaveBeenCalledTimes(2);
		});
	});

	describe("GetDownloadStatus", () => {
		it("answers 404 for an unknown job id", async () => {
			installTelegram({ messages: [documentMessage(7)], autoFinish: true });
			installS3();
			const { view } = await start();
			expect((await post("/messages/GetDownloadStatus", { jobId: view.jobId })).res.statusCode).toBe(200);

			const { res } = await post("/messages/GetDownloadStatus", { jobId: "no-such-job" });
			expect(res.statusCode).toBe(404);
		});

		it("answers 400 without a job id", async () => {
			installTelegram({ messages: [] });
			installS3();
			const { res } = await post("/messages/GetDownloadStatus", {});
			expect(res.statusCode).toBe(400);
		});

		it("keeps a finished job readable for 10 minutes, then answers 404", async () => {
			installTelegram({ messages: [documentMessage(7)], autoFinish: true });
			installS3();
			const { view } = await start();
			expect(view.status).toBe("done");

			await vi.advanceTimersByTimeAsync(9 * 60_000);
			const early = await status(view.jobId);
			expect(early.res.statusCode).toBe(200);
			expect(early.view.status).toBe("done");

			await vi.advanceTimersByTimeAsync(2 * 60_000);
			const late = await post("/messages/GetDownloadStatus", { jobId: view.jobId });
			expect(late.res.statusCode).toBe(404);
		});

		it("keeps a failed job readable for 10 minutes, then answers 404", async () => {
			const tg = installTelegram({ messages: [documentMessage(7)] });
			installS3();
			const pending = post("/messages/StartDownloadAttachments", startBody);
			await until(() => tg.downloads.length === 1);
			tg.downloads[0].fail(Object.assign(new Error("broke"), { code: 500 }));
			const view = (await pending).res.json().data as JobView;

			await vi.advanceTimersByTimeAsync(9 * 60_000);
			expect((await status(view.jobId)).view.status).toBe("failed");

			await vi.advanceTimersByTimeAsync(2 * 60_000);
			expect((await post("/messages/GetDownloadStatus", { jobId: view.jobId })).res.statusCode).toBe(404);
		});
	});

	describe("limits", () => {
		it("fails with 504 after 30 s without bytes, aborts the download and never uploads", async () => {
			const tg = installTelegram({ messages: [documentMessage(7)] });
			const s3 = installS3();
			const { view } = await start();
			expect(view.status).toBe("running");

			await vi.advanceTimersByTimeAsync(20_000);
			expect((await status(view.jobId)).view.status).toBe("running");
			expect(tg.downloads[0].signal?.aborted).toBe(false);

			await vi.advanceTimersByTimeAsync(15_000);
			const after = await status(view.jobId);

			expect(after.view.status).toBe("failed");
			expect(after.view.error?.code).toBe(504);
			expect(tg.downloads[0].signal?.aborted).toBe(true);

			await vi.advanceTimersByTimeAsync(60_000);
			expect((await status(view.jobId)).view.status).toBe("failed");
			expect(s3.upload).not.toHaveBeenCalled();
		});

		it("survives a slow download that keeps receiving bytes, then fails with 504 at 540 s", async () => {
			const tg = installTelegram({ messages: [documentMessage(7)] });
			const s3 = installS3();
			const t0 = Date.now();
			const { view } = await start();
			expect(view.status).toBe("running");

			let bytes = 0;
			const tickUntil = async (ms: number) => {
				while (Date.now() - t0 < ms) {
					await vi.advanceTimersByTimeAsync(10_000);
					tg.downloads[0].progress((bytes += 1024));
				}
			};

			await tickUntil(520_000);
			expect((await status(view.jobId)).view.status).toBe("running");
			expect(tg.downloads[0].signal?.aborted).toBe(false);

			await tickUntil(560_000);
			const after = await status(view.jobId);

			expect(after.view.status).toBe("failed");
			expect(after.view.error?.code).toBe(504);
			expect(tg.downloads[0].signal?.aborted).toBe(true);
			expect(s3.upload).not.toHaveBeenCalled();
		});

		it("fails with 429, retryAfter and FLOOD_WAIT_<n> when a flood wait is already active", async () => {
			const tg = installTelegram({ messages: [documentMessage(7)] });
			const s3 = installS3();
			tg.setFloodWait(45);

			const { res, view } = await start();
			const final = view.status === "failed" ? view : (await status(view.jobId)).view;

			expect(res.statusCode).toBe(200);
			expect(final.status).toBe("failed");
			expect(final.error?.code).toBe(429);
			expect(final.error?.message).toMatch(/FLOOD_WAIT_\d+/);
			expect(final.error?.retryAfter).toBeGreaterThan(0);
			expect(final.error?.retryAfter).toBeLessThanOrEqual(45);
			expect(s3.upload).not.toHaveBeenCalled();
		});

		it("reports the flood wait instead of a plain timeout when one begins while the download is stuck", async () => {
			const tg = installTelegram({ messages: [documentMessage(7)] });
			const s3 = installS3();
			const { view } = await start();
			expect(view.status).toBe("running");

			tg.setFloodWait(300);
			await vi.advanceTimersByTimeAsync(40_000);
			const after = await status(view.jobId);

			expect(after.view.status).toBe("failed");
			expect(after.view.error?.code).toBe(429);
			expect(after.view.error?.message).toMatch(/FLOOD_WAIT_\d+/);
			expect(after.view.error?.retryAfter).toBeGreaterThan(0);
			expect(s3.upload).not.toHaveBeenCalled();
		});

		it("fails with the code and message the synchronous route answers for a lost session", async () => {
			installTelegram({ messages: [documentMessage(7)] });
			installS3();
			vi.spyOn(TelegramClientService, "isPooled").mockReturnValue(false);
			vi.spyOn(TelegramClientService, "findSessionRecord").mockResolvedValue(null as never);

			const sync = await post("/messages/DownloadAttachments", {
				sessionId: startBody.sessionId,
				peer: startBody.peer,
				messageIds: [startBody.messageId],
			});
			const { view } = await start();
			const final = view.status === "failed" ? view : (await status(view.jobId)).view;

			expect(sync.res.statusCode).toBe(401);
			expect(final.status).toBe("failed");
			expect(final.error?.code).toBe(sync.res.statusCode);
			expect(final.error?.message).toBe(sync.res.json().message);
		});
	});

	describe("caller disconnect", () => {
		it("does not stop a background download when the start caller goes away", async () => {
			vi.useRealTimers();
			const tg = installTelegram({ messages: [documentMessage(7)] });
			const s3 = installS3();
			await app.listen({ port: 0, host: "127.0.0.1" });
			const { port } = app.server.address() as AddressInfo;

			const req = http.request({
				port,
				host: "127.0.0.1",
				method: "POST",
				path: "/messages/StartDownloadAttachments",
				headers: { "content-type": "application/json" },
			});
			req.on("error", () => {});
			req.end(JSON.stringify(startBody));

			await vi.waitFor(() => expect(tg.downloads.length).toBe(1));
			req.destroy();
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(tg.downloads[0].signal?.aborted).toBe(false);

			tg.downloads[0].finish();
			await vi.waitFor(() => expect(s3.upload).toHaveBeenCalledTimes(1));
		});
	});
});
