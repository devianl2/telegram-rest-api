import Fastify, { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { ServerRoute } from "../../src/routes/servers/ServerRoute";
import { DatabaseClient } from "../../src/database/DatabaseClient";
import { TelegramUtils } from "../../src/telegram/TelegramUtils";

describe("GET /server/GetStatistics", () => {
	const originalServerName = process.env.SERVER_NAME;
	const originalApiKey = process.env.APPLICATION_API_KEY;
	let app: FastifyInstance;
	let countCondition: SQL | undefined;

	beforeEach(async () => {
		process.env.SERVER_NAME = "server-a";
		process.env.APPLICATION_API_KEY = "test-key";
		countCondition = undefined;
		const queryBuilder = {
			select: () => queryBuilder,
			from: () => queryBuilder,
			where: (condition: SQL) => {
				countCondition = condition;
				return Promise.resolve([{ count: 3 }]);
			},
		};
		vi.spyOn(DatabaseClient, "getInstance").mockReturnValue({
			execute: (operation: (database: unknown) => unknown) => operation(queryBuilder),
		} as unknown as DatabaseClient);
		app = Fastify();
		await new ServerRoute().register(app);
	});

	afterEach(async () => {
		await app.close();
		vi.restoreAllMocks();
		if (originalServerName === undefined) delete process.env.SERVER_NAME;
		else process.env.SERVER_NAME = originalServerName;
		if (originalApiKey === undefined) delete process.env.APPLICATION_API_KEY;
		else process.env.APPLICATION_API_KEY = originalApiKey;
	});

	it("counts only the active sessions of this server", async () => {
		const response = await app.inject({
			method: "GET",
			url: "/server/GetStatistics",
			headers: { "api-key": "test-key" },
		});

		expect(response.statusCode).toBe(200);
		const query = new PgDialect().sqlToQuery(countCondition!);
		expect(query.sql).toContain('"status" =');
		expect(query.params).toEqual(["active", "server-a"]);
	});
});

describe("POST /server/GetSessions", () => {
	const originalServerName = process.env.SERVER_NAME;
	const originalApiKey = process.env.APPLICATION_API_KEY;
	let app: FastifyInstance;
	let listCondition: SQL | undefined;
	let queryCount: number;

	const storedSessionIds = ["raw-session-id-of-server-a", "raw-session-id-of-server-b"];

	beforeEach(async () => {
		process.env.SERVER_NAME = "server-a";
		process.env.APPLICATION_API_KEY = "test-key";
		listCondition = undefined;
		queryCount = 0;
		const queryBuilder = {
			select: () => queryBuilder,
			from: () => queryBuilder,
			where: (condition: SQL) => {
				listCondition = condition;
				queryCount += 1;
				return Promise.resolve(storedSessionIds.map((sessionId) => ({ sessionId })));
			},
		};
		vi.spyOn(DatabaseClient, "getInstance").mockReturnValue({
			execute: (operation: (database: unknown) => unknown) => operation(queryBuilder),
		} as unknown as DatabaseClient);
		app = Fastify();
		await new ServerRoute().register(app);
	});

	afterEach(async () => {
		await app.close();
		vi.restoreAllMocks();
		if (originalServerName === undefined) delete process.env.SERVER_NAME;
		else process.env.SERVER_NAME = originalServerName;
		if (originalApiKey === undefined) delete process.env.APPLICATION_API_KEY;
		else process.env.APPLICATION_API_KEY = originalApiKey;
	});

	it("queries only the active sessions of this server", async () => {
		const response = await app.inject({
			method: "POST",
			url: "/server/GetSessions",
			headers: { "api-key": "test-key" },
		});

		expect(response.statusCode).toBe(200);
		const query = new PgDialect().sqlToQuery(listCondition!);
		expect(query.sql).toContain('"status" =');
		expect(query.sql).toContain('"server_name" =');
		expect(query.params).toEqual(["server-a", "active"]);
	});

	it("returns 500 without querying when SERVER_NAME is not set", async () => {
		delete process.env.SERVER_NAME;

		const response = await app.inject({
			method: "POST",
			url: "/server/GetSessions",
			headers: { "api-key": "test-key" },
		});

		expect(response.statusCode).toBe(500);
		expect(queryCount).toBe(0);
	});

	it("returns only the hash of each active session", async () => {
		const response = await app.inject({
			method: "POST",
			url: "/server/GetSessions",
			headers: { "api-key": "test-key" },
		});

		expect(response.json().data).toEqual({
			activeSessionHashes: storedSessionIds.map((sessionId) => TelegramUtils.hashSession(sessionId)),
		});
		for (const sessionId of storedSessionIds) expect(response.body).not.toContain(sessionId);
		expect(response.body).not.toContain("sessionId");
	});
});
