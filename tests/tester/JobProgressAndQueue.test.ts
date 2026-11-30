import http from "node:http";
import type { AddressInfo } from "node:net";
import Fastify, { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageRoute } from "../../src/routes/message/MessageRoute";
import { TelegramClientService } from "../../src/telegram/TelegramClientService";
import {
	buildApp,
	documentMessage,
	installS3,
	installTelegram,
	until,
} from "./DownloadHarness";

type JobView = {
	status: "done" | "running" | "failed";
	jobId: string;
	messageId: number;
	error?: { code: number; message: string; retryAfter?: number };
};

const never = () => new Promise<never>(() => {});

describe("background job progress rule and per-session queue", () => {
	let app: FastifyInstance;
	const messages = [1, 2, 3, 4, 5, 6].map((id) => documentMessage(id));

	beforeEach(async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
		vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		app = await buildApp();
	});

	afterEach(async () => {
		delete process.env.DOWNLOAD_JOB_SESSION_CONCURRENCY;
		await app.close();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	async function startAll(bodies: object[]): Promise<JobView[]> {
		const pending = bodies.map((payload) =>
			app.inject({ method: "POST", url: "/messages/StartDownloadAttachments", payload }),
		);
		let settled = 0;
		pending.forEach((p) => p.then(() => settled++));
		for (let i = 0; i < 80 && settled < pending.length; i++) await vi.advanceTimersByTimeAsync(100);
		return (await Promise.all(pending)).map((res) => res.json().data as JobView);
	}

	async function status(jobId: string): Promise<JobView> {
		const pending = app.inject({ method: "POST", url: "/messages/GetDownloadStatus", payload: { jobId } });
		let settled = false;
		pending.then(() => (settled = true));
		for (let i = 0; i < 50 && !settled; i++) await vi.advanceTimersByTimeAsync(1);
		return (await pending).json().data as JobView;
	}

	const body = (messageId: number, extra: object = {}) => ({
		sessionId: "sess-q",
		peer: "456",
		messageId,
		...extra,
	});

	describe("no progress at any step", () => {
		it("fails a job with 504 at about 30 s when GetMessages never resolves", async () => {
			const tg = installTelegram({ messages });
			const s3 = installS3();
			tg.client.invoke.mockImplementation(never);

			const [view] = await startAll([body(1)]);
			expect(view.status).toBe("running");

			await vi.advanceTimersByTimeAsync(20_000);
			expect((await status(view.jobId)).status).toBe("running");
			await vi.advanceTimersByTimeAsync(15_000);
			const after = await status(view.jobId);

			expect(after.status).toBe("failed");
			expect(after.error?.code).toBe(504);
			expect(tg.downloadFile).not.toHaveBeenCalled();
			expect(s3.upload).not.toHaveBeenCalled();
		});

		it("fails a job with 504 at about 30 s when the S3 exists check never resolves", async () => {
			const tg = installTelegram({ messages });
			const s3 = installS3();
			s3.exists.mockImplementation(never);

			const [view] = await startAll([body(1)]);
			expect(view.status).toBe("running");
			await vi.advanceTimersByTimeAsync(20_000);
			expect((await status(view.jobId)).status).toBe("running");
			await vi.advanceTimersByTimeAsync(15_000);
			const after = await status(view.jobId);

			expect(after.status).toBe("failed");
			expect(after.error?.code).toBe(504);
			expect(tg.downloadFile).not.toHaveBeenCalled();
			expect(s3.upload).not.toHaveBeenCalled();
		});

		it("fails a job with 504 at about 30 s when the session never connects", async () => {
			const tg = installTelegram({ messages });
			installS3();
			vi.mocked(TelegramClientService.initialize).mockImplementation(never);

			const [view] = await startAll([body(1)]);
			expect(view.status).toBe("running");
			await vi.advanceTimersByTimeAsync(20_000);
			expect((await status(view.jobId)).status).toBe("running");
			await vi.advanceTimersByTimeAsync(15_000);
			const after = await status(view.jobId);

			expect(after.status).toBe("failed");
			expect(after.error?.code).toBe(504);
			expect(tg.downloadFile).not.toHaveBeenCalled();
		});
	});

	describe("per-session concurrency", () => {
		/** Feeds bytes to every started download once per 10 s for the given time. */
		async function feed(tg: ReturnType<typeof installTelegram>, ms: number, count = 4) {
			const end = Date.now() + ms;
			let bytes = 0;
			while (Date.now() < end) {
				await vi.advanceTimersByTimeAsync(10_000);
				bytes += 1024;
				tg.downloads.slice(0, count).forEach((d) => d.progress(bytes));
			}
		}

		it("lets 4 downloads of a session run and makes the 5th wait without a no-progress failure, then finish", async () => {
			const tg = installTelegram({ messages });
			const s3 = installS3();

			const views = await startAll([1, 2, 3, 4, 5].map((id) => body(id)));
			expect(views.map((v) => v.status)).toEqual(Array(5).fill("running"));
			expect(tg.downloadFile).toHaveBeenCalledTimes(4);
			const waiting = views[4];

			await feed(tg, 80_000);
			expect((await status(waiting.jobId)).status).toBe("running");
			expect(tg.downloadFile).toHaveBeenCalledTimes(4);

			tg.downloads[0].finish();
			await until(() => tg.downloads.length === 5);
			tg.downloads[4].finish();
			await vi.advanceTimersByTimeAsync(10);

			const done = await status(waiting.jobId);
			expect(done.status).toBe("done");
			expect(s3.upload).toHaveBeenCalledTimes(2);
		});

		it("honours the environment limit", async () => {
			process.env.DOWNLOAD_JOB_SESSION_CONCURRENCY = "2";
			await app.close();
			app = await buildApp();
			const tg = installTelegram({ messages });
			installS3();

			await startAll([1, 2, 3].map((id) => body(id)));

			expect(tg.downloadFile).toHaveBeenCalledTimes(2);
		});

		it("counts waiting time against the 540 s cap", async () => {
			const tg = installTelegram({ messages });
			const s3 = installS3();
			const t0 = Date.now();

			const views = await startAll([1, 2, 3, 4, 5].map((id) => body(id)));
			const waiting = views[4];
			while (Date.now() - t0 < 520_000) await feed(tg, 10_000, tg.downloads.length);
			expect((await status(waiting.jobId)).status).toBe("running");

			while (Date.now() - t0 < 570_000) await feed(tg, 10_000, tg.downloads.length);
			const after = await status(waiting.jobId);

			expect(after.status).toBe("failed");
			expect(after.error?.code).toBe(504);
			expect(s3.upload).not.toHaveBeenCalled();
		});

		it("does not make jobs of different sessions wait on each other", async () => {
			const tg = installTelegram({ messages });
			installS3();

			await startAll([1, 2, 3, 4].map((id) => body(id)));
			expect(tg.downloadFile).toHaveBeenCalledTimes(4);
			await startAll([body(5, { sessionId: "sess-other" })]);

			expect(tg.downloadFile).toHaveBeenCalledTimes(5);
		});

		it("does not queue the synchronous route behind background jobs", async () => {
			const tg = installTelegram({ messages });
			installS3();
			await startAll([1, 2, 3, 4].map((id) => body(id)));
			expect(tg.downloadFile).toHaveBeenCalledTimes(4);

			const sync = app.inject({
				method: "POST",
				url: "/messages/DownloadAttachments",
				payload: { sessionId: "sess-q", peer: "456", messageIds: [5] },
			});
			await until(() => tg.downloads.length === 5);
			tg.downloads[4].finish();
			const res = await sync;

			expect(res.statusCode).toBe(200);
			expect(res.json().data).toHaveLength(1);
		});
	});

	describe("dedupe key includes the channel", () => {
		it("treats a different channel as a different job and the same channel as the same job", async () => {
			const tg = installTelegram({ messages });
			installS3();

			const [none, c1, c2] = await startAll([body(1), body(1, { channel: "c1" }), body(1, { channel: "c2" })]);
			const [c1again] = await startAll([body(1, { channel: "c1" })]);

			expect(new Set([none.jobId, c1.jobId, c2.jobId]).size).toBe(3);
			expect(c1again.jobId).toBe(c1.jobId);
			expect(tg.downloadFile).toHaveBeenCalledTimes(3);
		});
	});

	describe("synchronous route and an absent caller", () => {
		it("does no session or Telegram work when the caller is already gone at handler time", async () => {
			vi.useRealTimers();
			await app.close();
			app = Fastify();
			app.addHook("onRequest", async () => {
				await new Promise((resolve) => setTimeout(resolve, 200));
			});
			await new MessageRoute().register(app);
			await app.listen({ port: 0, host: "127.0.0.1" });
			const tg = installTelegram({ messages });
			const s3 = installS3();
			const { port } = app.server.address() as AddressInfo;

			const req = http.request({
				port,
				host: "127.0.0.1",
				method: "POST",
				path: "/messages/DownloadAttachments",
				headers: { "content-type": "application/json" },
			});
			req.on("error", () => {});
			req.end(JSON.stringify({ sessionId: "sess-q", peer: "456", messageIds: [1] }));
			await new Promise((resolve) => setTimeout(resolve, 50));
			req.destroy();
			await new Promise((resolve) => setTimeout(resolve, 500));

			expect(TelegramClientService.isPooled).not.toHaveBeenCalled();
			expect(TelegramClientService.initialize).not.toHaveBeenCalled();
			expect(tg.client.invoke).not.toHaveBeenCalled();
			expect(tg.downloadFile).not.toHaveBeenCalled();
			expect(s3.upload).not.toHaveBeenCalled();
		});
	});
});
