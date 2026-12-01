import { Logger, LogLevel } from "teleproto/extensions/Logger";

// teleproto sleeps through flood waits up to 60 s and retries Telegram
// internal errors, logging both below error level. Without these lines a send
// stalled on either looks the same as a hung connection.
const PROMOTED = [/on flood wait/, /Telegram is having internal issues/];

/**
 * teleproto logger held at error level (reconnect noise at info/warn once
 * filled the heap), except for the lines in PROMOTED, written as warnings
 * with the account they belong to.
 */
export class TelegramLogger extends Logger {
	label = "";

	constructor() {
		super(LogLevel.ERROR);
	}

	override info(message: string, error?: unknown): void {
		if (!this.promote(message, error)) super.info(message, error);
	}

	override warn(message: string, error?: unknown): void {
		if (!this.promote(message, error)) super.warn(message, error);
	}

	private promote(message: string, error: unknown): boolean {
		if (!PROMOTED.some((pattern) => pattern.test(message))) return false;
		this.log(LogLevel.WARN, this.label ? `${this.label} ${message}` : message, error);
		return true;
	}
}
