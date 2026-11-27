import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";

const startedHandlers: { start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> }[] = [];

vi.mock("../../src/telegram/EventHandler", () => ({
	EventHandler: class {
		start = vi.fn().mockResolvedValue(undefined);
		stop = vi.fn();
		constructor() {
			startedHandlers.push(this);
		}
	},
}));

let databaseCalls = 0;

vi.mock("../../src/database/DatabaseClient", () => ({
	DatabaseClient: {
		getInstance: () => ({
			execute: () => {
				databaseCalls += 1;
				return Promise.resolve(
					databaseCalls === 1
						? [{ callback_url: "https://example.com/callback", telegram_user_id: "42" }]
						: { rowCount: 1 },
				);
			},
		}),
	},
}));

vi.mock("../../src/services/SessionCallbackService", () => ({
	SessionCallbackService: { notify: vi.fn().mockResolvedValue(true) },
}));

import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { DatabaseClient } from "../../src/database/DatabaseClient";
import { SessionCallbackService } from "../../src/services/SessionCallbackService";
import { TelegramClientService } from "../../src/telegram/TelegramClientService";
import { messages, telegramSessions, tenantMessageState } from "../../src/database/schema";

describe("TelegramClientService event handler", () => {
	afterEach(() => {
		startedHandlers.length = 0;
		(TelegramClientService as any).eventHandlers.clear();
	});

	it("keeps one handler after the same session is saved twice", () => {
		const client = { getClient: () => ({}) };

		(TelegramClientService as any).startEventHandler("session-1", client, "42");
		(TelegramClientService as any).startEventHandler("session-1", client, "42");

		expect(startedHandlers).toHaveLength(2);
		expect(startedHandlers[0].stop).toHaveBeenCalledTimes(1);
		expect(startedHandlers[1].stop).not.toHaveBeenCalled();
		expect((TelegramClientService as any).eventHandlers.get("session-1")).toBe(
			startedHandlers[1],
		);
	});
});

describe("TelegramClientService.invalidate", () => {
	afterEach(() => {
		vi.useRealTimers();
		databaseCalls = 0;
		(TelegramClientService as any).pool.clear();
	});

	it("finishes when the logout never answers", async () => {
		vi.useFakeTimers();
		const destroy = vi.fn().mockResolvedValue(undefined);
		(TelegramClientService as any).pool.set("session-1", {
			getClient: () => ({ invoke: () => new Promise(() => {}) }),
			destroy,
		});
		const finished = vi.fn();

		void TelegramClientService.invalidate(
			"session-1",
			"receiving_updates_stalled",
		).then(finished);
		await vi.advanceTimersByTimeAsync(9_000);
		expect(finished).not.toHaveBeenCalled();
		expect(destroy).not.toHaveBeenCalled();
		expect(TelegramClientService.isPooled("session-1")).toBe(false);

		await vi.advanceTimersByTimeAsync(2_000);

		expect(destroy).toHaveBeenCalledTimes(1);
		expect(finished).toHaveBeenCalledWith(true);
		expect(TelegramClientService.isPooled("session-1")).toBe(false);
	});

	it("logs one line when the logout is not confirmed", async () => {
		vi.useFakeTimers();
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		(TelegramClientService as any).pool.set("session-1", {
			getClient: () => ({ invoke: () => new Promise(() => {}) }),
			destroy: vi.fn().mockResolvedValue(undefined),
		});
		const finished = vi.fn();

		void TelegramClientService.invalidate(
			"session-1",
			"receiving_updates_stalled",
		).then(finished);
		await vi.advanceTimersByTimeAsync(11_000);

		expect(finished).toHaveBeenCalledWith(true);
		expect(warnSpy).toHaveBeenCalledTimes(1);
		expect(warnSpy).toHaveBeenCalledWith(
			"[Session] Logout not confirmed for user 42: logout timed out",
		);
		warnSpy.mockRestore();
	});

	it("finishes when the client never finishes closing", async () => {
		const destroy = vi.fn().mockReturnValue(new Promise(() => {}));
		(TelegramClientService as any).pool.set("session-1", {
			getClient: () => ({ invoke: vi.fn().mockResolvedValue(true) }),
			destroy,
		});

		await expect(
			TelegramClientService.invalidate("session-1", "unauthorized"),
		).resolves.toBe(true);

		expect(destroy).toHaveBeenCalledTimes(1);
		expect(TelegramClientService.isPooled("session-1")).toBe(false);
	});

	it("logs one line when closing the client fails", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		(TelegramClientService as any).pool.set("session-1", {
			getClient: () => ({ invoke: vi.fn().mockResolvedValue(true) }),
			destroy: vi.fn().mockRejectedValue(new Error("socket gone")),
		});

		await TelegramClientService.invalidate("session-1", "unauthorized");
		await Promise.resolve();

		expect(errorSpy).toHaveBeenCalledTimes(1);
		expect(errorSpy).toHaveBeenCalledWith(
			"[Session] Closing client failed for user 42: socket gone",
		);
		errorSpy.mockRestore();
	});

	it("tells Chat-X the session was removed with the reason it was given", async () => {
		await TelegramClientService.invalidate("session-1", "logout");

		expect(SessionCallbackService.notify).toHaveBeenCalledWith(
			"https://example.com/callback",
			"telegram_session_removed",
			"session-1",
			"42",
			"removed",
			"logout",
		);
	});

	it("logs out and destroys a client that answers", async () => {
		const destroy = vi.fn().mockResolvedValue(undefined);
		const invoke = vi.fn().mockResolvedValue(true);
		(TelegramClientService as any).pool.set("session-1", {
			getClient: () => ({ invoke }),
			destroy,
		});

		await expect(
			TelegramClientService.invalidate("session-1", "unauthorized"),
		).resolves.toBe(true);

		expect(invoke).toHaveBeenCalledTimes(1);
		expect(destroy).toHaveBeenCalledTimes(1);
	});
});

describe("TelegramClientService.findSessionRecord", () => {
	const originalServerName = process.env.SERVER_NAME;

	afterEach(() => {
		vi.restoreAllMocks();
		if (originalServerName === undefined) delete process.env.SERVER_NAME;
		else process.env.SERVER_NAME = originalServerName;
	});

	it("looks the session up only among the rows of this server", async () => {
		process.env.SERVER_NAME = "server-a";
		let condition: SQL | undefined;
		let rowLimit: number | undefined;
		const queryBuilder = {
			select: () => queryBuilder,
			from: () => queryBuilder,
			where: (whereCondition: SQL) => {
				condition = whereCondition;
				return queryBuilder;
			},
			limit: (limitCount: number) => {
				rowLimit = limitCount;
				return Promise.resolve([]);
			},
		};
		vi.spyOn(DatabaseClient, "getInstance").mockReturnValue({
			execute: (operation: (database: unknown) => unknown) => operation(queryBuilder),
		} as unknown as DatabaseClient);

		await TelegramClientService.findSessionRecord("session-1");

		const query = new PgDialect().sqlToQuery(condition!);
		expect(query.sql).toContain('"session_id" = $1');
		expect(query.sql).toContain('"server_name" = $2');
		expect(query.sql).toContain('"status" = $3');
		expect(query.params).toEqual(["session-1", "server-a", "active"]);
		expect(rowLimit).toBe(1);
	});
});

describe("TelegramClientService.invalidate keeps the session row", () => {
	const originalServerName = process.env.SERVER_NAME;
	const SESSION_ROW_ID = 7n;
	const callbackUrl = "https://example.com/callback";

	interface RecordedOperation {
		kind: "update" | "delete" | "notify";
		table?: unknown;
		set?: Record<string, unknown>;
		sql?: string;
		params?: unknown[];
	}

	let operations: RecordedOperation[];
	let returningRowQueue: Record<string, unknown>[][];

	function useRecordingDatabase(): void {
		const dialect = new PgDialect();
		const database = {
			select: () => ({
				from: () => ({
					where: () => ({ limit: () => Promise.resolve([endedSessionRow()]) }),
				}),
			}),
			update: (table: unknown) => ({
				set: (set: Record<string, unknown>) => ({
					where: (condition: SQL) => {
						const query = dialect.sqlToQuery(condition);
						operations.push({ kind: "update", table, set, sql: query.sql, params: query.params });
						return Object.assign(Promise.resolve({ rowCount: 1 }), {
							returning: () => Promise.resolve(returningRowQueue.shift() ?? []),
						});
					},
				}),
			}),
			delete: (table: unknown) => ({
				where: (condition: SQL) => {
					const query = dialect.sqlToQuery(condition);
					operations.push({ kind: "delete", table, sql: query.sql, params: query.params });
					return Promise.resolve({ rowCount: 1 });
				},
			}),
		};
		vi.spyOn(DatabaseClient, "getInstance").mockReturnValue({
			execute: (operation: (database: unknown) => unknown) => operation(database),
		} as unknown as DatabaseClient);
	}

	function endedSessionRow(): Record<string, unknown> {
		return { id: SESSION_ROW_ID, telegram_user_id: "42", callback_url: callbackUrl };
	}

	function poolClient() {
		const invoke = vi.fn().mockResolvedValue(true);
		const destroy = vi.fn().mockResolvedValue(undefined);
		(TelegramClientService as any).pool.set("session-1", {
			getClient: () => ({ invoke }),
			destroy,
		});
		return { invoke, destroy };
	}

	function statusUpdates(status: string) {
		return operations.filter(
			(operation) =>
				operation.kind === "update" &&
				operation.table === telegramSessions &&
				operation.set?.status === status,
		);
	}

	beforeEach(() => {
		process.env.SERVER_NAME = "server-a";
		operations = [];
		returningRowQueue = [[endedSessionRow()]];
		useRecordingDatabase();
		vi.mocked(SessionCallbackService.notify).mockReset();
		vi.mocked(SessionCallbackService.notify).mockImplementation(async () => {
			operations.push({ kind: "notify" });
			return true;
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		(TelegramClientService as any).pool.clear();
		if (originalServerName === undefined) delete process.env.SERVER_NAME;
		else process.env.SERVER_NAME = originalServerName;
	});

	it("marks only the active session of this server as disconnecting with the reason", async () => {
		await TelegramClientService.invalidate("session-1", "SESSION_REVOKED" as never);

		const [firstOperation] = operations;
		expect(firstOperation.kind).toBe("update");
		expect(firstOperation.table).toBe(telegramSessions);
		expect(firstOperation.set).toMatchObject({
			status: "disconnecting",
			disconnect_reason: "SESSION_REVOKED",
		});
		expect(firstOperation.sql).toContain('"session_id" =');
		expect(firstOperation.sql).toContain('"server_name" =');
		expect(firstOperation.sql).toContain('"status" =');
		expect(firstOperation.params).toEqual(["session-1", "server-a", "active"]);
	});

	it("never deletes the session row", async () => {
		poolClient();

		await TelegramClientService.invalidate("session-1", "SESSION_REVOKED" as never);

		expect(
			operations.filter((operation) => operation.kind === "delete" && operation.table === telegramSessions),
		).toHaveLength(0);
	});

	it("deletes the queued messages and the tenant state of the ended session", async () => {
		await TelegramClientService.invalidate("session-1", "SESSION_REVOKED" as never);

		const deletes = operations.filter((operation) => operation.kind === "delete");
		expect(deletes.map((operation) => operation.table)).toEqual(
			expect.arrayContaining([messages, tenantMessageState]),
		);
		for (const deleteOperation of deletes) {
			expect(deleteOperation.params).toEqual([SESSION_ROW_ID]);
		}
	});

	it("logs out once and destroys the client when the session is pooled", async () => {
		const { invoke, destroy } = poolClient();

		await TelegramClientService.invalidate("session-1", "SESSION_REVOKED" as never);

		expect(invoke).toHaveBeenCalledTimes(1);
		expect(destroy).toHaveBeenCalledTimes(1);
		expect(TelegramClientService.isPooled("session-1")).toBe(false);
	});

	it("tries no logout when the session is not pooled but still deletes its queued messages and tells Chat-X", async () => {
		await TelegramClientService.invalidate("session-1", "unreachable" as never);

		expect(operations.some((operation) => operation.kind === "delete")).toBe(true);
		expect(SessionCallbackService.notify).toHaveBeenCalledTimes(1);
	});

	it("writes the database first, then tells Chat-X once, then marks the row disconnected", async () => {
		await TelegramClientService.invalidate("session-1", "SESSION_REVOKED" as never);

		const order = operations.map((operation) =>
			operation.kind === "update" ? `update:${String(operation.set?.status)}` : operation.kind,
		);
		expect(order[0]).toBe("update:disconnecting");
		expect(order.filter((step) => step === "notify")).toHaveLength(1);
		expect(order.indexOf("notify")).toBeGreaterThan(order.lastIndexOf("delete"));
		expect(order.slice(-2)).toEqual(["notify", "update:disconnected"]);
	});

	it("does nothing and answers false when no active session of this server matches", async () => {
		returningRowQueue = [[]];
		const { invoke, destroy } = poolClient();

		await expect(
			TelegramClientService.invalidate("session-1", "SESSION_REVOKED" as never),
		).resolves.toBe(false);

		expect(operations).toHaveLength(1);
		expect(invoke).not.toHaveBeenCalled();
		expect(destroy).not.toHaveBeenCalled();
		expect(SessionCallbackService.notify).not.toHaveBeenCalled();
	});

	it("logs out once and tells Chat-X once when two ends of the same session happen at the same time", async () => {
		returningRowQueue = [[endedSessionRow()], []];
		const { invoke } = poolClient();

		const [firstResult, secondResult] = await Promise.all([
			TelegramClientService.invalidate("session-1", "SESSION_REVOKED" as never),
			TelegramClientService.invalidate("session-1", "logout"),
		]);

		expect([firstResult, secondResult]).toEqual([true, false]);
		expect(invoke).toHaveBeenCalledTimes(1);
		expect(SessionCallbackService.notify).toHaveBeenCalledTimes(1);
	});

	it("leaves the row disconnecting when Chat-X does not accept the callback", async () => {
		vi.mocked(SessionCallbackService.notify).mockResolvedValue(false);

		await expect(
			TelegramClientService.invalidate("session-1", "SESSION_REVOKED" as never),
		).resolves.toBe(true);

		expect(statusUpdates("disconnecting")).toHaveLength(1);
		expect(statusUpdates("disconnected")).toHaveLength(0);
	});

	it.each([
		["logout", "telegram_session_removed"],
		["SESSION_REVOKED", "telegram_session_disconnected"],
		["unreachable", "telegram_session_disconnected"],
	])("sends one %s end as %s and no other lifecycle event", async (reason, expectedEvent) => {
		await TelegramClientService.invalidate("session-1", reason as never);

		expect(SessionCallbackService.notify).toHaveBeenCalledTimes(1);
		expect(vi.mocked(SessionCallbackService.notify).mock.calls[0][1]).toBe(expectedEvent);
		expect(vi.mocked(SessionCallbackService.notify).mock.calls[0][5]).toBe(reason);
	});
});

describe("TelegramClientService.restoreFromDatabase", () => {
	const originalServerName = process.env.SERVER_NAME;

	afterEach(() => {
		vi.restoreAllMocks();
		if (originalServerName === undefined) delete process.env.SERVER_NAME;
		else process.env.SERVER_NAME = originalServerName;
	});

	it("selects only the active rows of this server, so an ended row is never restored", async () => {
		process.env.SERVER_NAME = "server-a";
		let condition: SQL | undefined;
		const queryBuilder = {
			select: () => queryBuilder,
			from: () => queryBuilder,
			where: (whereCondition: SQL) => {
				condition = whereCondition;
				return Promise.resolve([]);
			},
		};
		vi.spyOn(DatabaseClient, "getInstance").mockReturnValue({
			execute: (operation: (database: unknown) => unknown) => operation(queryBuilder),
		} as unknown as DatabaseClient);

		await TelegramClientService.restoreFromDatabase();

		const query = new PgDialect().sqlToQuery(condition!);
		expect(query.sql).toContain('"status" =');
		expect(query.params).toEqual(["active", "server-a"]);
	});
});

describe("TelegramClientService.restoreFromDatabase on startup", () => {
	const originalServerName = process.env.SERVER_NAME;

	afterEach(() => {
		vi.restoreAllMocks();
		(TelegramClientService as any).pool.clear();
		(TelegramClientService as any).eventHandlers.clear();
		startedHandlers.length = 0;
		if (originalServerName === undefined) delete process.env.SERVER_NAME;
		else process.env.SERVER_NAME = originalServerName;
	});

	it("restores healthy active rows and sends no callback", async () => {
		process.env.SERVER_NAME = "server-a";
		vi.mocked(SessionCallbackService.notify).mockClear();
		const queryBuilder = {
			select: () => queryBuilder,
			from: () => queryBuilder,
			where: () =>
				Promise.resolve([
					{ session_id: "session-1", telegram_user_id: "42" },
					{ session_id: "session-2", telegram_user_id: "43" },
				]),
		};
		vi.spyOn(DatabaseClient, "getInstance").mockReturnValue({
			execute: (operation: (database: unknown) => unknown) => operation(queryBuilder),
		} as unknown as DatabaseClient);
		vi.spyOn(TelegramClientService, "initialize").mockResolvedValue({ getClient: () => ({}) } as never);
		vi.spyOn(console, "log").mockImplementation(() => {});

		await TelegramClientService.restoreFromDatabase();

		expect(TelegramClientService.isPooled("session-1")).toBe(true);
		expect(TelegramClientService.isPooled("session-2")).toBe(true);
		expect(SessionCallbackService.notify).not.toHaveBeenCalled();
	});
});

describe("TelegramClientService.notifySessionEnded", () => {
	const statusUpdates: Record<string, unknown>[] = [];
	beforeEach(() => {
		statusUpdates.length = 0;
		vi.mocked(SessionCallbackService.notify).mockReset();
		const database = {
			update: () => ({
				set: (set: Record<string, unknown>) => ({
					where: () => {
						statusUpdates.push(set);
						return Promise.resolve({ rowCount: 1 });
					},
				}),
			}),
		};
		vi.spyOn(DatabaseClient, "getInstance").mockReturnValue({
			execute: (operation: (database: unknown) => unknown) => operation(database),
		} as unknown as DatabaseClient);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("marks the row disconnected once Chat-X accepts the callback", async () => {
		vi.mocked(SessionCallbackService.notify).mockResolvedValue(true);

		await expect(
			TelegramClientService.notifySessionEnded("session-1", "https://example.com/callback", "42", "SESSION_REVOKED"),
		).resolves.toBe(true);

		expect(SessionCallbackService.notify).toHaveBeenCalledWith(
			"https://example.com/callback",
			"telegram_session_disconnected",
			"session-1",
			"42",
			"disconnected",
			"SESSION_REVOKED",
		);
		expect(statusUpdates).toEqual([expect.objectContaining({ status: "disconnected" })]);
	});

	it("replaces the session string with its sha256 hash in the same update that marks the row disconnected", async () => {
		vi.mocked(SessionCallbackService.notify).mockResolvedValue(true);

		await TelegramClientService.notifySessionEnded("session-1", "https://example.com/callback", "42", "SESSION_REVOKED");

		expect(statusUpdates).toEqual([
			{
				status: "disconnected",
				session_id: createHash("sha256").update("session-1", "utf8").digest("hex"),
			},
		]);
	});

	it("leaves the row as it is when Chat-X does not accept the callback", async () => {
		vi.mocked(SessionCallbackService.notify).mockResolvedValue(false);

		await expect(
			TelegramClientService.notifySessionEnded("session-1", "https://example.com/callback", "42", "SESSION_REVOKED"),
		).resolves.toBe(false);

		expect(statusUpdates).toHaveLength(0);
	});
});
