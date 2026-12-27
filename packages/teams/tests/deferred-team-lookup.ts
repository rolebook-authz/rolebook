import { expect, test } from "bun:test";
import type { TeamRegistry } from "../src/index.js";
import { tenantA, tenantB } from "./support.js";

type TeamIdRow = { readonly team_id?: unknown };

/** An executor whose answer waits for `resolve()`, so a test can act while a lookup is pending. */
export class DeferredExecutor {
	readonly calls: { readonly sql: string; readonly values: readonly unknown[] }[] = [];
	readonly #answer = Promise.withResolvers<{ rows: TeamIdRow[]; rowCount: number }>();

	resolve(...rows: TeamIdRow[]): void {
		this.#answer.resolve({ rows, rowCount: rows.length });
	}

	async query<TRow>(
		sql: string,
		values: readonly unknown[] = [],
	): Promise<{ rows: TRow[]; rowCount: number }> {
		this.calls.push({ sql, values });
		return (await this.#answer.promise) as { rows: TRow[]; rowCount: number };
	}

	async transaction(): Promise<never> {
		throw new Error("a team lookup opens no transaction");
	}
}

/** `teamExists()` answers for the team and tenant it was called with, whatever its input becomes. */
export function deferredTeamLookupContract(
	createDirectory: (executor: DeferredExecutor) => TeamRegistry,
): void {
	/** Starts a lookup of `design`, then points every part of its input at `marketing`. */
	function lookUpThenMutate() {
		const executor = new DeferredExecutor();
		const team = { type: "team", id: "design" };
		const input = { tenantId: tenantA, team };
		const answer = createDirectory(executor).teamExists(input);
		team.id = "marketing";
		team.type = "user";
		input.team = { type: "team", id: "marketing" };
		input.tenantId = tenantB;
		return { executor, answer };
	}

	test("teamExists finds the team it was asked for after its input changes", async () => {
		const { executor, answer } = lookUpThenMutate();
		executor.resolve({ team_id: "design" });
		expect(await answer).toBe(true);
		expect(executor.calls.map((call) => call.values)).toEqual([[tenantA, "design"]]);
	});

	test("teamExists refuses a row for the team its input was changed to", async () => {
		const { executor, answer } = lookUpThenMutate();
		executor.resolve({ team_id: "marketing" });
		expect(await answer).toBe(false);
		expect(executor.calls.map((call) => call.values)).toEqual([[tenantA, "design"]]);
	});

	test("teamExists accepts only the exact ID string", async () => {
		for (const team_id of [7, "007", " 7", null, undefined]) {
			const executor = new DeferredExecutor();
			executor.resolve({ team_id });
			const team = { type: "team", id: "7" };
			expect(await createDirectory(executor).teamExists({ tenantId: tenantA, team })).toBe(false);
		}
	});

	test("teamExists issues no query for another subject type", async () => {
		const executor = new DeferredExecutor();
		executor.resolve({ team_id: "design" });
		const team = { type: "user", id: "design" };
		expect(await createDirectory(executor).teamExists({ tenantId: tenantA, team })).toBe(false);
		expect(executor.calls).toEqual([]);
	});
}
