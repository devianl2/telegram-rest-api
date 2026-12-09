// Under the 60 s that gateway nginx and the load balancers in front of
// echo-hub and chat-x-base allow, so the caller gets this route's error
// instead of a proxy's generic 504.
const DEFAULT_SEND_DEADLINE_MS = 50_000;

export function sendDeadlineMs(): number {
	const configured = Number(process.env.SEND_DEADLINE_MS);
	return Number.isFinite(configured) && configured > 0
		? configured
		: DEFAULT_SEND_DEADLINE_MS;
}

/**
 * The route answers 504 so echo-hub treats the send as unconfirmed: no channel
 * pause and no automatic resend. A Telegram call already in flight cannot be
 * recalled, so the message may still land.
 */
export class SendTimeoutError extends Error {
	readonly code = 504;

	constructor(budgetMs: number, running: string[], beforeFirstStep = false) {
		const where = running.length > 0
			? ` (still in ${running.join(", ")})`
			: beforeFirstStep
				? " (before the first step: session lookup or connect)"
				: "";
		super(
			`Send did not finish within ${Math.round(budgetMs / 1000)}s${where}. The message may have been sent; check the chat before resending.`,
		);
		this.name = "SendTimeoutError";
	}
}

export interface StepOptions<T> {
	/** Extra text for the "done" line, e.g. a byte count. */
	detail?: (result: T) => string;
	/**
	 * Runs even after the deadline. For bookkeeping on a message Telegram has
	 * already accepted: skipping it would lose a message that did land.
	 */
	evenAfterDeadline?: boolean;
}

/**
 * Time budget and step log for one send request. Each step is logged with its
 * duration when `verbose` is set; a hung send leaves a "start" line without
 * its "done", and the timeout line names the steps still running.
 */
export class SendTrace {
	private readonly startedAt = Date.now();
	private readonly running: string[] = [];
	private readonly controller = new AbortController();
	private expired = false;
	private stepStarted = false;

	constructor(
		private readonly label: string,
		private readonly budgetMs: number,
		private readonly verbose: boolean,
	) {}

	/** Aborts at the deadline or when `run` fails; for work that can be cancelled (the S3 fetch). */
	get signal(): AbortSignal {
		return this.controller.signal;
	}

	async run<T>(operation: () => Promise<T>): Promise<T> {
		let timer: NodeJS.Timeout | undefined;
		const deadline = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				this.expired = true;
				const error = new SendTimeoutError(this.budgetMs, this.running, !this.stepStarted);
				console.warn(`[Send] ${this.label} ${error.message}`);
				this.controller.abort(error);
				reject(error);
			}, this.budgetMs);
		});
		const work = operation();
		// Once the deadline has answered, the abandoned work may still reject.
		work.catch(() => {});
		try {
			return await Promise.race([work, deadline]);
		} catch (error) {
			// Album parts download in parallel: once one fails, the deadline timer
			// is cleared below and nothing else would stop the others' fetches.
			this.controller.abort(new Error("Send abandoned after another step failed"));
			throw error;
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * Runs one step. After the deadline no new step starts (unless
	 * `evenAfterDeadline`), so an upload that finishes late is not followed by
	 * a send the caller was told had failed. The same holds once `run` has
	 * failed on another step.
	 */
	async step<T>(
		name: string,
		fn: () => Promise<T>,
		options: StepOptions<T> = {},
	): Promise<T> {
		if (this.expired && !options.evenAfterDeadline) {
			console.warn(`[Send] ${this.label} step=${name} skipped after the deadline`);
			throw new SendTimeoutError(this.budgetMs, []);
		}
		// Aborted without expiring: run already rejected with another step's
		// error, so this one only lands in abandoned work.
		if (this.signal.aborted && !options.evenAfterDeadline) {
			this.info(`step=${name} skipped after another step failed`);
			throw this.signal.reason;
		}
		const stepStartedAt = Date.now();
		this.stepStarted = true;
		this.running.push(name);
		this.info(`step=${name} start`);
		try {
			const result = await fn();
			const extra = options.detail ? ` ${options.detail(result)}` : "";
			this.info(`step=${name} done ${Date.now() - stepStartedAt}ms${extra}${this.lateNote()}`);
			return result;
		} catch (error) {
			// Quiet sends (text) already report a failure in the response; only
			// one that ran past the deadline has nowhere else to show.
			if (this.verbose || this.expired) {
				console.warn(
					`[Send] ${this.label} step=${name} failed ${Date.now() - stepStartedAt}ms${this.lateNote()}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			throw error;
		} finally {
			this.running.splice(this.running.indexOf(name), 1);
		}
	}

	private lateNote(): string {
		return this.expired ? ` (${Date.now() - this.startedAt}ms after start, past the deadline)` : "";
	}

	private info(message: string): void {
		if (this.verbose) console.log(`[Send] ${this.label} ${message}`);
	}
}
