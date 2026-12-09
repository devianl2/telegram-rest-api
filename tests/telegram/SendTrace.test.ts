import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SendTrace, SendTimeoutError, sendDeadlineMs } from "../../src/telegram/SendTrace";

function never<T>(): Promise<T> {
	return new Promise<T>(() => {});
}

describe("SendTrace", () => {
	let log: ReturnType<typeof vi.spyOn>;
	let warn: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		vi.useFakeTimers();
		log = vi.spyOn(console, "log").mockImplementation(() => {});
		warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("returns the result of work that finishes inside the budget", async () => {
		const trace = new SendTrace("user=1 peer=2", 1000, true);

		const result = await trace.run(() => trace.step("SendMedia", async () => "sent"));

		expect(result).toBe("sent");
		expect(warn).not.toHaveBeenCalled();
	});

	it("rejects with a 504 naming the step still running at the deadline", async () => {
		const trace = new SendTrace("user=1 peer=2", 1000, true);

		const outcome = trace.run(() => trace.step("upload", () => never())).catch((e: unknown) => e);
		await vi.advanceTimersByTimeAsync(1000);
		const error = await outcome;

		expect(error).toBeInstanceOf(SendTimeoutError);
		expect((error as SendTimeoutError).code).toBe(504);
		expect((error as Error).message).toContain("still in upload");
		expect((error as Error).message).toContain("may have been sent");
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("[Send] user=1 peer=2 Send did not finish within 1s"));
	});

	it("starts no further step once the deadline has passed", async () => {
		const trace = new SendTrace("user=1 peer=2", 1000, true);
		let finishUpload: (value: string) => void = () => {};
		const sendMedia = vi.fn().mockResolvedValue("sent");

		const outcome = trace
			.run(async () => {
				await trace.step("upload", () => new Promise<string>((resolve) => { finishUpload = resolve; }));
				return trace.step("SendMedia", sendMedia);
			})
			.catch((e: unknown) => e);
		await vi.advanceTimersByTimeAsync(1000);
		await outcome;
		finishUpload("file");
		await vi.advanceTimersByTimeAsync(0);

		expect(sendMedia).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("step=SendMedia skipped after the deadline"));
		expect(log).toHaveBeenCalledWith(expect.stringMatching(/step=upload done \d+ms \(\d+ms after start, past the deadline\)/));
	});

	it("aborts its signal at the deadline", async () => {
		const trace = new SendTrace("user=1 peer=2", 1000, false);

		const outcome = trace.run(() => never()).catch(() => {});
		expect(trace.signal.aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(1000);
		await outcome;

		expect(trace.signal.aborted).toBe(true);
		expect(trace.signal.reason).toBeInstanceOf(SendTimeoutError);
	});

	it("aborts the other downloads when one album part fails, and passes the part's error on", async () => {
		const trace = new SendTrace("user=1 peer=2", 1000, false);
		const notFound = new Error("HTTP 404");
		const stalled = new Promise<never>((_, reject) => {
			trace.signal.addEventListener("abort", () => reject(trace.signal.reason));
		});

		const outcome = trace.run(() => Promise.all([Promise.reject(notFound), stalled])).catch((e: unknown) => e);

		expect(await outcome).toBe(notFound);
		expect(trace.signal.aborted).toBe(true);
		await expect(stalled).rejects.not.toBeInstanceOf(SendTimeoutError);
	});

	it("starts no further step of a sibling album part once another part has failed", async () => {
		const trace = new SendTrace("user=1 peer=2", 1000, true);
		const notFound = new Error("HTTP 404");
		const upload = vi.fn().mockResolvedValue("file");
		let finishFetch: (value: string) => void = () => {};
		let sibling: Promise<unknown> = Promise.resolve();

		const outcome = trace
			.run(() => {
				sibling = (async () => {
					await trace.step("fetch 2/2", () => new Promise<string>((resolve) => { finishFetch = resolve; }));
					return trace.step("upload 2/2", upload);
				})();
				return Promise.all([trace.step("fetch 1/2", () => Promise.reject(notFound)), sibling]);
			})
			.catch((e: unknown) => e);
		expect(await outcome).toBe(notFound);
		finishFetch("bytes");
		const siblingError = await sibling.catch((e: unknown) => e);

		expect(upload).not.toHaveBeenCalled();
		expect(siblingError).not.toBeInstanceOf(SendTimeoutError);
		expect(log).toHaveBeenCalledWith(expect.stringContaining("step=upload 2/2 skipped after another step failed"));
		expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("did not finish"));
	});

	it("runs an evenAfterDeadline step after another part has failed", async () => {
		const trace = new SendTrace("user=1 peer=2", 1000, false);
		const capture = vi.fn().mockResolvedValue(undefined);
		let finishSend: () => void = () => {};
		let sibling: Promise<unknown> = Promise.resolve();

		const outcome = trace
			.run(() => {
				sibling = (async () => {
					await trace.step("SendMedia 2/2", () => new Promise<void>((resolve) => { finishSend = resolve; }));
					await trace.step("capture", capture, { evenAfterDeadline: true });
				})();
				return Promise.all([Promise.reject(new Error("HTTP 404")), sibling]);
			})
			.catch(() => {});
		await outcome;
		finishSend();
		await sibling;

		expect(capture).toHaveBeenCalledTimes(1);
	});

	it("leaves its signal alone after work that succeeds", async () => {
		const trace = new SendTrace("user=1 peer=2", 1000, false);

		await trace.run(async () => "sent");
		await vi.advanceTimersByTimeAsync(5000);

		expect(trace.signal.aborted).toBe(false);
		expect(warn).not.toHaveBeenCalled();
	});

	it("logs a start and a done line per step only when verbose", async () => {
		const verbose = new SendTrace("user=1 peer=2", 1000, true);
		await verbose.run(() => verbose.step("fetch", async () => Buffer.alloc(3), { detail: (b) => `bytes=${b.length}` }));

		expect(log.mock.calls.map(([line]: unknown[]) => line)).toEqual([
			"[Send] user=1 peer=2 step=fetch start",
			expect.stringMatching(/^\[Send\] user=1 peer=2 step=fetch done \d+ms bytes=3$/),
		]);

		log.mockClear();
		const quiet = new SendTrace("user=1 peer=2", 1000, false);
		await quiet.run(() => quiet.step("SendMessage", async () => "sent"));

		expect(log).not.toHaveBeenCalled();
	});

	it("logs a failed step and passes its error on", async () => {
		const trace = new SendTrace("user=1 peer=2", 1000, true);
		const failure = new Error("CHAT_SEND_PHOTOS_FORBIDDEN");

		await expect(trace.run(() => trace.step("SendMedia", () => Promise.reject(failure)))).rejects.toBe(failure);
		expect(warn).toHaveBeenCalledWith(
			expect.stringMatching(/step=SendMedia failed \d+ms: CHAT_SEND_PHOTOS_FORBIDDEN$/),
		);
	});

	it("passes a quiet send's failure on without logging it", async () => {
		const trace = new SendTrace("user=1 peer=2", 1000, false);
		const failure = new Error("USER_IS_BLOCKED");

		await expect(trace.run(() => trace.step("SendMessage", () => Promise.reject(failure)))).rejects.toBe(failure);
		expect(warn).not.toHaveBeenCalled();
	});

	it("says the send never reached a step when the deadline hits before the first one", async () => {
		const trace = new SendTrace("user=unpooled peer=2", 1000, false);

		const outcome = trace.run(() => never()).catch((e: unknown) => e);
		await vi.advanceTimersByTimeAsync(1000);

		expect(((await outcome) as Error).message).toContain("before the first step: session lookup or connect");
	});

	it("runs an evenAfterDeadline step after the deadline", async () => {
		const trace = new SendTrace("user=1 peer=2", 1000, false);
		const capture = vi.fn().mockResolvedValue(undefined);
		let finishSend: () => void = () => {};

		const outcome = trace
			.run(async () => {
				await trace.step("SendMedia", () => new Promise<void>((resolve) => { finishSend = resolve; }));
				await trace.step("capture", capture, { evenAfterDeadline: true });
			})
			.catch(() => {});
		await vi.advanceTimersByTimeAsync(1000);
		await outcome;
		finishSend();
		await vi.advanceTimersByTimeAsync(0);

		expect(capture).toHaveBeenCalledTimes(1);
	});
});

describe("sendDeadlineMs", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("defaults to 50 s, under the 60 s proxy limits", () => {
		vi.stubEnv("SEND_DEADLINE_MS", "");
		expect(sendDeadlineMs()).toBe(50_000);
	});

	it("takes SEND_DEADLINE_MS when it is a positive number", () => {
		vi.stubEnv("SEND_DEADLINE_MS", "40000");
		expect(sendDeadlineMs()).toBe(40_000);
	});

	it.each(["abc", "0", "-5"])("ignores %s", (value) => {
		vi.stubEnv("SEND_DEADLINE_MS", value);
		expect(sendDeadlineMs()).toBe(50_000);
	});
});
