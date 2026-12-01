import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LogLevel } from "teleproto/extensions/Logger";
import { TelegramLogger } from "../../src/telegram/TelegramLogger";

describe("TelegramLogger", () => {
	let log: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		log = vi.spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("writes a flood-wait sleep as a warning with the account label", () => {
		const logger = new TelegramLogger();
		logger.label = "user=42";

		logger.info("Sleeping for 12s on flood wait (Caused by messages.SendMedia)");

		expect(log).toHaveBeenCalledTimes(1);
		const line = String(log.mock.calls[0][0]);
		expect(line).toContain("[WARN]");
		expect(line).toContain("user=42 Sleeping for 12s on flood wait (Caused by messages.SendMedia)");
	});

	it("writes Telegram internal-error retries as warnings", () => {
		const logger = new TelegramLogger();

		logger.warn("Telegram is having internal issues ServerError");

		expect(log).toHaveBeenCalledTimes(1);
	});

	it("keeps other info and warn lines quiet at error level", () => {
		const logger = new TelegramLogger();

		logger.info("Connecting to 149.154.167.91:80/TCPFull...");
		logger.warn("Disconnecting...");

		expect(log).not.toHaveBeenCalled();
	});

	it("still writes errors", () => {
		const logger = new TelegramLogger();
		vi.spyOn(console, "error").mockImplementation(() => {});

		logger.error("Unhandled error while receiving data");

		expect(log).toHaveBeenCalledTimes(1);
	});

	it("does not write a promoted line twice when the level is lowered", () => {
		const logger = new TelegramLogger();
		logger.setLevel(LogLevel.INFO);

		logger.info("Sleeping for 3s on flood wait (Caused by channels.GetFullChannel)");

		expect(log).toHaveBeenCalledTimes(1);
	});
});
