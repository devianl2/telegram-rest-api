import { Api } from "teleproto";
import { eq, and, inArray } from "drizzle-orm";
import { TelegramClientService } from "./TelegramClientService";
import { TelegramUtils, type SessionProblemKind } from "./TelegramUtils";
import { DatabaseClient } from "../database/DatabaseClient";
import { SessionStatus } from "../database/constants/SessionStatus";
import { SessionCallbackService } from "../services/SessionCallbackService";
import { SessionDisconnectReason, SessionEndTrigger } from "./SessionDisconnectReason";
import { telegramSessions } from "../database/schema";

interface TelegramSessionRecord {
	id: bigint;
	session_id: string;
	telegram_user_id: string;
	callback_url: string;
	status: string;
	disconnect_reason: string | null;
}

/**
 * Periodically scans the session pool and the database to keep live
 * Telegram connections in a healthy state.
 *
 * Three scenarios are handled on every tick:
 *
 * 1. **Stale pool entry** — a session is pooled but the user has logged out
 *    (e.g. revoked from another device). The client is destroyed, removed from
 *    the pool, and the database record is marked as disconnecting.
 *
 * 2. **Stalled session** — a session is pooled and authorized, but its update
 *    position stays behind the server for several minutes. It is disconnected
 *    so the owner can reconnect, unless most of the pool is behind, which
 *    points to a Telegram issue rather than to one session.
 *
 * 3. **Dead session** — a session is active in the database but absent from
 *    the pool (e.g. the process crashed and restarted without a full restore,
 *    or the connection dropped silently). The session is re-initialized and
 *    added back to the pool automatically. A session already marked
 *    disconnecting is not re-initialized: only its end callback is sent again
 *    until Chat-X accepts it.
 *
 * The check interval is controlled by `WATCHDOG_INTERVAL_SECONDS` in the
 * environment file (default: 60 seconds).
 */
const REVOKE_AFTER_FAILING_MS = 3 * 60_000;
const REVOKE_AFTER_FAILED_CHECKS = 3;

const MAX_CONCURRENT_RECONNECTS = 10;
const SLOW_RECONNECT_MS = 3 * 60_000;
const REVOKE_AFTER_FAILED_RECONNECTS = 2;

const STALL_CONFIRM_MS = 5 * 60_000;
const TICK_OVERRUN_LOG_INTERVAL_MS = 5 * 60_000;
const REPEATED_LOG_INTERVAL_MS = 10 * 60_000;

/**
 * Upper bound for a single authorization probe. A hung probe would otherwise
 * stall the entire watchdog, since ticks are serialised by the `busy` guard.
 */
const PROBE_TIMEOUT_MS = 15_000;

/**
 * Credential errors (logged out, revoked session, invalid/duplicated auth
 * key) are definitive verdicts from Telegram, so they get a short bounded
 * confirmation — at most {@link CREDENTIAL_MAX_RETRIES} retries spaced
 * {@link CREDENTIAL_RETRY_DELAY_MS} apart — after which the session is
 * ended through {@link TelegramClientService.invalidate}, which marks the
 * session disconnecting first and then tells Chat-X. Until Chat-X accepts,
 * only the callback is sent again on the next tick; the confirmation is not
 * repeated.
 */
const CREDENTIAL_MAX_RETRIES = 2;
const CREDENTIAL_RETRY_DELAY_MS = 5_000;

/** Result of a single authorization probe. */
type ProbeOutcome =
	| "authorized"
	| "credential_error"
	| "transient_error"
	| "rate_limited";

interface SessionInfo {
	id: bigint;
	callback_url: string;
	telegram_user_id: string;
}

export class TelegramSessionWatchdog {
	private timer: ReturnType<typeof setInterval> | null = null;

	/** Whether a health-check tick is currently in progress. */
	private busy = false;

	private tickStartedAt = 0;

	private readonly serverPositions = new Map<string, number>();

	private readonly probeErrors = new Map<string, unknown>();

	private readonly rateLimitedUntil = new Map<string, number>();

	private readonly sessionsUnderConfirmation = new Set<string>();

	private readonly reconnectingSessions = new Map<string, { rowId: bigint; startedAt: number }>();

	private readonly failingToReconnectSessionIds = new Set<string>();

	private activeSessionCount = 0;

	private waitingReconnects: TelegramSessionRecord[] = [];

	private readonly stallTrackers = new Map<
		string,
		{ localPosition: number; stalledSince: number }
	>();

	private readonly lastLoggedAt = new Map<string, number>();

	/**
	 * Tracks the current run of authorization-probe failures per session: the
	 * time it failed alone, how many checks failed, and when the last counted
	 * check ran (absent while the run is paused by a network outage).
	 */
	private readonly failureRuns = new Map<
		string,
		{
			failingMilliseconds: number;
			failedChecks: number;
			lastCountedAt: number | undefined;
			firstFailedAt: number;
		}
	>();

	/** Last lifecycle reason emitted per session, used to avoid callback spam. */
	private readonly lastEmittedReason = new Map<string, string>();

	/**
	 * Starts the watchdog timer.
	 * Safe to call multiple times — calling start on an already-running
	 * watchdog is a no-op.
	 */
	start(): void {
		if (this.timer) return;

		const intervalSec = Math.max(
			1,
			parseInt(process.env.WATCHDOG_INTERVAL_SECONDS ?? "60", 10),
		);

		TelegramClientService.sessionProblemListener = (sessionId, kind, error, requestName) => {
			void this.handleReportedProblem(sessionId, kind, error, requestName);
		};

		this.timer = setInterval(() => {
			this.tick().catch((error) => {
				console.error(
					`[Watchdog] Unhandled error during tick: ${TelegramUtils.loggableErrorMessage(error)}`,
				);
			});
		}, intervalSec * 1000);

		console.log(`[Watchdog] Started — interval: ${intervalSec}s`);
	}

	/** Stops the watchdog timer. */
	stop(): void {
		this.waitingReconnects = [];
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
			TelegramClientService.sessionProblemListener = undefined;
			console.log("[Watchdog] Stopped");
		}
	}

	// ── Private ──────────────────────────────────────────────────────────

	private async runOncePerSession(
		sessionId: string,
		work: () => Promise<void>,
	): Promise<void> {
		if (this.sessionsUnderConfirmation.has(sessionId)) return;

		this.sessionsUnderConfirmation.add(sessionId);
		try {
			await work();
		} finally {
			this.sessionsUnderConfirmation.delete(sessionId);
		}
	}

	private async confirmThenEnd(
		sessionId: string,
		client: TelegramClientService,
		trigger: string,
	): Promise<void> {
		const confirmed = await this.reprobeWithRetries(sessionId, client);
		if (confirmed === "credential_error") {
			await this.revokeUnauthorizedSession(sessionId, trigger);
			this.failureRuns.delete(sessionId);
			this.lastEmittedReason.delete(sessionId);
		} else if (confirmed === "authorized") {
			this.failureRuns.delete(sessionId);
			this.lastEmittedReason.delete(sessionId);
		}
		// transient_error and rate_limited → inconclusive; leave state for the next tick
	}

	private async handleReportedProblem(
		sessionId: string,
		kind: SessionProblemKind,
		error: unknown,
		requestName: string,
	): Promise<void> {
		const client = TelegramClientService.getFromPool(sessionId);
		if (!client) return;

		const trigger = SessionEndTrigger.invoke(requestName);
		try {
			await this.runOncePerSession(sessionId, async () => {
				if (kind === "frozen") {
					await TelegramClientService.invalidate(
						sessionId,
						SessionDisconnectReason.fromError(error, client.getClient().connected ?? false),
						{ trigger, error },
					);
					return;
				}
				await this.confirmThenEnd(sessionId, client, trigger);
			});
		} catch (handlingError) {
			console.error(
				`[Watchdog] Ending a reported ${kind} session failed session=${TelegramUtils.hashSession(sessionId).slice(0, 12)}: ${TelegramUtils.loggableErrorMessage(handlingError)}`,
			);
		}
	}

	/**
	 * Single watchdog tick.
	 * Guards against overlapping ticks if a previous one is still running.
	 */
	private async tick(): Promise<void> {
		if (this.busy) {
			const runningMs = Date.now() - this.tickStartedAt;
			if (runningMs >= TICK_OVERRUN_LOG_INTERVAL_MS) {
				this.logAtMostEvery(
					"tick-overrun",
					TICK_OVERRUN_LOG_INTERVAL_MS,
					"error",
					`[Watchdog] Tick still running after ${Math.round(runningMs / 1000)}s`,
				);
			}
			return;
		}

		this.busy = true;
		this.tickStartedAt = Date.now();
		this.serverPositions.clear();
		this.probeErrors.clear();
		try {
			await this.evictLoggedOutSessions();
			await this.disconnectStalledSessions();
			await this.reviveDeadSessions();
		} finally {
			this.busy = false;
		}
	}

	/**
	 * Performs a fresh MTProto round-trip to determine whether a session's
	 * auth key is still valid on this tick.
	 *
	 * We deliberately avoid gramjs `isUserAuthorized()`: it memoises its result,
	 * so once a session is observed as unauthorized it never re-checks. That
	 * left the watchdog permanently reporting stale "all sessions failed"
	 * even after the underlying connection recovered. A direct `updates.GetState`
	 * invoke reflects the live state every time.
	 *
	 * Errors are split into three classes: credential errors (401 /
	 * AUTH_KEY_DUPLICATED — a definitive verdict from Telegram, the network
	 * round-trip itself worked), rate limits (a flood wait, which is never a
	 * failure) and transient errors (timeouts, network) which are absorbed by
	 * the majority-failure circuit breaker in the caller.
	 */
	private async probeSession(
		sessionId: string,
		client: TelegramClientService,
	): Promise<ProbeOutcome> {
		try {
			const state = await TelegramUtils.withTimeout(
				client.getClient().invoke(new Api.updates.GetState()),
				PROBE_TIMEOUT_MS,
				"authorization probe timed out",
			);
			this.serverPositions.set(sessionId, state.pts);
			return "authorized";
		} catch (error) {
			const floodSeconds = TelegramUtils.floodWaitSeconds(error);
			if (floodSeconds !== null) {
				this.rateLimitedUntil.set(sessionId, Date.now() + floodSeconds * 1000);
				return "rate_limited";
			}
			this.probeErrors.set(sessionId, error);
			return TelegramUtils.isCredentialError(error)
				? "credential_error"
				: "transient_error";
		}
	}

	/**
	 * Re-probes a session that just returned a credential error, up to
	 * {@link CREDENTIAL_MAX_RETRIES} times at {@link CREDENTIAL_RETRY_DELAY_MS}
	 * intervals, returning early as soon as a probe comes back authorized.
	 * The returned outcome is the last probe's result.
	 */
	private async reprobeWithRetries(
		sessionId: string,
		client: TelegramClientService,
	): Promise<ProbeOutcome> {
		let outcome: ProbeOutcome = "credential_error";
		for (let retry = 1; retry <= CREDENTIAL_MAX_RETRIES; retry++) {
			await this.sleep(CREDENTIAL_RETRY_DELAY_MS);
			if (this.isRateLimited(sessionId)) return "rate_limited";
			outcome = await this.probeSession(sessionId, client);
			if (outcome === "authorized" || outcome === "rate_limited") break;
		}
		return outcome;
	}

	/** Resolves after `ms` milliseconds. */
	private sleep(ms: number): Promise<void> {
		return new Promise((resolve) => setTimeout(resolve, ms));
	}

	/**
	 * Scenario 1: Pool contains a session whose user has logged out.
	 *
	 * First probes every pooled session with `isUserAuthorized()`, then
	 * applies a circuit breaker: if most sessions failed in this tick
	 * the cause is almost certainly a network outage rather than
	 * individual logouts, so the failure runs of the failing sessions are
	 * paused (the outage counts toward neither time nor checks, what was
	 * counted before is kept), the run of a session that passed is cleared,
	 * and no sessions are evicted.
	 *
	 * Individual failures are tracked as a run of failed checks; a session is
	 * only revoked once the run has failed for {@link REVOKE_AFTER_FAILING_MS}
	 * and holds at least {@link REVOKE_AFTER_FAILED_CHECKS} checks where it
	 * alone (not the whole pool) fails.
	 */
	private async evictLoggedOutSessions(): Promise<void> {
		const pooledIds = TelegramClientService.getPooledSessionIds();
		if (pooledIds.length === 0) return;

		for (const [sessionId, limitedUntil] of this.rateLimitedUntil) {
			if (Date.now() >= limitedUntil) this.rateLimitedUntil.delete(sessionId);
		}

		const results = new Map<string, ProbeOutcome>();

		// Probe all sessions concurrently. Each check is an MTProto round-trip,
		// so running 100+ sequentially would make a single tick take far longer
		// than the watchdog interval.
		await Promise.all(
			pooledIds.map(async (sessionId) => {
				const client = TelegramClientService.getFromPool(sessionId);
				if (!client) return;

				if (this.isRateLimited(sessionId)) {
					this.pauseFailureRun(sessionId);
					return;
				}

				const outcome = await this.probeSession(sessionId, client);
				if (outcome === "rate_limited") {
					this.pauseFailureRun(sessionId);
					return;
				}
				results.set(sessionId, outcome);
			}),
		);

		// Credential errors are a definitive verdict from Telegram (the network
		// round-trip itself succeeded), so they are exempt from the
		// network-outage circuit breaker and the slow failure-run
		// tracking below. Confirm with a short bounded retry, then end the
		// session, which tells Chat-X. Without the confirmation a
		// mass logout would trip the breaker and loop forever.
		for (const [sessionId, outcome] of [...results]) {
			if (outcome !== "credential_error") continue;
			results.delete(sessionId);

			const client = TelegramClientService.getFromPool(sessionId);
			if (!client) continue;

			await this.runOncePerSession(sessionId, () =>
				this.confirmThenEnd(sessionId, client, SessionEndTrigger.PROBE),
			);
		}

		const total = results.size;
		const failedCount = [...results.values()].filter(
			(v) => v !== "authorized",
		).length;

		if (this.isMostlyFailing(failedCount, total)) {
			const allFailed = failedCount === total;
			this.logAtMostEvery(
				allFailed ? "all-sessions-failed" : "most-sessions-failed",
				REPEATED_LOG_INTERVAL_MS,
				"warn",
				allFailed
					? `[Watchdog] All ${total} sessions failed authorization — likely a network issue, skipping eviction`
					: `[Watchdog] ${failedCount}/${total} sessions failed — likely a network issue, skipping eviction`,
			);
			this.pauseFailureRuns(results);
			return;
		}

		for (const [sessionId, outcome] of results) {
			if (outcome === "authorized") {
				this.failureRuns.delete(sessionId);
				this.lastEmittedReason.delete(sessionId);
				continue;
			}

			const failureRun = this.countFailedCheck(sessionId, this.tickStartedAt);

			if (
				failureRun.failingMilliseconds >= REVOKE_AFTER_FAILING_MS &&
				failureRun.failedChecks >= REVOKE_AFTER_FAILED_CHECKS
			) {
				await this.revokeUnauthorizedSession(
					sessionId,
					SessionEndTrigger.PROBE,
					new Date(failureRun.firstFailedAt).toISOString(),
				);
				this.failureRuns.delete(sessionId);
				this.lastEmittedReason.delete(sessionId);
			} else {
				this.logAtMostEvery(
					`authorization-failed:${sessionId}`,
					REPEATED_LOG_INTERVAL_MS,
					"warn",
					`[Watchdog] Session authorization check failed (failed checks: ${failureRun.failedChecks}, failing for ${Math.round(failureRun.failingMilliseconds / 1000)}s)`,
				);
			}
		}
	}

	private isRateLimited(sessionId: string): boolean {
		const limitedUntil = this.rateLimitedUntil.get(sessionId);
		return limitedUntil !== undefined && Date.now() < limitedUntil;
	}

	private pauseFailureRun(sessionId: string): void {
		const failureRun = this.failureRuns.get(sessionId);
		if (failureRun) failureRun.lastCountedAt = undefined;
	}

	private pauseFailureRuns(results: Map<string, ProbeOutcome>): void {
		for (const [sessionId, outcome] of results) {
			const failureRun = this.failureRuns.get(sessionId);
			if (!failureRun) continue;
			if (outcome === "authorized") this.failureRuns.delete(sessionId);
			else failureRun.lastCountedAt = undefined;
		}
	}

	private async disconnectStalledSessions(): Promise<void> {
		const pooledIds = TelegramClientService.getPooledSessionIds();
		const now = Date.now();
		const confirmedStalls: {
			sessionId: string;
			localPosition: number;
			serverPosition: number;
			stalledForSeconds: number;
		}[] = [];

		for (const sessionId of this.stallTrackers.keys()) {
			if (!pooledIds.includes(sessionId)) this.stallTrackers.delete(sessionId);
		}

		for (const logKey of this.lastLoggedAt.keys()) {
			const separatorIndex = logKey.indexOf(":");
			if (
				separatorIndex !== -1 &&
				!pooledIds.includes(logKey.slice(separatorIndex + 1))
			) {
				this.lastLoggedAt.delete(logKey);
			}
		}

		let probeFailedCount = 0;
		for (const sessionId of pooledIds) {
			const serverPosition = this.serverPositions.get(sessionId);
			if (serverPosition === undefined) {
				this.stallTrackers.delete(sessionId);
				probeFailedCount++;
				continue;
			}

			const client = TelegramClientService.getFromPool(sessionId)?.getClient();
			const localPosition = client?.updateManager.state?.pts;
			if (localPosition === undefined || serverPosition <= localPosition) {
				this.stallTrackers.delete(sessionId);
				continue;
			}

			const tracker = this.stallTrackers.get(sessionId);
			if (!tracker || tracker.localPosition !== localPosition) {
				this.stallTrackers.set(sessionId, {
					localPosition,
					stalledSince: now,
				});
				void client?.catchUp();
				const behindLogKey = `behind:${sessionId}`;
				if (this.isLogDue(behindLogKey, REPEATED_LOG_INTERVAL_MS)) {
					const behindInfo = await this.resolveSessionInfo(sessionId).catch(
							(error) => {
								console.warn(
									`[Watchdog] Session lookup for the catch-up log line failed: ${TelegramUtils.loggableErrorMessage(error)}`,
								);
								return null;
							},
						);
					if (behindInfo) {
						this.logAtMostEvery(
							behindLogKey,
							REPEATED_LOG_INTERVAL_MS,
							"warn",
							`[Watchdog] Session user=${behindInfo.telegram_user_id} is behind the server (local pts=${localPosition}, server pts=${serverPosition}) — requesting catch-up`,
						);
					}
				}
				continue;
			}

			if (now - tracker.stalledSince >= STALL_CONFIRM_MS) {
				confirmedStalls.push({
					sessionId,
					localPosition,
					serverPosition,
					stalledForSeconds: Math.round((now - tracker.stalledSince) / 1000),
				});
			}
		}

		const behindCount = this.stallTrackers.size + probeFailedCount;
		if (
			confirmedStalls.length > 0 &&
			pooledIds.length > 2 &&
			behindCount / pooledIds.length > 0.5
		) {
			this.logAtMostEvery(
				"stalled-majority",
				REPEATED_LOG_INTERVAL_MS,
				"warn",
				`[Watchdog] ${behindCount}/${pooledIds.length} sessions stopped receiving updates — likely a Telegram issue, skipping`,
			);
			return;
		}

		for (const stalled of confirmedStalls) {
			const info = await this.resolveSessionInfo(stalled.sessionId);
			if (!info) {
				this.logAtMostEvery(
					`stalled-without-record:${stalled.sessionId}`,
					REPEATED_LOG_INTERVAL_MS,
					"warn",
					"[Watchdog] Stalled session has no session record — cannot notify or revoke",
				);
				continue;
			}

			this.logAtMostEvery(
				`stalled:${stalled.sessionId}`,
				REPEATED_LOG_INTERVAL_MS,
				"warn",
				`[Watchdog] Session user=${info.telegram_user_id} stopped receiving updates for ${stalled.stalledForSeconds}s (local pts=${stalled.localPosition}, server pts=${stalled.serverPosition}) — disconnecting`,
			);
			await TelegramClientService.invalidate(
				stalled.sessionId,
				SessionDisconnectReason.RECEIVING_UPDATES_STALLED,
				{ trigger: SessionEndTrigger.STALLED },
			);
		}
	}

	private async revokeUnauthorizedSession(
		sessionId: string,
		trigger: string,
		failingSince?: string,
	): Promise<void> {
		const probeError = this.probeErrors.get(sessionId);
		const connected = TelegramClientService.getFromPool(sessionId)?.getClient().connected ?? false;
		await TelegramClientService.invalidate(
			sessionId,
			SessionDisconnectReason.fromError(probeError, connected),
			{ trigger, failingSince, error: probeError },
		);
	}

	private logAtMostEvery(
		key: string,
		intervalMs: number,
		level: "warn" | "error",
		message: string,
	): void {
		if (!this.isLogDue(key, intervalMs)) return;

		this.lastLoggedAt.set(key, Date.now());
		console[level](message);
	}

	private isLogDue(key: string, intervalMs: number): boolean {
		const lastLoggedAt = this.lastLoggedAt.get(key);
		return lastLoggedAt === undefined || Date.now() - lastLoggedAt >= intervalMs;
	}

	/**
	 * Scenario 3: Database has an active session that is not in the pool.
	 *
	 * Queries the database for the active and disconnecting sessions belonging
	 * to this server. Active ones missing from the pool are queued for
	 * re-initialization, at most {@link MAX_CONCURRENT_RECONNECTS} at a time and
	 * without the tick waiting for them; a disconnecting one only gets its end
	 * callback sent again until Chat-X accepts it.
	 */
	private async reviveDeadSessions(): Promise<void> {
		const serverName = process.env.SERVER_NAME ?? "";
		if (!serverName) return;

		for (const { rowId, startedAt } of this.reconnectingSessions.values()) {
			if (Date.now() - startedAt >= SLOW_RECONNECT_MS) {
				this.logAtMostEvery(
					`slow-reconnect-${rowId}`,
					REPEATED_LOG_INTERVAL_MS,
					"warn",
					`[Watchdog] Session id=${rowId} has been reconnecting for more than ${SLOW_RECONNECT_MS / 1000}s`,
				);
			}
		}

		let activeSessions: TelegramSessionRecord[];

		try {
			activeSessions = await DatabaseClient.getInstance().execute(
				(db) =>
					db
						.select({
							id: telegramSessions.id,
							session_id: telegramSessions.session_id,
							telegram_user_id: telegramSessions.telegram_user_id,
							callback_url: telegramSessions.callback_url,
							status: telegramSessions.status,
							disconnect_reason: telegramSessions.disconnect_reason,
						})
						.from(telegramSessions)
						.where(
							and(
								inArray(telegramSessions.status, [
									SessionStatus.ACTIVE,
									SessionStatus.DISCONNECTING,
								]),
								eq(telegramSessions.server_name, serverName),
							),
						),
			);
		} catch (error) {
			console.error("[Watchdog] Failed to query active sessions:", error);
			return;
		}

		this.activeSessionCount = activeSessions.filter(
			(session) => session.status === SessionStatus.ACTIVE,
		).length;
		const activeSessionIds = new Set(
			activeSessions
				.filter((session) => session.status === SessionStatus.ACTIVE)
				.map((session) => session.session_id),
		);
		for (const sessionId of [...this.failingToReconnectSessionIds]) {
			if (!activeSessionIds.has(sessionId)) this.forgetReconnectFailures(sessionId);
		}

		const missingFromPool: TelegramSessionRecord[] = [];
		const disconnectingSessions: TelegramSessionRecord[] = [];
		for (const session of activeSessions) {
			if (session.status === SessionStatus.DISCONNECTING) {
				disconnectingSessions.push(session);
				continue;
			}

			if (
				TelegramClientService.isPooled(session.session_id) ||
				this.reconnectingSessions.has(session.session_id) ||
				this.isRateLimited(session.session_id)
			) {
				continue;
			}
			missingFromPool.push(session);
		}

		this.waitingReconnects = missingFromPool;
		this.startWaitingReconnects();

		const endNotices = await Promise.allSettled(
			disconnectingSessions.map((session) =>
				TelegramClientService.notifySessionEnded(
					session.session_id,
					session.callback_url,
					session.telegram_user_id,
					session.disconnect_reason as string,
				),
			),
		);
		endNotices.forEach((endNotice, index) => {
			if (endNotice.status === "rejected") {
				console.error(
					`[Watchdog] Sending the end notice failed for session id=${disconnectingSessions[index].id}: ${TelegramUtils.loggableErrorMessage(endNotice.reason)}`,
				);
			}
		});
	}

	private startWaitingReconnects(): void {
		while (
			this.reconnectingSessions.size < MAX_CONCURRENT_RECONNECTS &&
			this.waitingReconnects.length > 0
		) {
			const session = this.waitingReconnects.shift()!;

			this.reconnectingSessions.set(session.session_id, { rowId: session.id, startedAt: Date.now() });
			this.reconnectSession(session)
				.catch((error) => {
					console.error(
						`[Watchdog] Reconnect of session id=${session.id} crashed: ${TelegramUtils.loggableErrorMessage(error)}`,
					);
				})
				.finally(() => {
					this.reconnectingSessions.delete(session.session_id);
					this.startWaitingReconnects();
				});
		}
	}

	private async reconnectSession(session: TelegramSessionRecord): Promise<void> {
		console.log(
			`[Watchdog] Session id=${session.id} is active in DB but not pooled — Reconnecting`,
		);

		if (
			session.callback_url &&
			this.lastEmittedReason.get(session.session_id) !== SessionDisconnectReason.RECONNECTING
		) {
			await SessionCallbackService.notify(
				session.callback_url,
				"telegram_session_disconnected",
				session.session_id,
				session.telegram_user_id,
				"reconnecting",
				SessionDisconnectReason.RECONNECTING,
			);
			this.lastEmittedReason.set(session.session_id, SessionDisconnectReason.RECONNECTING);
		}

		try {
			const client = await this.initializeWithCredentialRetry(
				session.session_id,
			);
			if (TelegramClientService.hasEnded(session.session_id)) {
				console.log(`[Watchdog] Session id=${session.id} ended while reconnecting, client closed`);
				await client.destroy().catch((destroyError) => {
					console.error(
						`[Watchdog] Closing the client of an ended session failed id=${session.id}: ${TelegramUtils.loggableErrorMessage(destroyError)}`,
					);
				});
				return;
			}
			TelegramClientService.addToPool(
				session.session_id,
				client,
				session.telegram_user_id,
			);
			this.lastEmittedReason.delete(session.session_id);
			this.forgetReconnectFailures(session.session_id);
			console.log(
				`[Watchdog] Session id=${session.id} reconnect successfully`,
			);
		} catch (error) {
			console.error(
				`[Watchdog] Failed to reconnect session id=${session.id}: ${TelegramUtils.loggableErrorMessage(error)}`,
			);

			// Credential errors survived the bounded retries above — the
			// session is dead for good. End it: its row leaves ACTIVE first,
			// so the revive loop stops picking it up, and Chat-X is told.
			if (TelegramUtils.isCredentialError(error)) {
				await TelegramClientService.invalidate(
					session.session_id,
					SessionDisconnectReason.fromError(error, false),
					{ trigger: SessionEndTrigger.RECONNECT, error },
				);
				this.lastEmittedReason.delete(session.session_id);
				this.forgetReconnectFailures(session.session_id);
				return;
			}

			const floodSeconds = TelegramUtils.floodWaitSeconds(error);
			if (floodSeconds !== null) {
				this.rateLimitedUntil.set(session.session_id, Date.now() + floodSeconds * 1000);
				this.pauseFailureRun(session.session_id);
			} else if (await this.endWhenReconnectKeepsFailing(session, error)) {
				return;
			}

			if (
				session.callback_url &&
				this.lastEmittedReason.get(session.session_id) !==
					SessionDisconnectReason.RECONNECT_FAILED
			) {
				await SessionCallbackService.notify(
					session.callback_url,
					"telegram_session_disconnected",
					session.session_id,
					session.telegram_user_id,
					"disconnected",
					SessionDisconnectReason.RECONNECT_FAILED,
				);
				this.lastEmittedReason.set(
					session.session_id,
					SessionDisconnectReason.RECONNECT_FAILED,
				);
			}
		}
	}

	private isMostlyFailing(failedCount: number, total: number): boolean {
		return (failedCount === total && total > 1) || (total > 2 && failedCount / total > 0.5);
	}

	private countFailedCheck(sessionId: string, countedAt: number) {
		const failureRun = this.failureRuns.get(sessionId) ?? {
			failingMilliseconds: 0,
			failedChecks: 0,
			lastCountedAt: undefined,
			firstFailedAt: countedAt,
		};
		if (failureRun.lastCountedAt !== undefined) {
			failureRun.failingMilliseconds += countedAt - failureRun.lastCountedAt;
		}
		failureRun.lastCountedAt = countedAt;
		failureRun.failedChecks++;
		this.failureRuns.set(sessionId, failureRun);
		return failureRun;
	}

	private forgetReconnectFailures(sessionId: string): void {
		this.failingToReconnectSessionIds.delete(sessionId);
		this.failureRuns.delete(sessionId);
	}

	private async endWhenReconnectKeepsFailing(
		session: TelegramSessionRecord,
		error: unknown,
	): Promise<boolean> {
		this.failingToReconnectSessionIds.add(session.session_id);
		const failingCount = this.failingToReconnectSessionIds.size;
		const total = this.activeSessionCount;
		if (this.isMostlyFailing(failingCount, total)) {
			this.logAtMostEvery(
				"most-reconnects-failed",
				REPEATED_LOG_INTERVAL_MS,
				"warn",
				`[Watchdog] ${failingCount}/${total} sessions failed to reconnect — likely a network issue, skipping eviction`,
			);
			for (const sessionId of this.failingToReconnectSessionIds) this.pauseFailureRun(sessionId);
			return false;
		}

		const failureRun = this.countFailedCheck(session.session_id, Date.now());

		if (
			failureRun.failingMilliseconds < REVOKE_AFTER_FAILING_MS ||
			failureRun.failedChecks < REVOKE_AFTER_FAILED_RECONNECTS
		) {
			return false;
		}

		await TelegramClientService.invalidate(
			session.session_id,
			SessionDisconnectReason.fromError(error, false),
			{
				trigger: SessionEndTrigger.RECONNECT,
				failingSince: new Date(failureRun.firstFailedAt).toISOString(),
				error,
			},
		);
		this.lastEmittedReason.delete(session.session_id);
		this.forgetReconnectFailures(session.session_id);
		return true;
	}

	/**
	 * Connects a session, retrying credential errors up to
	 * {@link CREDENTIAL_MAX_RETRIES} times at {@link CREDENTIAL_RETRY_DELAY_MS}
	 * intervals. Non-credential errors (network, timeouts) are thrown
	 * immediately — the regular per-tick revive cadence already retries those.
	 * If the retries are exhausted the last credential error is thrown, which
	 * the caller treats as terminal.
	 */
	private async initializeWithCredentialRetry(
		sessionId: string,
	): Promise<TelegramClientService> {
		for (let attempt = 0; ; attempt++) {
			try {
				return await TelegramClientService.initialize(sessionId);
			} catch (error) {
				if (
					!TelegramUtils.isCredentialError(error) ||
					attempt >= CREDENTIAL_MAX_RETRIES
				) {
					throw error;
				}
				console.warn(
					`[Watchdog] Credential error on reconnect — retry ${attempt + 1}/${CREDENTIAL_MAX_RETRIES} in ${CREDENTIAL_RETRY_DELAY_MS / 1000}s`,
				);
				await this.sleep(CREDENTIAL_RETRY_DELAY_MS);
			}
		}
	}

	private async resolveSessionInfo(
		sessionId: string,
	): Promise<SessionInfo | null> {
		const rows = await DatabaseClient.getInstance().execute((db) =>
			db
				.select({
					id: telegramSessions.id,
					callback_url: telegramSessions.callback_url,
					telegram_user_id: telegramSessions.telegram_user_id,
				})
				.from(telegramSessions)
				.where(
					and(
						eq(telegramSessions.session_id, sessionId),
						eq(
							telegramSessions.server_name,
							process.env.SERVER_NAME ?? "",
						),
						eq(telegramSessions.status, SessionStatus.ACTIVE),
					),
				)
				.limit(1),
		);
		return rows[0] ?? null;
	}
}
