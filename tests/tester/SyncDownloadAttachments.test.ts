import http from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	buildApp,
	documentMessage,
	installS3,
	installTelegram,
	until,
} from "./DownloadHarness";

const payload = { sessionId: "sess-sync", peer: "456", messageIds: [7] };

describe("POST /messages/DownloadAttachments contract", () => {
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
		delete process.env.DOWNLOAD_ATTACHMENTS_BUDGET_MS;
		await app.close();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	function call(body: object = payload) {
		let settled = false;
		const response = app
			.inject({ method: "POST", url: "/messages/DownloadAttachments", payload: body })
			.finally(() => {
				settled = true;
			});
		return { response, isSettled: () => settled };
	}

	it("keeps the success shape for several messages", async () => {
		const tg = installTelegram({ messages: [documentMessage(7), documentMessage(8)], autoFinish: true });
		const s3 = installS3();

		const { response } = call({ ...payload, messageIds: [7, 8] });
		await vi.advanceTimersByTimeAsync(10);
		const res = await response;

		expect(res.statusCode).toBe(200);
		const data = res.json().data as Array<{ messageId: number; attachments: unknown[] }>;
		expect(data.map((d) => d.messageId).sort()).toEqual([7, 8]);
		for (const entry of data) {
			expect(entry.attachments).toEqual([
				{
					file_unique_id: expect.any(String),
					file_type: expect.any(String),
					url: expect.stringMatching(/^https:\/\/s3\.test\//),
				},
			]);
		}
		expect(tg.downloadFile).toHaveBeenCalledTimes(2);
		expect(s3.upload).toHaveBeenCalledTimes(2);
	});

	it("answers 504 when the default 50 s budget runs out, aborts the download and uploads nothing", async () => {
		const tg = installTelegram({ messages: [documentMessage(7)] });
		const s3 = installS3();

		const { response, isSettled } = call();
		await until(() => tg.downloads.length === 1);
		await vi.advanceTimersByTimeAsync(45_000);
		expect(isSettled()).toBe(false);
		expect(tg.downloads[0].signal?.aborted).toBe(false);

		await vi.advanceTimersByTimeAsync(6_000);
		const res = await response;

		expect(res.statusCode).toBe(504);
		expect(tg.downloads[0].signal?.aborted).toBe(true);
		expect(s3.upload).not.toHaveBeenCalled();
	});

	it("honours an environment override of the budget", async () => {
		process.env.DOWNLOAD_ATTACHMENTS_BUDGET_MS = "5000";
		const tg = installTelegram({ messages: [documentMessage(7)] });
		const s3 = installS3();

		const { response } = call();
		await until(() => tg.downloads.length === 1);
		await vi.advanceTimersByTimeAsync(6_000);
		const res = await response;

		expect(res.statusCode).toBe(504);
		expect(tg.downloads[0].signal?.aborted).toBe(true);
		expect(s3.upload).not.toHaveBeenCalled();
	});

	it("answers 429 with FLOOD_WAIT_<seconds> when the session is already in a flood wait", async () => {
		const tg = installTelegram({ messages: [documentMessage(7)] });
		const s3 = installS3();
		tg.setFloodWait(30);

		const { response, isSettled } = call();
		await until(() => isSettled() || tg.downloads.length > 0);
		await vi.advanceTimersByTimeAsync(60_000);
		const res = await response;

		expect(res.statusCode).toBe(429);
		expect(res.json().message).toMatch(/FLOOD_WAIT_\d+/);
		expect(s3.upload).not.toHaveBeenCalled();
		for (const d of tg.downloads) expect(d.signal?.aborted).toBe(true);
	});

	it("answers 429 rather than 504 when a flood wait begins while the download is stuck", async () => {
		const tg = installTelegram({ messages: [documentMessage(7)] });
		const s3 = installS3();

		const { response } = call();
		await until(() => tg.downloads.length === 1);
		await vi.advanceTimersByTimeAsync(10_000);
		tg.setFloodWait(120);
		await vi.advanceTimersByTimeAsync(45_000);
		const res = await response;

		expect(res.statusCode).toBe(429);
		expect(res.json().message).toMatch(/FLOOD_WAIT_\d+/);
		expect(tg.downloads[0].signal?.aborted).toBe(true);
		expect(s3.upload).not.toHaveBeenCalled();
	});
});

describe("POST /messages/DownloadAttachments caller disconnect", () => {
	let app: FastifyInstance;

	beforeEach(async () => {
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		app = await buildApp();
		await app.listen({ port: 0, host: "127.0.0.1" });
	});

	afterEach(async () => {
		await app.close();
		vi.restoreAllMocks();
	});

	it("aborts the download and uploads nothing when the caller goes away", async () => {
		const tg = installTelegram({ messages: [documentMessage(7)] });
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
		req.end(JSON.stringify(payload));

		await vi.waitFor(() => expect(tg.downloads.length).toBe(1));
		expect(tg.downloads[0].signal?.aborted).toBe(false);
		req.destroy();

		await vi.waitFor(() => expect(tg.downloads[0].signal?.aborted).toBe(true));
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(s3.upload).not.toHaveBeenCalled();
	});
});
