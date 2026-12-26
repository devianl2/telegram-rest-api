import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DrizzleQueryError } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { DatabaseClient } from "../../src/database/DatabaseClient";
import { UpdatePositionStore } from "../../src/telegram/UpdatePositionStore";

describe("UpdatePositionStore.save", () => {
	afterEach(() => vi.restoreAllMocks());

	it("keeps the stored supergroup entries when the client tracks none at the moment", async () => {
		let query: { toSQL(): { sql: string; params: unknown[] } } | undefined;
		vi.spyOn(DatabaseClient, "getInstance").mockReturnValue({
			execute: async (operation: (db: unknown) => unknown) => {
				query = operation(drizzle.mock()) as typeof query;
			},
		} as never);

		await UpdatePositionStore.save("session-1", { pts: 40, qts: 3, date: 5, seq: 2, channels: {} });

		const { sql, params } = query!.toSQL();
		const merged = sql.match(
			/"update_state" = jsonb_set\(\$(\d+)::jsonb, '\{channels\}', coalesce\("telegram_sessions"\."update_state"->'channels', '\{\}'::jsonb\) \|\| \$(\d+)::jsonb\)/,
		);
		expect(merged).not.toBeNull();
		expect(JSON.parse(params[Number(merged![1]) - 1] as string)).toEqual({
			pts: 40,
			qts: 3,
			date: 5,
			seq: 2,
			channels: {},
		});
		expect(params[Number(merged![2]) - 1]).toBe("{}");
	});
});

describe("UpdatePositionStore errors", () => {
	const sessionString = "1BQANOTEuMTA4LjU2LjE2NwG7secretAuthKey";

	afterEach(() => vi.restoreAllMocks());

	it.each([
		["load", () => UpdatePositionStore.load(sessionString)],
		["save", () => UpdatePositionStore.save(sessionString, { pts: 40, qts: 3, date: 5, seq: 2, channels: {} })],
	])("of a failed %s name the database problem without the session string", async (_name, run) => {
		vi.spyOn(DatabaseClient, "getInstance").mockReturnValue({
			execute: async () => {
				throw new DrizzleQueryError(
					'select "update_state" from "telegram_sessions" where "session_id" = $1',
					[sessionString],
					new Error("connect ECONNREFUSED 10.0.0.1:5432"),
				);
			},
		} as never);

		const error = await run().then(
			() => undefined,
			(rejection: unknown) => rejection,
		);

		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain("connect ECONNREFUSED");
		expect(inspect(error, { depth: 8 })).not.toContain(sessionString);
	});
});
