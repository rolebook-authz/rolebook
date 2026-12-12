/**
 * Merge case 17, handwritten-postgres: a hand-written PostgreSQL list against an independent
 * reference, on a real PostgreSQL 18 server. Gated by `postgres-gate.ts`; CI sets
 * ROLEBOOK_REQUIRE_POSTGRES=1. Each comparison runs in its own fresh schema over three sessions
 * (`fresh-schema.ts`, whose resource handling has its own tests in `fresh-schema.test.ts`).
 */
import { describe, expect, test } from "bun:test";
import type { Client } from "pg";
import { compareAuthorizedList, type QueryReport } from "../src/index.js";
import { inFreshSchema, withClient } from "./fresh-schema.js";
import { type HandwrittenOptions, handwrittenDocuments } from "./postgres-candidate.js";
import { postgresRequired, postgresTestUrl } from "./postgres-gate.js";
import { POSTGRES_TENANT_A_KEYS, postgresDocumentOracle } from "./reference.js";

/**
 * tenant, doc, project_id, owner_id. Tenant `b` reuses two keys and has one key of its own.
 * `doc-Z` and `doc-a` are keys whose relative order changes with collation: byte order puts
 * `doc-Z` first, a linguistic collation puts `doc-a` first. With pages of two they fall on
 * different pages.
 */
const SEED: readonly (readonly [string, string, string, string | null])[] = [
	["a", "doc-01", "p-1", "u-1"],
	["a", "doc-02", "p-1", "u-2"],
	["a", "doc-03", "p-2", "u-1"],
	["a", "doc-05", "p-2", "u-1"],
	["a", "doc-07", "p-1", null],
	["a", "doc-a", "p-1", "u-1"],
	["a", "doc-Z", "p-2", "u-1"],
	// colliding key with the opposite owner: allowed-looking only in tenant b
	["b", "doc-02", "p-9", "u-1"],
	// colliding key with the opposite owner: allowed only in tenant a
	["b", "doc-03", "p-9", "u-2"],
	// foreign-only key, owned by the actor
	["b", "doc-04", "p-9", "u-1"],
];

/** A deterministic ICU collation that orders `doc-a` before `doc-Z`, unlike byte order. */
const LINGUISTIC = 'pg_catalog."und-x-icu"';

/** Checks the server is PostgreSQL 18, then creates and fills the documents table. */
async function seedDocuments(admin: Client, schema: string, linguistic = false) {
	const version = await admin.query<{ server_version_num: string }>("SHOW server_version_num");
	const major = Math.floor(Number(version.rows[0]?.server_version_num) / 10_000);
	if (major !== 18) throw new Error(`handwritten-postgres requires PostgreSQL 18, not ${major}`);
	const collate = linguistic ? ` COLLATE ${LINGUISTIC}` : "";
	await admin.query(
		`CREATE TABLE "${schema}".documents (
			tenant text NOT NULL,
			doc text${collate} NOT NULL,
			project_id text NOT NULL,
			owner_id text,
			PRIMARY KEY (tenant, doc)
		)`,
	);
	for (const [tenant, doc, project, owner] of SEED)
		await admin.query(
			`INSERT INTO "${schema}".documents (tenant, doc, project_id, owner_id) VALUES ($1, $2, $3, $4)`,
			[tenant, doc, project, owner],
		);
}

type Variant = Pick<HandwrittenOptions, "tenantClause" | "collateC">;

/** Runs one comparison of the hand-written list, in the given variant, in a fresh schema. */
function compareInFreshSchema(
	url: string,
	variant: Variant,
	linguistic = false,
): Promise<QueryReport> {
	return inFreshSchema(url, async (admin, schema, reference, candidate) => {
		await seedDocuments(admin, schema, linguistic);
		const oracle = postgresDocumentOracle(
			async (text, values) => (await reference.query(text, [...values])).rows,
			schema,
		);
		// The candidate's inputs are its own literals, not the reference's.
		const list = handwrittenDocuments(candidate, {
			schema,
			tenant: "a",
			actor: "u-1",
			...variant,
		});
		return compareAuthorizedList({ oracle, candidate: list, size: 2, maxPages: 10 });
	});
}

function linguisticAvailable(url: string): Promise<boolean> {
	return withClient(url, async (probe) => {
		const found = await probe.query(
			`SELECT 1 FROM pg_catalog.pg_collation
			 WHERE collname = 'und-x-icu' AND collnamespace = 'pg_catalog'::regnamespace
			   AND collprovider = 'i'`,
		);
		return found.rows.length === 1;
	});
}

const suite = postgresTestUrl ? describe : describe.skip;

suite("handwritten-postgres (merge case 17)", () => {
	const url = postgresTestUrl as string;

	test("the reference enumerates tenant a literally, in key byte order", () => {
		expect<string[]>([...POSTGRES_TENANT_A_KEYS]).toEqual(
			SEED.filter((row) => row[0] === "a")
				.map((row) => row[1])
				.sort(),
		);
		// Byte order, not a linguistic collation: upper-case Z (0x5A) precedes lower-case a (0x61).
		expect(POSTGRES_TENANT_A_KEYS.slice(-2)).toEqual(["doc-Z", "doc-a"]);
	});

	test("the correct hand-written list passes", async () => {
		expect(await compareInFreshSchema(url, { tenantClause: true })).toEqual({
			passed: true,
			findings: [],
		});
	});

	test("without its tenant clause the list reports UNEXPECTED_KEY and TOTAL", async () => {
		const report = await compareInFreshSchema(url, { tenantClause: false });
		expect(report.passed).toBe(false);
		expect(report.findings).toEqual([
			{ code: "UNEXPECTED_KEY", operation: "page", key: "doc-02" },
			{ code: "UNEXPECTED_KEY", operation: "page", key: "doc-04" },
			{ code: "TOTAL", operation: "count" },
			// First exact page: right shape, a foreign key in it, a wrong total.
			{ code: "UNEXPECTED_KEY", operation: "pageWithTotal", key: "doc-02" },
			{ code: "TOTAL", operation: "pageWithTotal" },
			// Second exact page: the same, with the foreign-only key.
			{ code: "UNEXPECTED_KEY", operation: "pageWithTotal", key: "doc-04" },
			{ code: "TOTAL", operation: "pageWithTotal" },
			// Third exact page: two keys where the reference has one left, which ends the traversal.
			{ code: "TOTAL", operation: "pageWithTotal" },
			{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
		]);
	});

	test("with a linguistic key collation, only the explicit byte-order clauses pass", async () => {
		if (!(await linguisticAvailable(url))) {
			if (postgresRequired)
				throw new Error(
					`ROLEBOOK_REQUIRE_POSTGRES is set but the server has no ICU collation ${LINGUISTIC}, ` +
						"so the collation variants of merge case 17 cannot run.",
				);
			console.warn(
				`\n! SKIPPING the collation variants of handwritten-postgres: no ICU collation ${LINGUISTIC}.\n`,
			);
			return;
		}
		const run = (seek: boolean, order: boolean) =>
			compareInFreshSchema(url, { tenantClause: true, collateC: { seek, order } }, true);

		// The tenant's visible keys are 01, 03, 05, Z, a in byte order and 01, 03, 05, a, Z in the
		// column's collation. Explicit C on both the seek and the order: byte order throughout.
		expect(await run(true, true)).toEqual({ passed: true, findings: [] });
		// Byte-order pages, linguistic seek: after `doc-Z` nothing is greater, so `doc-a` is lost.
		expect(await run(false, true)).toEqual({
			passed: false,
			findings: [
				{ code: "MISSING_KEY", operation: "page", key: "doc-a" },
				{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
			],
		});
		// Linguistic pages, byte seek: after `doc-a` nothing is byte-greater, so `doc-Z` is lost.
		expect(await run(true, false)).toEqual({
			passed: false,
			findings: [
				{ code: "MISSING_KEY", operation: "page", key: "doc-Z" },
				{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
			],
		});
		// Linguistic throughout: every key arrives once, and `doc-Z` arrives after `doc-a`.
		expect(await run(false, false)).toEqual({
			passed: false,
			findings: [
				{ code: "ORDER", operation: "page", key: "doc-Z" },
				{ code: "ORDER", operation: "pageWithTotal", key: "doc-Z" },
			],
		});
	});
});
