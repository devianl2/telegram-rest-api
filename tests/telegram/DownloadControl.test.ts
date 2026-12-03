import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TelegramClient } from "teleproto";
import {
	DownloadControl,
	DownloadTimeoutError,
	FloodWaitDownloadError,
	downloadSettings,
	floodWaitBehindTimeout,
	floodWaitToReport,
	schedulerFloodWaitSeconds,
	sessionRedactor,
} from "../../src/telegram/DownloadControl";

const NOW = 1_000_000;

function clientWith(media: unknown): TelegramClient {
	return { _media: media } as unknown as TelegramClient;
}

describe("schedulerFloodWaitSeconds", () => {
	it("rounds the remaining wait for the file's DC up to whole seconds", () => {
		const balances = new Map([["2:download", { floodWaitUntil: NOW + 1_500 }]]);
		expect(schedulerFloodWaitSeconds(clientWith({ _balances: balances }), 2, NOW)).toBe(2);
	});

	it("reports at least one second while a wait is active", () => {
		const balances = new Map([["2:download", { floodWaitUntil: NOW + 10 }]]);
		expect(schedulerFloodWaitSeconds(clientWith({ _balances: balances }), 2, NOW)).toBe(1);
	});

	it("ignores an expired wait, another DC and the upload side", () => {
		const balances = new Map([
			["2:download", { floodWaitUntil: NOW - 1 }],
			["4:download", { floodWaitUntil: NOW + 5_000 }],
			["2:upload", { floodWaitUntil: NOW + 5_000 }],
		]);
		expect(schedulerFloodWaitSeconds(clientWith({ _balances: balances }), 2, NOW)).toBe(0);
	});

	it("without a DC, reports the longest download wait on any DC", () => {
		const balances = new Map([
			["2:download", { floodWaitUntil: NOW + 1_000 }],
			["4:download", { floodWaitUntil: NOW + 5_000 }],
			["4:upload", { floodWaitUntil: NOW + 9_000 }],
		]);
		expect(schedulerFloodWaitSeconds(clientWith({ _balances: balances }), undefined, NOW)).toBe(5);
	});

	it("reads 0 instead of throwing when the library internals change", () => {
		const throwing = {
			get _balances() {
				throw new Error("renamed");
			},
		};
		expect(schedulerFloodWaitSeconds(clientWith(undefined), 2, NOW)).toBe(0);
		expect(schedulerFloodWaitSeconds(clientWith({ _balances: {} }), 2, NOW)).toBe(0);
		expect(schedulerFloodWaitSeconds(clientWith(throwing), 2, NOW)).toBe(0);
		expect(
			schedulerFloodWaitSeconds(
				clientWith({ _balances: new Map([["2:download", { floodWaitUntil: "soon" }]]) }),
				2,
				NOW,
			),
		).toBe(0);
	});
});

describe("DownloadControl stall clock", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	const control = () =>
		new DownloadControl({ deadlineMs: 600_000, deadlineMessage: "cap", stallMs: 30_000 });

	it("runs from creation, so a step that never finishes is stopped", () => {
		const subject = control();

		vi.advanceTimersByTime(29_999);
		expect(subject.signal.aborted).toBe(false);
		vi.advanceTimersByTime(1);

		expect(subject.reason).toBeInstanceOf(DownloadTimeoutError);
		expect(subject.reason?.message).toBe("Download made no progress for 30000 ms");
	});

	it("is restarted by every progress call", () => {
		const subject = control();

		for (let i = 0; i < 10; i++) {
			vi.advanceTimersByTime(20_000);
			subject.progress();
		}
		expect(subject.signal.aborted).toBe(false);

		vi.advanceTimersByTime(30_000);
		expect(subject.signal.aborted).toBe(true);
	});

	it("is stopped while queued work runs and restarts when it ends", async () => {
		const subject = control();
		let leaveQueue!: () => void;
		const queued = subject.withoutStall(
			() => new Promise<void>((resolve) => {
				leaveQueue = resolve;
			}),
		);

		vi.advanceTimersByTime(120_000);
		expect(subject.signal.aborted).toBe(false);

		leaveQueue();
		await queued;
		vi.advanceTimersByTime(29_999);
		expect(subject.signal.aborted).toBe(false);
		vi.advanceTimersByTime(1);
		expect(subject.signal.aborted).toBe(true);
	});
});

describe("flood wait threshold", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("reports a wait only above DOWNLOAD_FLOOD_WAIT_THRESHOLD_SECONDS, 10 s by default", () => {
		expect(floodWaitToReport(10)).toBe(0);
		expect(floodWaitToReport(11)).toBe(11);
		vi.stubEnv("DOWNLOAD_FLOOD_WAIT_THRESHOLD_SECONDS", "3");
		expect(floodWaitToReport(3)).toBe(0);
		expect(floodWaitToReport(4)).toBe(4);
	});

	it("is capped at half the stall limit", () => {
		vi.stubEnv("DOWNLOAD_FLOOD_WAIT_THRESHOLD_SECONDS", "60");
		vi.stubEnv("DOWNLOAD_JOB_STALL_MS", "20000");

		expect(downloadSettings().floodWaitThresholdSeconds).toBe(10);
	});

	it("is 0 when the stall limit is under 2 s, so any wait refuses a new download", () => {
		vi.stubEnv("DOWNLOAD_JOB_STALL_MS", "1500");

		expect(downloadSettings().floodWaitThresholdSeconds).toBe(0);
		expect(floodWaitToReport(1)).toBe(1);
	});

	it.each([
		["a short wait on the download's own DC", "the flood", "2:download", 5_000, FloodWaitDownloadError, 5],
		["a short wait on another DC", "the timeout", "4:download", 5_000, DownloadTimeoutError, undefined],
		["a long wait on another DC", "the flood", "4:download", 42_000, FloodWaitDownloadError, 42],
	])("on a timeout beside %s, reports %s", (_wait, _outcome, key, waitMs, expected, retryAfter) => {
		const client = clientWith({ _balances: new Map([[key, { floodWaitUntil: Date.now() + waitMs }]]) });
		const subject = new DownloadControl({ deadlineMs: 600_000, deadlineMessage: "cap" });
		subject.track(() => floodWaitBehindTimeout(client, 2));

		subject.abort(new DownloadTimeoutError("Download made no progress for 30000 ms"));

		expect(subject.reason).toBeInstanceOf(expected);
		expect((subject.reason as Partial<FloodWaitDownloadError>).retryAfter).toBe(retryAfter);
	});
});

describe("sessionRedactor", () => {
	const session = "1BVtsOKs+9fQ/z7Lk2==";
	const redact = sessionRedactor(session);

	it("removes the raw, URL-encoded and path-encoded session, whatever the hex case", () => {
		const text = [
			session,
			encodeURIComponent(session),
			encodeURIComponent(session).replace(/%2F/g, "/"),
			encodeURIComponent(session).toLowerCase(),
		].join(" | ");

		const redacted = redact(text);

		expect(redacted).not.toMatch(/1BVtsOKs/i);
		expect(redacted.match(/<session [0-9a-f]{8}>/g)).toHaveLength(4);
	});

	it("leaves text without the session untouched", () => {
		expect(redact("FILE_REFERENCE_EXPIRED")).toBe("FILE_REFERENCE_EXPIRED");
	});
});
