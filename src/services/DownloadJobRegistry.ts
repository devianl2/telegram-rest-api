import { randomUUID } from "node:crypto";
import { ErrorResponse } from "../http/ApiResponse";
import {
	DownloadControl,
	FloodWaitDownloadError,
	abortedError,
	asFloodError,
	downloadSettings,
	logText,
} from "../telegram/DownloadControl";

// Far beyond echo-hub's poll interval, so a worker that polls late or was restarted still reads the outcome.
const RETENTION_MS = 10 * 60 * 1000;

export interface DownloadFailure {
	code: number;
	message: string;
	retryAfter?: number;
}

export type DownloadJobView<T> =
	| { status: "running"; jobId: string; messageId: number }
	| { status: "done"; jobId: string; messageId: number; attachments: T }
	| { status: "failed"; jobId: string; messageId: number; error: DownloadFailure };

interface DownloadJob<T> {
	id: string;
	messageId: number;
	view: DownloadJobView<T>;
	settled: Promise<void>;
}

/** Resolves once this job may download; call the returned function when the download ends. */
export type DownloadSlot = () => Promise<() => void>;

interface StartOptions<T> {
	/** Jobs with the same key share one run while it is running. */
	key: string;
	/** Jobs with the same session key share the per-session download limit. */
	sessionKey: string;
	messageId: number;
	/** Log prefix naming the session, peer and message; must not contain the session string. */
	logLabel: string;
	/** Applied to the failure message before it is logged or reported. */
	redact: (text: string) => string;
	run: (control: DownloadControl, downloadSlot: DownloadSlot) => Promise<T>;
}

interface SessionSlots {
	active: number;
	waiting: Array<() => void>;
}

/** Same code and message the sync route would answer, so echo-hub classifies both alike. */
export function describeFailure(error: unknown, redact: (text: string) => string): DownloadFailure {
	const mapped = asFloodError(error);
	const response = ErrorResponse.fromError(mapped);
	return {
		code: response.statusCode,
		message: redact(response.message),
		...(mapped instanceof FloodWaitDownloadError ? { retryAfter: mapped.retryAfter } : {}),
	};
}

/**
 * Background attachment downloads, held in this process only: a session is
 * served by one gateway server, so every status call for a job lands here.
 * Finished jobs are dropped after a retention period.
 */
export class DownloadJobRegistry<T> {
	private readonly jobs = new Map<string, DownloadJob<T>>();
	private readonly running = new Map<string, DownloadJob<T>>();
	private readonly sessionSlots = new Map<string, SessionSlots>();

	constructor(private readonly retentionMs = RETENTION_MS) {}

	start({ key, sessionKey, messageId, logLabel, redact, run }: StartOptions<T>): DownloadJob<T> {
		const existing = this.running.get(key);
		if (existing) return existing;

		const id = randomUUID();
		const { jobMaxMs, stallMs } = downloadSettings();
		const control = new DownloadControl({
			deadlineMs: jobMaxMs,
			deadlineMessage: `Download did not finish within ${jobMaxMs} ms`,
			stallMs,
		});
		const startedAt = Date.now();
		const job: DownloadJob<T> = {
			id,
			messageId,
			view: { status: "running", jobId: id, messageId },
			settled: Promise.resolve(),
		};
		this.jobs.set(id, job);
		this.running.set(key, job);

		const downloadSlot = () => this.acquireSlot(sessionKey, control);
		job.settled = control
			// Deferred so a synchronous throw in `run` fails the job instead of escaping start().
			.race(Promise.resolve().then(() => run(control, downloadSlot)))
			.then(
				(attachments) => {
					job.view = { status: "done", jobId: id, messageId, attachments };
					console.log(
						`[DownloadAttachments] job=${id} ${logLabel} outcome=done ms=${Date.now() - startedAt}`,
					);
				},
				(error: unknown) => {
					const failure = describeFailure(error, redact);
					job.view = { status: "failed", jobId: id, messageId, error: failure };
					console.warn(
						`[DownloadAttachments] job=${id} ${logLabel} outcome=failed code=${failure.code} ms=${Date.now() - startedAt} error=${logText(failure.message)}`,
					);
				},
			)
			.finally(() => {
				// Clears the deadline and stall timers and stops whatever the run left behind.
				control.abort(abortedError("Download job already finished"));
				if (this.running.get(key) === job) this.running.delete(key);
				setTimeout(() => this.jobs.delete(id), this.retentionMs).unref();
			});

		return job;
	}

	find(jobId: string): DownloadJob<T> | undefined {
		return this.jobs.get(jobId);
	}

	/** Waits up to `graceMs` for the job to settle, so a quick job answers in the first call. */
	async waitFor(job: DownloadJob<T>, graceMs: number): Promise<DownloadJobView<T>> {
		let timer: NodeJS.Timeout | undefined;
		await Promise.race([
			job.settled,
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, graceMs);
			}),
		]);
		clearTimeout(timer);
		return job.view;
	}

	/**
	 * Limits concurrent job downloads per session. teleproto's scheduler hands file
	 * parts out first come first served, so with many downloads on one session each
	 * waits for parts long enough to trip the stall rule while the session is healthy.
	 */
	private async acquireSlot(sessionKey: string, control: DownloadControl): Promise<() => void> {
		let slots = this.sessionSlots.get(sessionKey);
		if (!slots) {
			slots = { active: 0, waiting: [] };
			this.sessionSlots.set(sessionKey, slots);
		}
		const owned = slots;

		if (owned.active < downloadSettings().sessionConcurrency) {
			owned.active++;
		} else {
			// A released slot is handed straight to the next waiter, so `active` already counts it.
			await new Promise<void>((resolve, reject) => {
				if (control.reason) return reject(control.reason);
				const onAbort = () => {
					const index = owned.waiting.indexOf(ticket);
					if (index >= 0) owned.waiting.splice(index, 1);
					reject(control.reason);
				};
				const ticket = () => {
					control.signal.removeEventListener("abort", onAbort);
					resolve();
				};
				control.signal.addEventListener("abort", onAbort, { once: true });
				owned.waiting.push(ticket);
			});
		}

		let released = false;
		return () => {
			if (released) return;
			released = true;
			const next = owned.waiting.shift();
			if (next) return next();
			owned.active--;
			if (owned.active === 0 && this.sessionSlots.get(sessionKey) === owned) {
				this.sessionSlots.delete(sessionKey);
			}
		};
	}
}
