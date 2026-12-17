/** The bound tenancy kit contract over a real SQLite world. */
import { expect, test } from "bun:test";
import { defineTenancyContract } from "./tenancy-contract.js";
import { withSqliteWorld } from "./tenancy-fixture.js";

test("the SQLite world reports its library version", () =>
	withSqliteWorld({ mode: "single" }, async (world) => {
		expect(world.engineVersion).toMatch(/^3\.\d+/);
		console.info(`tenancy world: SQLite ${world.engineVersion}`);
	}));

defineTenancyContract("sqlite", withSqliteWorld);
