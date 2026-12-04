import { describe, expect, it } from "vitest";
import { SessionDisconnectReason } from "../../src/telegram/SessionDisconnectReason";

function telegramError(message: string, errorMessage: unknown, code: unknown): Error {
	return Object.assign(new Error(message), { errorMessage, code });
}

function systemError(code: unknown): Error {
	return Object.assign(new Error(`connect ${String(code)} 149.154.167.91:443`), { code });
}

describe("SessionDisconnectReason fixed codes", () => {
	it("keeps the codes Chat-X and echo-hub already understand", () => {
		expect(SessionDisconnectReason.LOGOUT).toBe("logout");
		expect(SessionDisconnectReason.AUTHORIZATION_CHECK_FAILED).toBe("authorization_check_failed");
		expect(SessionDisconnectReason.NO_RESPONSE).toBe("no_response");
		expect(SessionDisconnectReason.UNREACHABLE).toBe("unreachable");
		expect(SessionDisconnectReason.RECEIVING_UPDATES_STALLED).toBe("receiving_updates_stalled");
		expect(SessionDisconnectReason.RECONNECTING).toBe("reconnecting");
		expect(SessionDisconnectReason.RECONNECT_FAILED).toBe("reconnect_failed");
	});

	it("has a code for a session that is connected again", () => {
		expect(SessionDisconnectReason.RECONNECTED).toBe("reconnected");
	});

	it("has codes for a lost connection and a connection that timed out", () => {
		expect(SessionDisconnectReason.CONNECTION_LOST).toBe("connection_lost");
		expect(SessionDisconnectReason.CONNECT_TIMEOUT).toBe("connect_timeout");
	});
});

describe("SessionDisconnectReason.fromError", () => {
	describe("Telegram answered with an error", () => {
		it.each([
			["SESSION_REVOKED", 401],
			["USER_DEACTIVATED_BAN", 401],
			["AUTH_KEY_UNREGISTERED", 401],
			["AUTH_KEY_DUPLICATED", 406],
			["RPC_CALL_FAIL", 500],
			["FLOOD_WAIT_200", 420],
		])("returns %s unchanged for status %i", (errorMessage, code) => {
			const error = telegramError(`RPCError ${code}: ${errorMessage}`, errorMessage, code);

			expect(SessionDisconnectReason.fromError(error, true)).toBe(errorMessage);
			expect(SessionDisconnectReason.fromError(error, false)).toBe(errorMessage);
		});

		it("lets the Telegram code win over a system error code on the same error", () => {
			const error = Object.assign(telegramError("x", "SESSION_REVOKED", 401), { code: "ECONNRESET" });

			expect(SessionDisconnectReason.fromError(error, true)).toBe("SESSION_REVOKED");
		});
	});

	describe("a 401 or 406 that carries no readable Telegram code", () => {
		it("returns authorization_check_failed for a 401 with no errorMessage", () => {
			const error = Object.assign(new Error("Unauthorized"), { code: 401 });

			expect(SessionDisconnectReason.fromError(error, true)).toBe("authorization_check_failed");
		});

		it("returns authorization_check_failed for a 401 whose errorMessage is not a Telegram code", () => {
			const error = telegramError("Unauthorized", "session_revoked", 401);

			expect(SessionDisconnectReason.fromError(error, false)).toBe("authorization_check_failed");
		});
	});

	describe("a system network error", () => {
		it.each(["ECONNREFUSED", "ENOTFOUND", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH", "EAI_AGAIN"])(
			"returns %s unchanged",
			(code) => {
				expect(SessionDisconnectReason.fromError(systemError(code), true)).toBe(code);
				expect(SessionDisconnectReason.fromError(systemError(code), false)).toBe(code);
			},
		);

		it("does not take a numeric code for a system code", () => {
			expect(SessionDisconnectReason.fromError(systemError(500), true)).toBe("no_response");
			expect(SessionDisconnectReason.fromError(systemError(500), false)).toBe("unreachable");
		});

		it.each(["econnrefused", "NOT_A_SYSTEM_CODE", "E", "ECONN REFUSED", ""])(
			"does not take the string code %j for a system code",
			(code) => {
				expect(SessionDisconnectReason.fromError(systemError(code), true)).toBe("no_response");
			},
		);
	});

	describe("the library says the connection is gone", () => {
		it.each([
			"Cannot send requests while disconnected. You need to call .connect()",
			"Cannot send requests while disconnected. Please reconnect.",
			"Cannot send messages.SendMessage: sender for dc 2 is disconnected",
			"Cannot send updates.GetState: sender for dc 4 is disconnected",
			"Connection to dc 2 was lost",
			"Connection to dc 5 was lost",
			"Could not reconnect to dc 2",
			"Could not reconnect to dc 1",
		])("returns connection_lost for %j", (message) => {
			expect(SessionDisconnectReason.fromError(new Error(message), true)).toBe("connection_lost");
			expect(SessionDisconnectReason.fromError(new Error(message), false)).toBe("connection_lost");
		});
	});

	describe("the connection attempt timed out", () => {
		it.each([
			"Connection to 149.154.167.91:443/TCPFull timed out after 10s",
			"Connection to 2001:67c:4e8:f002::a:443 timed out after 30s",
		])("returns connect_timeout for %j", (message) => {
			expect(SessionDisconnectReason.fromError(new Error(message), true)).toBe("connect_timeout");
			expect(SessionDisconnectReason.fromError(new Error(message), false)).toBe("connect_timeout");
		});
	});

	describe("the connection texts do not swallow each other", () => {
		it("does not call a lost connection a timeout", () => {
			expect(SessionDisconnectReason.fromError(new Error("Connection to dc 2 was lost"), true)).not.toBe(
				"connect_timeout",
			);
		});

		it("does not call a timeout a lost connection", () => {
			expect(
				SessionDisconnectReason.fromError(
					new Error("Connection to dc 2 timed out after 10s"),
					true,
				),
			).toBe("connect_timeout");
		});

		it("does not take a text that only starts like a library text", () => {
			expect(SessionDisconnectReason.fromError(new Error("Connection to the database was lost"), true)).toBe(
				"no_response",
			);
			expect(SessionDisconnectReason.fromError(new Error("Could not reconnect to the proxy"), false)).toBe(
				"unreachable",
			);
		});
	});

	describe("nothing else matches", () => {
		it("returns no_response for the gateway's own probe timeout while the client is connected", () => {
			expect(
				SessionDisconnectReason.fromError(new Error("authorization probe timed out"), true),
			).toBe("no_response");
		});

		it("returns unreachable for the gateway's own probe timeout while the client is not connected", () => {
			expect(
				SessionDisconnectReason.fromError(new Error("authorization probe timed out"), false),
			).toBe("unreachable");
		});

		it("returns the fallback for a value that is not an Error", () => {
			expect(SessionDisconnectReason.fromError("boom", true)).toBe("no_response");
			expect(SessionDisconnectReason.fromError(undefined, false)).toBe("unreachable");
			expect(SessionDisconnectReason.fromError(null, true)).toBe("no_response");
		});

		it("falls through an errorMessage that is not a Telegram code", () => {
			expect(SessionDisconnectReason.fromError(telegramError("odd", "Odd message", 500), true)).toBe(
				"no_response",
			);
			expect(SessionDisconnectReason.fromError(telegramError("odd", 42, 500), false)).toBe("unreachable");
		});
	});
});
