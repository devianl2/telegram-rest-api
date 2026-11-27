import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Api } from "teleproto";
import { PgDialect } from "drizzle-orm/pg-core";
import { DrizzleQueryError } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { inspect } from "node:util";

vi.hoisted(() => {
	process.env.SERVER_NAME = "test-server";
});

const sessionRows: Record<string, unknown>[] = [];
const recordedConditions: SQL[] = [];
let pendingLookupFailures = 0;
let lookupFailure: Error = new Error("database unavailable");

vi.mock("../../src/database/DatabaseClient", () => ({
	DatabaseClient: {
		getInstance: () => ({
			execute: (operation?: (database: unknown) => unknown) => {
				const queryBuilder: Record<string, unknown> = {
					select: () => queryBuilder,
					from: () => queryBuilder,
					limit: () => queryBuilder,
					where: (condition: SQL) => {
						recordedConditions.push(condition);
						return queryBuilder;
					},
				};
				try {
					operation?.(queryBuilder);
				} catch {}
				if (pendingLookupFailures > 0) {
					pendingLookupFailures--;
					return Promise.reject(lookupFailure);
				}
				return Promise.resolve(sessionRows);
			},
		}),
	},
}));

vi.mock("../../src/services/SessionCallbackService", () => ({
	SessionCallbackService: { notify: vi.fn() },
}));

vi.mock("../../src/telegram/TelegramClientService", () => ({
	TelegramClientService: {
		getPooledSessionIds: vi.fn(),
		getFromPool: vi.fn(),
		isPooled: vi.fn(),
		invalidate: vi.fn(),
		notifySessionEnded: vi.fn(),
		initialize: vi.fn(),
		addToPool: vi.fn(),
	},
}));

import { SessionCallbackService } from "../../src/services/SessionCallbackService";
import { TelegramClientService } from "../../src/telegram/TelegramClientService";
import { TelegramSessionWatchdog } from "../../src/telegram/TelegramSessionWatchdog";

interface FakeSession {
	serverPosition: number;
	localPosition: number | undefined;
	probeError: Error | undefined;
	connected: boolean;
	catchUp: () => Promise<void>;
}

const sessions = new Map<string, FakeSession>();

function addSession(
	sessionId: string,
	serverPosition: number,
	localPosition: number | undefined,
): FakeSession {
	const session: FakeSession = {
		serverPosition,
		localPosition,
		probeError: undefined,
		connected: true,
		catchUp: vi.fn(async () => {}),
	};
	sessions.set(sessionId, session);
	sessionRows.push({
		id: BigInt(sessionRows.length + 1),
		session_id: sessionId,
		telegram_user_id: `user-${sessionId}`,
		callback_url: `https://example.com/${sessionId}`,
	});
	return session;
}

function fakeClientOf(session: FakeSession) {
	return {
		getClient: () => ({
			connected: session.connected,
			invoke: async () => {
				if (session.probeError) throw session.probeError;
				return new Api.updates.State({
					pts: session.serverPosition,
					qts: 0,
					date: 0,
					seq: 0,
					unreadCount: 0,
				});
			},
			catchUp: () => session.catchUp(),
			updateManager: {
				state:
					session.localPosition === undefined
						? undefined
						: { pts: session.localPosition },
			},
		}),
	};
}

const notify = vi.mocked(SessionCallbackService.notify);
const invalidate = vi.mocked(TelegramClientService.invalidate);

const MINUTE_MS = 60_000;

function runTick(watchdog: TelegramSessionWatchdog): Promise<void> {
	return (watchdog as unknown as { tick: () => Promise<void> }).tick();
}

async function tickAfter(watchdog: TelegramSessionWatchdog, minutes: number) {
	await vi.advanceTimersByTimeAsync(minutes * MINUTE_MS);
	await runTick(watchdog);
}

function logLinesContaining(spy: ReturnType<typeof vi.spyOn>, text: string) {
	return spy.mock.calls.filter(([line]) => String(line).includes(text));
}

function prepareWatchdogEnvironment(): void {
	vi.useFakeTimers();
	vi.clearAllMocks();
	sessions.clear();
	sessionRows.length = 0;
	recordedConditions.length = 0;
	pendingLookupFailures = 0;
	lookupFailure = new Error("database unavailable");
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.spyOn(console, "error").mockImplementation(() => {});
	vi.mocked(TelegramClientService.getPooledSessionIds).mockImplementation(() => [
		...sessions.keys(),
	]);
	vi.mocked(TelegramClientService.getFromPool).mockImplementation(
		(sessionId: string) => fakeClientOf(sessions.get(sessionId)!) as never,
	);
	vi.mocked(TelegramClientService.isPooled).mockReturnValue(true);
	notify.mockResolvedValue(true);
	invalidate.mockResolvedValue(true);
	vi.mocked(TelegramClientService.notifySessionEnded).mockResolvedValue(true);
}

function databaseFailure(sessionString: string): DrizzleQueryError {
	return new DrizzleQueryError(
		'update "telegram_sessions" set "status" = $1 where "session_id" = $2',
		["disconnecting", sessionString],
		new Error("connect ECONNREFUSED 10.0.0.1:5432"),
	);
}

function everythingLogged(): string {
	return inspect(
		[console.log, console.warn, console.error].map((method) => vi.mocked(method).mock.calls),
		{ depth: 8 },
	);
}

describe("TelegramSessionWatchdog stalled sessions", () => {
	let watchdog: TelegramSessionWatchdog;
	let warnSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		prepareWatchdogEnvironment();
		watchdog = new TelegramSessionWatchdog();
		warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("never flags a session whose position matches the server", async () => {
		addSession("quiet", 100, 100);

		await tickAfter(watchdog, 0);
		await tickAfter(watchdog, 10);

		expect(notify).not.toHaveBeenCalled();
		expect(invalidate).not.toHaveBeenCalled();
	});

	it("disconnects a session after five minutes behind the server", async () => {
		addSession("stalled", 500, 100);

		await tickAfter(watchdog, 0);
		await tickAfter(watchdog, 4);
		expect(invalidate).not.toHaveBeenCalled();

		await tickAfter(watchdog, 1);

		expect(invalidate).toHaveBeenCalledWith("stalled", "receiving_updates_stalled", expect.objectContaining({ trigger: "stalled" }));
	});

	it("resets the stall timer when the local position moves", async () => {
		const session = addSession("catching-up", 500, 100);

		await tickAfter(watchdog, 0);
		await tickAfter(watchdog, 4);
		session.localPosition = 101;
		await tickAfter(watchdog, 1);
		await tickAfter(watchdog, 4);
		expect(invalidate).not.toHaveBeenCalled();

		await tickAfter(watchdog, 1);

		expect(invalidate).toHaveBeenCalledWith("catching-up", "receiving_updates_stalled", expect.objectContaining({ trigger: "stalled" }));
	});

	it("skips a session without update state", async () => {
		addSession("no-state", 500, undefined);

		await tickAfter(watchdog, 0);
		await tickAfter(watchdog, 10);

		expect(notify).not.toHaveBeenCalled();
		expect(invalidate).not.toHaveBeenCalled();
	});

	it("does not evaluate a session whose probe started failing while behind", async () => {
		const session = addSession("probe-failed", 500, 100);

		await tickAfter(watchdog, 0);
		await tickAfter(watchdog, 4);
		session.probeError = new Error("authorization probe timed out");
		for (let minute = 0; minute < 4; minute++) await tickAfter(watchdog, 1);

		expect(invalidate).not.toHaveBeenCalledWith(
			"probe-failed",
			"receiving_updates_stalled",
			expect.anything(),
		);
		expect(notify).not.toHaveBeenCalledWith(
			expect.anything(),
			expect.anything(),
			"probe-failed",
			expect.anything(),
			expect.anything(),
			"receiving_updates_stalled",
		);
	});

	it("restarts the stall clock after failed probes", async () => {
		const session = addSession("probe-failed", 500, 100);

		await tickAfter(watchdog, 0);
		await tickAfter(watchdog, 4);
		session.probeError = new Error("authorization probe timed out");
		for (let minute = 0; minute < 3; minute++) await tickAfter(watchdog, 1);
		session.probeError = undefined;
		await tickAfter(watchdog, 1);

		expect(notify).not.toHaveBeenCalled();
		expect(invalidate).not.toHaveBeenCalled();

		await tickAfter(watchdog, 5);

		expect(invalidate).toHaveBeenCalledWith("probe-failed", "receiving_updates_stalled", expect.objectContaining({ trigger: "stalled" }));
	});

	it("disconnects the one stalled session among healthy ones", async () => {
		addSession("stalled", 500, 100);
		for (const sessionId of ["healthy-one", "healthy-two", "healthy-three"]) {
			addSession(sessionId, 100, 100);
		}

		await tickAfter(watchdog, 0);
		await tickAfter(watchdog, 5);

		expect(invalidate).toHaveBeenCalledTimes(1);
		expect(invalidate).toHaveBeenCalledWith("stalled", "receiving_updates_stalled", expect.objectContaining({ trigger: "stalled" }));
	});

	it("disconnects nobody when sessions fall behind on different ticks and most are behind", async () => {
		const sessionIds = Array.from({ length: 10 }, (_, index) => `session-${index}`);
		const fakeSessions = sessionIds.map((sessionId) => addSession(sessionId, 100, 100));
		const fallBehind = (from: number, to: number) => {
			for (const fakeSession of fakeSessions.slice(from, to)) fakeSession.serverPosition = 500;
		};

		fallBehind(0, 3);
		await tickAfter(watchdog, 0);
		fallBehind(3, 6);
		await tickAfter(watchdog, 1);
		fallBehind(6, 10);
		await tickAfter(watchdog, 1);
		for (let minute = 0; minute < 8; minute++) await tickAfter(watchdog, 1);

		expect(notify).not.toHaveBeenCalled();
		expect(invalidate).not.toHaveBeenCalled();
		expect(
			logLinesContaining(warnSpy, "sessions stopped receiving updates"),
		).toHaveLength(1);
	});

	it("asks a session that falls behind to catch up once", async () => {
		const session = addSession("behind", 500, 100);

		await tickAfter(watchdog, 0);
		await tickAfter(watchdog, 1);
		await tickAfter(watchdog, 1);

		expect(session.catchUp).toHaveBeenCalledTimes(1);
	});

	it("keeps a session whose catch-up brings it level with the server", async () => {
		const session = addSession("recovering", 500, 100);
		session.catchUp = vi.fn(async () => {
			session.localPosition = 500;
		});

		await tickAfter(watchdog, 0);
		for (let minute = 0; minute < 6; minute++) await tickAfter(watchdog, 1);

		expect(notify).not.toHaveBeenCalled();
		expect(invalidate).not.toHaveBeenCalled();
	});

	it("disconnects a session that is still behind five minutes after the catch-up request", async () => {
		const session = addSession("hung", 500, 100);
		session.catchUp = vi.fn(() => new Promise<void>(() => {}));

		await tickAfter(watchdog, 0);
		await tickAfter(watchdog, 5);

		expect(session.catchUp).toHaveBeenCalledTimes(1);
		expect(invalidate).toHaveBeenCalledWith("hung", "receiving_updates_stalled", expect.objectContaining({ trigger: "stalled" }));
	});

	it("notes in the log that the watchdog asks a lagging session to catch up, at most once per ten minutes", async () => {
		const session = addSession("behind", 500, 100);

		for (let minute = 0; minute <= 30; minute++) {
			session.localPosition = 100 + minute;
			await tickAfter(watchdog, minute === 0 ? 0 : 1);
		}

		const lines = logLinesContaining(warnSpy, "is behind the server");
		expect(lines).toHaveLength(4);
		expect(lines[0][0]).toBe(
			"[Watchdog] Session user=user-behind is behind the server (local pts=100, server pts=500) — requesting catch-up",
		);
	});

	it("still handles a confirmed stall when the lookup for the catch-up log line fails", async () => {
		addSession("stalled", 500, 100);

		await tickAfter(watchdog, 0);
		await tickAfter(watchdog, 4);
		addSession("just-fell-behind", 500, 100);
		pendingLookupFailures = 1;
		await tickAfter(watchdog, 1);

		expect(invalidate).toHaveBeenCalledWith("stalled", "receiving_updates_stalled", expect.objectContaining({ trigger: "stalled" }));
	});

	it("logs no catch-up line for a session that never falls behind", async () => {
		addSession("quiet", 100, 100);

		await tickAfter(watchdog, 0);
		await tickAfter(watchdog, 10);

		expect(logLinesContaining(warnSpy, "is behind the server")).toHaveLength(0);
	});

	it("disconnects nobody when failed probes hide how many sessions are affected", async () => {
		const fakeSessions = Array.from({ length: 10 }, (_, index) =>
			addSession(`session-${index}`, 500, 100),
		);

		await tickAfter(watchdog, 0);
		for (const fakeSession of fakeSessions.slice(0, 6)) {
			fakeSession.probeError = new Error("authorization probe timed out");
		}
		for (let minute = 0; minute < 5; minute++) await tickAfter(watchdog, 1);

		expect(notify).not.toHaveBeenCalled();
		expect(invalidate).not.toHaveBeenCalled();
		expect(
			logLinesContaining(warnSpy, "sessions stopped receiving updates"),
		).toHaveLength(1);
	});

	it("logs once that a stalled session has no session record", async () => {
		addSession("orphan", 500, 100);
		sessionRows.length = 0;

		await tickAfter(watchdog, 0);
		for (let minute = 0; minute < 7; minute++) await tickAfter(watchdog, 1);

		expect(
			logLinesContaining(
				warnSpy,
				"[Watchdog] Stalled session has no session record — cannot notify or revoke",
			),
		).toHaveLength(1);
		expect(notify).not.toHaveBeenCalled();
		expect(invalidate).not.toHaveBeenCalled();
	});

	it("forgets the log limits of a session that left the pool", async () => {
		const session = addSession("stalled", 500, 100);
		notify.mockResolvedValue(false);

		await tickAfter(watchdog, 0);
		await tickAfter(watchdog, 5);
		sessions.delete("stalled");
		await tickAfter(watchdog, 1);
		sessions.set("stalled", session);
		await tickAfter(watchdog, 1);
		await tickAfter(watchdog, 5);

		expect(logLinesContaining(warnSpy, "stopped receiving updates")).toHaveLength(2);
	});

	it("ends a stalled session through invalidate and sends no callback of its own", async () => {
		addSession("stalled", 500, 100);

		await tickAfter(watchdog, 0);
		await tickAfter(watchdog, 5);

		expect(invalidate).toHaveBeenCalledTimes(1);
		expect(invalidate).toHaveBeenCalledWith("stalled", "receiving_updates_stalled", expect.objectContaining({ trigger: "stalled" }));
		expect(notify).not.toHaveBeenCalled();
	});

	it("ends a stalled session with the stalled reason and trigger and no failing time", async () => {
		addSession("stalled", 500, 100);

		await tickAfter(watchdog, 0);
		await tickAfter(watchdog, 5);

		const [, reason, endDetails] = invalidate.mock.calls[0];
		expect(reason).toBe("receiving_updates_stalled");
		expect(endDetails).toMatchObject({ trigger: "stalled" });
		expect((endDetails as { failingSince?: string }).failingSince).toBeUndefined();
	});

	it("ends a stalled session without waiting for Chat-X to accept a callback", async () => {
		addSession("stalled", 500, 100);
		notify.mockResolvedValue(false);

		await tickAfter(watchdog, 0);
		await tickAfter(watchdog, 5);

		expect(invalidate).toHaveBeenCalledTimes(1);
		expect(invalidate).toHaveBeenCalledWith("stalled", "receiving_updates_stalled", expect.objectContaining({ trigger: "stalled" }));
		expect(notify).not.toHaveBeenCalled();
	});

	it("does nothing but log when most sessions are behind", async () => {
		addSession("stalled-one", 500, 100);
		addSession("stalled-two", 500, 100);
		addSession("healthy", 100, 100);

		await tickAfter(watchdog, 0);
		await tickAfter(watchdog, 5);
		await tickAfter(watchdog, 1);

		expect(notify).not.toHaveBeenCalled();
		expect(invalidate).not.toHaveBeenCalled();
		expect(
			logLinesContaining(warnSpy, "2/3 sessions stopped receiving updates"),
		).toHaveLength(1);
	});

	it("limits repeating log lines", async () => {
		addSession("stalled", 500, 100);
		notify.mockResolvedValue(false);

		await tickAfter(watchdog, 0);
		for (let minute = 0; minute < 6; minute++) await tickAfter(watchdog, 1);

		expect(logLinesContaining(warnSpy, "stopped receiving updates")).toHaveLength(1);
	});

	it("logs when a tick overruns", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(
			watchdog as unknown as { evictLoggedOutSessions: () => Promise<void> },
			"evictLoggedOutSessions",
		).mockReturnValue(new Promise(() => {}));

		void runTick(watchdog);
		await vi.advanceTimersByTimeAsync(6 * MINUTE_MS);
		await runTick(watchdog);
		await vi.advanceTimersByTimeAsync(MINUTE_MS);
		await runTick(watchdog);

		expect(
			logLinesContaining(errorSpy, "[Watchdog] Tick still running after 360s"),
		).toHaveLength(1);
	});
});

describe("TelegramSessionWatchdog existing behaviour", () => {
	let watchdog: TelegramSessionWatchdog;

	beforeEach(() => {
		prepareWatchdogEnvironment();
		watchdog = new TelegramSessionWatchdog();
		vi.spyOn(console, "warn").mockImplementation(() => {});
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	async function runTickThroughCredentialRetries(): Promise<void> {
		const tick = runTick(watchdog);
		await vi.advanceTimersByTimeAsync(20_000);
		await tick;
	}

	function failWithDeadCredentials(session: FakeSession): void {
		session.probeError = Object.assign(new Error("AUTH_KEY_UNREGISTERED"), {
			code: 401,
		});
	}

	function authorizationCheckFailedCallbacks() {
		return notify.mock.calls.filter(([, , , , , reason]) => reason === "authorization_check_failed");
	}

	function spyOnProbes() {
		return vi.spyOn(
			watchdog as unknown as { probeSession: () => Promise<unknown> },
			"probeSession",
		);
	}

	it("ends a session with dead credentials once after one confirmation and sends no callback of its own", async () => {
		failWithDeadCredentials(addSession("dead", 100, 100));
		const probeSession = spyOnProbes();

		await runTickThroughCredentialRetries();

		expect(probeSession).toHaveBeenCalledTimes(3);
		expect(invalidate).toHaveBeenCalledTimes(1);
		expect(invalidate).toHaveBeenCalledWith("dead", "authorization_check_failed", expect.objectContaining({ trigger: "probe" }));
		expect(authorizationCheckFailedCallbacks()).toHaveLength(0);
	});

	it("keeps a session whose credential error clears on a confirmation retry and ends nothing", async () => {
		const session = addSession("dead", 100, 100);
		failWithDeadCredentials(session);

		const tick = runTick(watchdog);
		await vi.advanceTimersByTimeAsync(4_000);
		session.probeError = undefined;
		await vi.advanceTimersByTimeAsync(16_000);
		await tick;

		expect(invalidate).not.toHaveBeenCalled();
		expect(notify).not.toHaveBeenCalled();
	});

	it("ends a session with dead credentials through invalidate and sends no callback of its own", async () => {
		failWithDeadCredentials(addSession("dead", 100, 100));

		await runTickThroughCredentialRetries();

		expect(invalidate).toHaveBeenCalledWith("dead", "authorization_check_failed", expect.objectContaining({ trigger: "probe" }));
		expect(notify).not.toHaveBeenCalled();
	});

	describe("a session missing from the pool", () => {
		beforeEach(() => {
			vi.mocked(TelegramClientService.getPooledSessionIds).mockReturnValue([]);
			vi.mocked(TelegramClientService.isPooled).mockReturnValue(false);
			vi.mocked(TelegramClientService.initialize).mockRejectedValue(
				Object.assign(new Error("AUTH_KEY_UNREGISTERED"), { code: 401 }),
			);
			addSession("missing", 100, 100);
		});

		it("ends it through invalidate and sends no disconnect callback of its own when its credentials are dead", async () => {
			await runTickThroughCredentialRetries();

			expect(invalidate).toHaveBeenCalledTimes(1);
			expect(invalidate).toHaveBeenCalledWith("missing", "authorization_check_failed", expect.objectContaining({ trigger: "reconnect" }));
			expect(authorizationCheckFailedCallbacks()).toHaveLength(0);
		});

		it("gives the Telegram code of the reconnect error as the reason", async () => {
			vi.mocked(TelegramClientService.initialize).mockRejectedValue(
				Object.assign(new Error("RPCError 406: AUTH_KEY_DUPLICATED"), {
					errorMessage: "AUTH_KEY_DUPLICATED",
					code: 406,
				}),
			);

			await runTickThroughCredentialRetries();

			expect(invalidate).toHaveBeenCalledWith("missing", "AUTH_KEY_DUPLICATED", expect.objectContaining({ trigger: "reconnect" }));
		});

		it("ends it with the reconnect trigger and the Telegram error that ended the retries", async () => {
			await runTickThroughCredentialRetries();

			expect(TelegramClientService.initialize).toHaveBeenCalledTimes(3);
			expect(invalidate).toHaveBeenCalledTimes(1);
			const [, , endDetails] = invalidate.mock.calls[0];
			expect(endDetails).toMatchObject({ trigger: "reconnect" });
			expect((endDetails as { error: Error }).error.message).toBe("AUTH_KEY_UNREGISTERED");
		});
	});

	describe("a session missing from the pool that fails to reconnect for a reason other than its credentials", () => {
		beforeEach(() => {
			vi.mocked(TelegramClientService.getPooledSessionIds).mockReturnValue([]);
			vi.mocked(TelegramClientService.isPooled).mockReturnValue(false);
			vi.mocked(TelegramClientService.initialize).mockRejectedValue(new Error("network down"));
			addSession("missing", 100, 100);
		});

		function lifecycleReasons(): string[] {
			return notify.mock.calls.map(([, , , , , reason]) => String(reason));
		}

		it("tells Chat-X it is reconnecting and then that the reconnect failed, and keeps the session", async () => {
			await runTick(watchdog);

			expect(lifecycleReasons()).toEqual(["reconnecting", "reconnect_failed"]);
			expect(invalidate).not.toHaveBeenCalled();
		});

		it("repeats the same two callbacks on the next tick", async () => {
			await runTick(watchdog);
			await runTick(watchdog);

			expect(lifecycleReasons()).toEqual([
				"reconnecting",
				"reconnect_failed",
				"reconnecting",
				"reconnect_failed",
			]);
			expect(invalidate).not.toHaveBeenCalled();
		});
	});

	describe("a session row that is disconnecting", () => {
		beforeEach(() => {
			vi.mocked(TelegramClientService.getPooledSessionIds).mockReturnValue([]);
			vi.mocked(TelegramClientService.isPooled).mockReturnValue(false);
			vi.mocked(TelegramClientService.initialize).mockResolvedValue({} as never);
			addSession("ended", 100, 100);
			sessionRows[0].status = "disconnecting";
			sessionRows[0].disconnect_reason = "SESSION_REVOKED";
		});

		it("has its end notice sent again on the next tick without reconnecting it", async () => {
			await runTick(watchdog);

			expect(TelegramClientService.notifySessionEnded).toHaveBeenCalledTimes(1);
			expect(TelegramClientService.notifySessionEnded).toHaveBeenCalledWith(
				"ended",
				"https://example.com/ended",
				"user-ended",
				"SESSION_REVOKED",
			);
			expect(TelegramClientService.initialize).not.toHaveBeenCalled();
			expect(notify).not.toHaveBeenCalled();
			expect(invalidate).not.toHaveBeenCalled();
		});

		it("is not sent again once the row is disconnected", async () => {
			await runTick(watchdog);
			sessionRows[0].status = "disconnected";
			await runTick(watchdog);

			expect(TelegramClientService.notifySessionEnded).toHaveBeenCalledTimes(1);
		});
	});

	it("does not send an end notice for an old active session row without a reason that is missing from the pool", async () => {
		vi.mocked(TelegramClientService.getPooledSessionIds).mockReturnValue([]);
		vi.mocked(TelegramClientService.isPooled).mockReturnValue(false);
		vi.mocked(TelegramClientService.initialize).mockResolvedValue({} as never);
		addSession("missing", 100, 100);
		sessionRows[0].disconnect_reason = null;

		await runTick(watchdog);

		expect(TelegramClientService.notifySessionEnded).not.toHaveBeenCalled();
		expect(TelegramClientService.initialize).toHaveBeenCalledWith("missing");
	});

	it("reads active and disconnecting rows of this server in the one tick query", async () => {
		addSession("healthy", 100, 100);

		await runTick(watchdog);

		const tickQueries = recordedConditions
			.map((condition) => new PgDialect().sqlToQuery(condition))
			.filter((query) => query.sql.includes('"server_name"') && !query.sql.includes('"session_id"'));
		expect(tickQueries).toHaveLength(1);
		expect(tickQueries[0].sql).toContain('"status" in (');
		expect(tickQueries[0].params).toEqual(
			expect.arrayContaining(["active", "disconnecting", "test-server"]),
		);
	});

	it("looks a stalled session up only among active rows", async () => {
		addSession("stalled", 500, 100);

		await tickAfter(watchdog, 0);
		await tickAfter(watchdog, 5);

		const sessionLookups = recordedConditions
			.map((condition) => new PgDialect().sqlToQuery(condition))
			.filter((query) => query.sql.includes('"session_id" ='));
		expect(sessionLookups.length).toBeGreaterThan(0);
		for (const lookup of sessionLookups) {
			expect(lookup.sql).toContain('"status" =');
			expect(lookup.params).toContain("active");
		}
	});

	it("skips eviction when most sessions fail the probe", async () => {
		for (const sessionId of ["one", "two", "three"]) {
			addSession(sessionId, 100, 100).probeError = new Error("network down");
		}

		for (let check = 0; check < 12; check++) await tickAfter(watchdog, 1);

		expect(invalidate).not.toHaveBeenCalled();
		expect(notify).not.toHaveBeenCalled();
	});

	it("reconnects an active session that is missing from the pool", async () => {
		vi.mocked(TelegramClientService.getPooledSessionIds).mockReturnValue([]);
		vi.mocked(TelegramClientService.isPooled).mockReturnValue(false);
		const reconnected = { reconnected: true } as never;
		vi.mocked(TelegramClientService.initialize).mockResolvedValue(reconnected);
		addSession("missing", 100, 100);

		await tickAfter(watchdog, 0);

		expect(TelegramClientService.initialize).toHaveBeenCalledWith("missing");
		expect(TelegramClientService.addToPool).toHaveBeenCalledWith(
			"missing",
			reconnected,
			"user-missing",
		);
	});
});

describe("TelegramSessionWatchdog failed authorization checks", () => {
	let watchdog: TelegramSessionWatchdog;
	let warnSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		prepareWatchdogEnvironment();
		watchdog = new TelegramSessionWatchdog();
		warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	async function failChecksEvery(intervalSeconds: number, times: number): Promise<void> {
		for (let check = 0; check < times; check++) {
			await vi.advanceTimersByTimeAsync(intervalSeconds * 1000);
			await runTick(watchdog);
		}
	}

	function addFlakySession(sessionId: string): FakeSession {
		const session = addSession(sessionId, 100, 100);
		session.probeError = new Error("authorization probe timed out");
		return session;
	}

	it("sends no callback on a single failed check", async () => {
		addFlakySession("flaky");

		await failChecksEvery(60, 1);

		expect(notify).not.toHaveBeenCalled();
		expect(invalidate).not.toHaveBeenCalled();
	});

	it("sends no callback when the checks failed for less than three minutes", async () => {
		addFlakySession("flaky");

		await failChecksEvery(10, 18);

		expect(notify).not.toHaveBeenCalled();
		expect(invalidate).not.toHaveBeenCalled();
	});

	it("ends the session through invalidate when the checks failed for three minutes, sending no callback of its own", async () => {
		addFlakySession("flaky");

		await failChecksEvery(10, 19);

		expect(invalidate).toHaveBeenCalledTimes(1);
		expect(invalidate).toHaveBeenCalledWith("flaky", "no_response", expect.objectContaining({ trigger: "probe" }));
		expect(notify).not.toHaveBeenCalled();
	});

	it("waits for three minutes after the first failed check when checks come every minute", async () => {
		addFlakySession("flaky");

		await failChecksEvery(60, 3);

		expect(notify).not.toHaveBeenCalled();
		expect(invalidate).not.toHaveBeenCalled();

		await failChecksEvery(60, 1);

		expect(invalidate).toHaveBeenCalledWith("flaky", "no_response", expect.objectContaining({ trigger: "probe" }));
	});

	it("needs at least three failed checks even when three minutes have passed", async () => {
		addFlakySession("flaky");

		await failChecksEvery(0, 1);
		await failChecksEvery(300, 1);

		expect(notify).not.toHaveBeenCalled();
		expect(invalidate).not.toHaveBeenCalled();

		await failChecksEvery(60, 1);

		expect(invalidate).toHaveBeenCalledWith("flaky", "no_response", expect.objectContaining({ trigger: "probe" }));
	});

	it("restarts the three minutes after a successful check", async () => {
		const session = addFlakySession("flaky");

		await failChecksEvery(60, 3);
		session.probeError = undefined;
		await failChecksEvery(60, 1);
		session.probeError = new Error("authorization probe timed out");
		await failChecksEvery(60, 3);

		expect(notify).not.toHaveBeenCalled();
		expect(invalidate).not.toHaveBeenCalled();

		await failChecksEvery(60, 1);

		expect(invalidate).toHaveBeenCalledWith("flaky", "no_response", expect.objectContaining({ trigger: "probe" }));
	});

	it("keeps the time failed before a tick where most sessions fail and does not count the outage", async () => {
		const flaky = addFlakySession("flaky");
		const others = [addSession("other-one", 100, 100), addSession("other-two", 100, 100)];

		await failChecksEvery(60, 3);
		for (const other of others) other.probeError = new Error("network down");
		await failChecksEvery(60, 5);
		for (const other of others) other.probeError = undefined;
		await failChecksEvery(60, 1);

		expect(flaky.probeError).toBeDefined();
		expect(notify).not.toHaveBeenCalled();
		expect(invalidate).not.toHaveBeenCalled();

		await failChecksEvery(60, 1);

		expect(invalidate).toHaveBeenCalledTimes(1);
		expect(invalidate).toHaveBeenCalledWith("flaky", "no_response", expect.objectContaining({ trigger: "probe" }));
	});

	function setProbeFailing(session: FakeSession, failing: boolean): void {
		session.probeError = failing ? new Error("authorization probe timed out") : undefined;
	}

	it("still revokes a session failing alone when the only healthy session times out now and then", async () => {
		addFlakySession("dead");
		const healthy = addSession("healthy", 100, 100);

		for (let check = 1; check <= 12; check++) {
			setProbeFailing(healthy, check % 3 === 0);
			await failChecksEvery(60, 1);
		}

		expect(invalidate).toHaveBeenCalledTimes(1);
		expect(invalidate).toHaveBeenCalledWith("dead", "no_response", expect.objectContaining({ trigger: "probe" }));
	});

	it("still revokes a session failing alone when two of three sessions fail now and then", async () => {
		addFlakySession("dead");
		const healthySessions = [addSession("healthy-one", 100, 100), addSession("healthy-two", 100, 100)];

		for (let check = 1; check <= 12; check++) {
			for (const healthy of healthySessions) setProbeFailing(healthy, check % 3 === 0);
			await failChecksEvery(60, 1);
		}

		expect(invalidate).toHaveBeenCalledTimes(1);
		expect(invalidate).toHaveBeenCalledWith("dead", "no_response", expect.objectContaining({ trigger: "probe" }));
	});

	it("does not count a five minute outage and revokes after three minutes of failing alone", async () => {
		addFlakySession("dead");
		const healthy = addSession("healthy", 100, 100);

		setProbeFailing(healthy, true);
		await failChecksEvery(60, 5);
		setProbeFailing(healthy, false);
		await failChecksEvery(60, 3);

		expect(notify).not.toHaveBeenCalled();
		expect(invalidate).not.toHaveBeenCalled();

		await failChecksEvery(60, 1);

		expect(invalidate).toHaveBeenCalledTimes(1);
		expect(invalidate).toHaveBeenCalledWith("dead", "no_response", expect.objectContaining({ trigger: "probe" }));
	});

	it("adds the time failed alone before and after an outage", async () => {
		addFlakySession("dead");
		const healthy = addSession("healthy", 100, 100);

		await failChecksEvery(10, 16);
		setProbeFailing(healthy, true);
		await failChecksEvery(10, 30);
		setProbeFailing(healthy, false);
		await failChecksEvery(10, 3);

		expect(notify).not.toHaveBeenCalled();
		expect(invalidate).not.toHaveBeenCalled();

		await failChecksEvery(10, 1);

		expect(invalidate).toHaveBeenCalledTimes(1);
		expect(invalidate).toHaveBeenCalledWith("dead", "no_response", expect.objectContaining({ trigger: "probe" }));
	});

	it("forgets earlier failures of a session that passes on a tick where most sessions fail", async () => {
		const flaky = addFlakySession("flaky");
		const others = [addSession("other-one", 100, 100), addSession("other-two", 100, 100)];

		await failChecksEvery(60, 3);
		setProbeFailing(flaky, false);
		for (const other of others) setProbeFailing(other, true);
		await failChecksEvery(60, 1);
		setProbeFailing(flaky, true);
		for (const other of others) setProbeFailing(other, false);
		await failChecksEvery(60, 3);

		expect(notify).not.toHaveBeenCalled();
		expect(invalidate).not.toHaveBeenCalled();

		await failChecksEvery(60, 1);

		expect(invalidate).toHaveBeenCalledTimes(1);
		expect(invalidate).toHaveBeenCalledWith("flaky", "no_response", expect.objectContaining({ trigger: "probe" }));
	});

	it("logs that all sessions failed at most once per ten minutes during a long outage", async () => {
		addFlakySession("one");
		addFlakySession("two");

		await failChecksEvery(10, 60);

		expect(logLinesContaining(warnSpy, "sessions failed authorization")).toHaveLength(1);

		await failChecksEvery(10, 2);

		expect(logLinesContaining(warnSpy, "sessions failed authorization")).toHaveLength(2);
	});

	it("logs that most sessions failed at most once per ten minutes during a long outage", async () => {
		addFlakySession("one");
		addFlakySession("two");
		addSession("three", 100, 100);

		await failChecksEvery(10, 60);

		expect(logLinesContaining(warnSpy, "sessions failed — likely")).toHaveLength(1);

		await failChecksEvery(10, 2);

		expect(logLinesContaining(warnSpy, "sessions failed — likely")).toHaveLength(2);
	});

	it("revokes directly after three minutes of failed checks when no session row exists", async () => {
		addFlakySession("orphan");
		sessionRows.length = 0;
		const logSpy = vi.spyOn(console, "log");

		await failChecksEvery(60, 4);

		expect(notify).not.toHaveBeenCalled();
		expect(invalidate).toHaveBeenCalledWith("orphan", "no_response", expect.objectContaining({ trigger: "probe" }));
		expect(logLinesContaining(logSpy, "consecutive times — revoked")).toHaveLength(0);
	});

	describe("the reason an ended session is given", () => {
		function telegramError(errorMessage: string, code: number): Error {
			return Object.assign(new Error(`RPCError ${code}: ${errorMessage}`), { errorMessage, code });
		}

		async function endAfterThreeMinutes(): Promise<void> {
			await failChecksEvery(10, 19);
		}

		it("uses the Telegram code of the last probe error", async () => {
			const session = addFlakySession("flaky");
			session.probeError = telegramError("RPC_CALL_FAIL", 500);

			await endAfterThreeMinutes();

			expect(invalidate).toHaveBeenCalledTimes(1);
			expect(invalidate).toHaveBeenCalledWith("flaky", "RPC_CALL_FAIL", expect.objectContaining({ trigger: "probe" }));
		});

		it("uses no_response when the probe timed out while the client was connected", async () => {
			const session = addFlakySession("flaky");

			await endAfterThreeMinutes();

			expect(invalidate).toHaveBeenCalledWith("flaky", "no_response", expect.anything());
		});

		it("uses unreachable when the probe timed out while the client was not connected", async () => {
			const session = addFlakySession("flaky");
			session.connected = false;

			await endAfterThreeMinutes();

			expect(invalidate).toHaveBeenCalledWith("flaky", "unreachable", expect.anything());
		});

		it("uses connection_lost when the library says it cannot send while disconnected", async () => {
			const session = addFlakySession("flaky");
			session.probeError = new Error("Cannot send requests while disconnected. Please reconnect.");
			session.connected = false;

			await endAfterThreeMinutes();

			expect(invalidate).toHaveBeenCalledWith("flaky", "connection_lost", expect.anything());
		});

		it("uses the system code of a network error", async () => {
			const session = addFlakySession("flaky");
			session.probeError = Object.assign(new Error("connect ECONNREFUSED 149.154.167.91:443"), {
				code: "ECONNREFUSED",
			});

			await endAfterThreeMinutes();

			expect(invalidate).toHaveBeenCalledWith("flaky", "ECONNREFUSED", expect.anything());
		});

		it("uses the reason of the last probe error when the error changed during the three minutes", async () => {
			const session = addFlakySession("flaky");
			await failChecksEvery(10, 9);
			session.probeError = telegramError("RPC_CALL_FAIL", 500);

			await failChecksEvery(10, 10);

			expect(invalidate).toHaveBeenCalledWith("flaky", "RPC_CALL_FAIL", expect.anything());
		});

		it("uses the Telegram code of a confirmed credential error", async () => {
			const session = addSession("revoked", 100, 100);
			session.probeError = telegramError("SESSION_REVOKED", 401);

			const tick = runTick(watchdog);
			await vi.advanceTimersByTimeAsync(20_000);
			await tick;

			expect(invalidate).toHaveBeenCalledTimes(1);
			expect(invalidate).toHaveBeenCalledWith("revoked", "SESSION_REVOKED", expect.objectContaining({ trigger: "probe" }));
		});

		it("passes the time of the first failed check and the last probe error to the end flow", async () => {
			const session = addFlakySession("flaky");
			const probeError = new Error("authorization probe timed out");
			session.probeError = probeError;
			const clockStart = Date.now();

			await failChecksEvery(10, 19);

			const [, , endDetails] = invalidate.mock.calls[0];
			expect(endDetails).toEqual({
				trigger: "probe",
				failingSince: new Date(clockStart + 10_000).toISOString(),
				error: probeError,
			});
		});
	});

	it("logs the failed checks at most once per ten minutes", async () => {
		addFlakySession("flaky");
		await failChecksEvery(10, 18);

		const lines = logLinesContaining(warnSpy, "authorization check failed");
		expect(lines).toHaveLength(1);
		expect(lines[0][0]).toBe(
			"[Watchdog] Session authorization check failed (failed checks: 1, failing for 0s)",
		);
	});
});

describe("TelegramSessionWatchdog tick errors", () => {
	let watchdog: TelegramSessionWatchdog;
	const sessionString = "secret-session-string-4c8e";

	beforeEach(() => {
		prepareWatchdogEnvironment();
		watchdog = new TelegramSessionWatchdog();
		vi.spyOn(console, "warn").mockImplementation(() => {});
	});

	afterEach(() => {
		watchdog.stop();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("never carries the session string when a tick fails because ending a stalled session fails in the database", async () => {
		addSession(sessionString, 500, 100);
		sessionRows[0].telegram_user_id = "777";
		invalidate.mockRejectedValue(databaseFailure(sessionString));
		watchdog.start();

		await vi.advanceTimersByTimeAsync(7 * 60_000);

		expect(invalidate).toHaveBeenCalled();
		expect(everythingLogged()).not.toContain(sessionString);
		expect(everythingLogged()).toContain("connect ECONNREFUSED");
	});

	it("never carries the session string when the lookup for the catch-up log line fails in the database", async () => {
		addSession(sessionString, 500, 100);
		sessionRows[0].telegram_user_id = "777";
		lookupFailure = databaseFailure(sessionString);
		pendingLookupFailures = 1;

		await tickAfter(watchdog, 0);

		expect(everythingLogged()).not.toContain(sessionString);
		expect(everythingLogged()).toContain("connect ECONNREFUSED");
	});
});

describe("TelegramSessionWatchdog revoke log", () => {
	let watchdog: TelegramSessionWatchdog;

	beforeEach(() => {
		prepareWatchdogEnvironment();
		watchdog = new TelegramSessionWatchdog();
		vi.spyOn(console, "warn").mockImplementation(() => {});
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("writes no revoked line when the end flow found no active session to end", async () => {
		const logSpy = vi.spyOn(console, "log");
		invalidate.mockResolvedValue(false);
		addSession("flaky", 100, 100).probeError = new Error("authorization probe timed out");

		for (let check = 0; check < 19; check++) {
			await vi.advanceTimersByTimeAsync(10_000);
			await runTick(watchdog);
		}

		expect(invalidate).toHaveBeenCalled();
		expect(logLinesContaining(logSpy, "revoked")).toHaveLength(0);
	});
});
