import Fastify, { FastifyInstance } from "fastify";
import type { Api } from "teleproto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { AuthRoute } from "../../src/routes/auth/AuthRoute";
import { DatabaseClient } from "../../src/database/DatabaseClient";
import { TelegramClientService } from "../../src/telegram/TelegramClientService";
import { telegramSessions } from "../../src/database/schema";

describe("auth routes that look a session up by its session string", () => {
	const originalServerName = process.env.SERVER_NAME;
	let app: FastifyInstance;
	let updateCondition: SQL | undefined;

	beforeEach(async () => {
		process.env.SERVER_NAME = "server-a";
		updateCondition = undefined;
		vi.spyOn(DatabaseClient, "getInstance").mockReturnValue({
			execute: (operation: (database: unknown) => unknown) =>
				operation({
					update: () => ({
						set: () => ({
							where: (condition: SQL) => {
								updateCondition = condition;
								return Promise.resolve({ rowCount: 1 });
							},
						}),
					}),
				}),
		} as unknown as DatabaseClient);
		app = Fastify();
		await new AuthRoute().register(app);
	});

	afterEach(async () => {
		await app.close();
		vi.restoreAllMocks();
		if (originalServerName === undefined) delete process.env.SERVER_NAME;
		else process.env.SERVER_NAME = originalServerName;
	});

	it("updates the callback url only of an active session of this server", async () => {
		const response = await app.inject({
			method: "POST",
			url: "/auth/UpdateSession",
			payload: { sessionId: "session-1", callbackUrl: "https://example.com/callback" },
		});

		expect(response.statusCode).toBe(200);
		const query = new PgDialect().sqlToQuery(updateCondition!);
		expect(query.sql).toContain('"status" =');
		expect(query.params).toEqual(["session-1", "server-a", "active"]);
	});

	it("ends a session the user disconnects through invalidate with the logout reason", async () => {
		const invalidate = vi.spyOn(TelegramClientService, "invalidate").mockResolvedValue(true);

		const response = await app.inject({
			method: "POST",
			url: "/auth/LogOut",
			payload: { sessionId: "session-1" },
		});

		expect(response.statusCode).toBe(200);
		expect(invalidate).toHaveBeenCalledTimes(1);
		expect(invalidate).toHaveBeenCalledWith("session-1", "logout", { trigger: "logout" });
	});

	it("answers 404 when the session to log out is not an active session of this server", async () => {
		vi.spyOn(TelegramClientService, "invalidate").mockResolvedValue(false);

		const response = await app.inject({
			method: "POST",
			url: "/auth/LogOut",
			payload: { sessionId: "session-1" },
		});

		expect(response.statusCode).toBe(404);
	});
});

describe("saving a session after a login", () => {
	const originalServerName = process.env.SERVER_NAME;
	let operations: { kind: "delete" | "insert"; table: unknown; sql?: string; params?: unknown[] }[];

	beforeEach(() => {
		process.env.SERVER_NAME = "server-a";
		operations = [];
		const dialect = new PgDialect();
		const database = {
			delete: (table: unknown) => ({
				where: (condition: SQL) => {
					const query = dialect.sqlToQuery(condition);
					operations.push({ kind: "delete", table, sql: query.sql, params: query.params });
					return Promise.resolve({ rowCount: 1 });
				},
			}),
			insert: (table: unknown) => ({
				values: () => {
					operations.push({ kind: "insert", table });
					return Promise.resolve({ rowCount: 1 });
				},
			}),
		};
		vi.spyOn(DatabaseClient, "getInstance").mockReturnValue({
			execute: (operation: (database: unknown) => unknown) => operation(database),
		} as unknown as DatabaseClient);
		vi.spyOn(TelegramClientService, "initialize").mockResolvedValue({} as never);
		vi.spyOn(TelegramClientService, "addToPool").mockImplementation(() => {});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		if (originalServerName === undefined) delete process.env.SERVER_NAME;
		else process.env.SERVER_NAME = originalServerName;
	});

	function saveSession(): Promise<unknown> {
		const authClient = {
			getSession: () => "new-session",
			getClient: () => ({}),
			destroy: vi.fn().mockResolvedValue(undefined),
		};
		const user = { id: 42, username: "alice", accessHash: undefined, photo: undefined } as unknown as Api.User;
		return (
			new AuthRoute() as unknown as {
				saveSession: (client: unknown, user: Api.User, callbackUrl: string) => Promise<unknown>;
			}
		).saveSession(authClient, user, "https://example.com/callback");
	}

	it("deletes the ended rows of the same account on this server before it inserts the new row", async () => {
		await saveSession();

		expect(operations.map((operation) => operation.kind)).toEqual(["delete", "insert"]);
		expect(operations[0].table).toBe(telegramSessions);
		expect(operations[1].table).toBe(telegramSessions);
	});

	it("matches only disconnected rows of this account on this server, never an active or disconnecting row, another server or another account", async () => {
		await saveSession();

		const [deleteOperation] = operations;
		expect(deleteOperation.kind).toBe("delete");
		expect(deleteOperation.sql).toContain('"telegram_user_id" = $1');
		expect(deleteOperation.sql).toContain('"server_name" = $2');
		expect(deleteOperation.sql).toContain('"status" = $3');
		expect(deleteOperation.params).toEqual(["42", "server-a", "disconnected"]);
	});
});
