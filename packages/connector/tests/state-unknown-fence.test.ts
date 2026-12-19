import { describe, expect, test } from "bun:test";
import { createClient } from "@libsql/client";
import * as bun from "@rolebook/sharing-sqlite/bun";
import { createLibsqlExecutor } from "@rolebook/sharing-sqlite/libsql";
import {
	bunStateUnknownSites,
	libsqlStateUnknownSites,
} from "../../sharing-sqlite/tests/fixtures/state-unknown-sites.mjs";
import { type FenceOutcome, FenceRejectedError, fenceRejection } from "../src/fence.js";

/*
 * The fence's walk on SqliteTransactionStateUnknownError, made by the executor at every site that
 * throws it. The error has no `cause`, so even when a fence hook recorded its rejection, the walk
 * does not take the error for that rejection: the executor sent no ROLLBACK, so the rejection's
 * rollback is unconfirmed, and the receipt is recorded `unknown` rather than `expired` or `refused`.
 */

const sites = (thrown?: unknown) => bunStateUnknownSites(bun, { thrown });

describe("fenceRejection on SqliteTransactionStateUnknownError (bun:sqlite and libSQL)", () => {
	for (const [name, make] of [
		...sites(),
		...libsqlStateUnknownSites({ ...bun, createLibsqlExecutor, createClient }),
	])
		test(`${name}: not the fence's rejection, even when the hooks recorded one`, async () => {
			const { error } = await make();
			expect(error).toBeInstanceOf(bun.SqliteTransactionStateUnknownError);
			for (const reason of ["stale", "closed", "expired", "admission", "database"] as const) {
				const rejected = new FenceRejectedError(reason);
				const seen: FenceOutcome = { revision: undefined, rejected };
				expect(fenceRejection(error, seen)).toBeUndefined();
				expect(fenceRejection(new Error("wrapped", { cause: error }), seen)).toBeUndefined();
				// The same walk does find the rejection through `cause`.
				expect(fenceRejection(new Error("wrapped", { cause: rejected }), seen)).toBe(rejected);
			}
		});

	test("a rejection the callback throws after its statement found the state unreadable is not reported: the error is the state-unknown one, and the walk does not find the rejection", async () => {
		const rejected = new FenceRejectedError("expired");
		const site = sites(rejected).find(([name]) => name.includes("before one of Rolebook's own"));
		if (!site) throw new Error("no before-a-statement site");
		const { error } = await site[1]();
		expect(error).toBeInstanceOf(bun.SqliteTransactionStateUnknownError);
		expect(fenceRejection(error, { revision: undefined, rejected })).toBeUndefined();
	});
});
