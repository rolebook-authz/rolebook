import { afterAll, describe, expect, test } from "bun:test";
import type { ResourceRef } from "@rolebook/core";
import {
	AccessListingUnavailableError,
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	generateListingCursorKey,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import {
	createConsistentPageRunner,
	membershipBridgeV1,
} from "@rolebook/sharing/internal/transaction-runtime";
import { Pool, type PoolClient } from "pg";
import { getPostgresAdapterAuthority } from "../../src/adapter.js";
import {
	capturePostgresPageIdentity,
	postgresPageBackend,
	postgresPageQuery,
} from "../../src/consistent-page.js";
import {
	type CreatePostgresSharingAdapterOptions,
	createPostgresSharingAdapter,
	type PostgresResourceDescriptor,
} from "../../src/index.js";
import { claimStorage, registerStorageClaim } from "../../src/inherited-flat-refusal.js";
import { withBoundSerializableRetry } from "../../src/membership-bridge.js";
import { createPgExecutor } from "../../src/pg-executor.js";
import type { ParameterizedSqlExecutor, SqlValue } from "../../src/sql.js";
import { createAdapterContext, type PostgresAdapterContext } from "../../src/statements.js";
import { postgresTestUrl } from "../postgres-gate.js";
import { countingPoolSource, trustedTable } from "./expiry-control.js";
import {
	FLAT_ACTOR,
	FLAT_CREATED_AT,
	FLAT_MEMBER_ROLES,
	FLAT_OWNERSHIP_ROLE,
	FLAT_POLICY,
	FLAT_TEAM,
	FLAT_TENANT,
	type FlatSeed,
	flatAllIds,
	flatDescriptor,
	flatId,
	seedFlat,
} from "./flat.js";
import {
	isOrderedCandidateEligible,
	type KeyScan,
	listOrderedCandidatesInTransaction,
	type OrderedCandidateProof,
	type OrderedCandidateRelations,
	type OrderedIndexProof,
	type OrderedIndexSlot,
	type OrderedProofRow,
	orderedCandidateSql,
	orderedProofAccepts,
	orderedProofSql,
	proveOrderedCandidatePlan,
	representableTextIdSql,
	validOrderedCandidateRelations,
} from "./ordered-candidates.js";

/*
 * The unpublished ordered per-principal candidate scan (`ordered-candidates.ts` beside this file)
 * against the legacy union, over the GS flat fixture. Every listing goes through the test-only
 * wrapper, which calls the production candidate read and swaps the statement text. The page cases
 * replace only that read; hydration, evaluation and sealing are production's.
 *
 * Run it on a C-order PostgreSQL 18 database, where the proof is accepted, and on one of any other
 * order, where every proved request must fall back to the unchanged legacy statement:
 *   ROLEBOOK_REQUIRE_POSTGRES=1 bun test packages/sharing-postgres/tests/baseline/ordered-principal.test.ts --timeout 120000
 */

const CASE_TIMEOUT = 120_000;
const TEST_RELATIONS: OrderedCandidateRelations = Object.freeze({
	application: "16385",
	owner: "16386",
	member: "16387",
});
const PROVED: OrderedCandidateProof = Object.freeze({
	accepted: true,
	relations: TEST_RELATIONS,
});
const PRINCIPALS: readonly ResourceRef[] = [FLAT_ACTOR, FLAT_TEAM];

type ListInput = Parameters<typeof listOrderedCandidatesInTransaction>[1];
type Executor = Pick<ParameterizedSqlExecutor, "query">;

const listInput = (overrides: Partial<ListInput> = {}): ListInput => ({
	tenantId: FLAT_TENANT,
	principals: PRINCIPALS,
	includeAllTenantResources: false,
	resourceIds: [],
	limit: 25,
	...overrides,
});

/** The legacy union as it was before the ordered scan existed, written out. */
function legacyUnionSql(schema: string): string {
	const owner = `"project_rolebook_owner"`;
	const pair = (alias: string) =>
		`(${alias}.subject_type, ${alias}.subject_id) IN (SELECT principal.subject_type, principal.subject_id FROM unnest(CAST($3 AS text[]), CAST($4 AS text[])) AS principal(subject_type, subject_id))`;
	return `SELECT resource_id FROM (
  SELECT resource_id FROM ${owner} AS ownership WHERE tenant_id = $1 AND ${pair("ownership")}
  UNION
  SELECT resource_id FROM "project_rolebook_member" AS membership WHERE tenant_id = $1 AND ${pair("membership")} AND (CAST($7 AS text[]) IS NULL OR membership.role = ANY(CAST($7 AS text[])))
  UNION
  SELECT "id" AS resource_id FROM "${schema}"."project" AS hinted WHERE "tenant_id" = $1 AND "id" = ANY(CAST($5 AS text[])) AND EXISTS (SELECT 1 FROM ${owner} AS ownership WHERE ownership.tenant_id = $1 AND ownership.resource_id = hinted."id")
) candidates WHERE (CAST($2 AS text) IS NULL OR resource_id > CAST($2 AS text)) AND ${representableTextIdSql("resource_id")} ORDER BY resource_id ASC LIMIT $6`;
}

/** The legacy tenant-wide statement, written out. */
function legacyTenantSql(schema: string): string {
	return `SELECT "id" AS resource_id FROM "${schema}"."project" AS candidate WHERE "tenant_id" = $1 AND (CAST($2 AS text) IS NULL OR "id" > CAST($2 AS text)) AND ${representableTextIdSql('"id"')} AND EXISTS (SELECT 1 FROM "project_rolebook_owner" AS ownership WHERE ownership.tenant_id = $1 AND ownership.resource_id = candidate."id") ORDER BY "id" ASC LIMIT $3`;
}

const orderedSqlFor = (
	context: Pick<
		PostgresAdapterContext,
		"resourceTable" | "tenantColumn" | "idColumn" | "ownerTable" | "memberTable"
	>,
	relations: OrderedCandidateRelations,
) =>
	orderedCandidateSql({
		resourceTable: context.resourceTable,
		tenantColumn: context.tenantColumn,
		idColumn: context.idColumn,
		ownerTable: context.ownerTable,
		memberTable: context.memberTable,
		relations,
	});

interface Statement {
	readonly sql: string;
	readonly values: readonly SqlValue[];
	readonly rows: number;
}

/** Record every statement sent through `query`, unchanged. */
function recording(query: Executor["query"]) {
	const statements: Statement[] = [];
	const sql = {
		async query(text: string, values: readonly SqlValue[] = []) {
			const result = await query(text, values);
			statements.push({ sql: text, values, rows: result.rows.length });
			return result;
		},
		async transaction() {
			throw new Error("the candidate read opened a transaction");
		},
	} as unknown as ParameterizedSqlExecutor;
	return { sql, statements };
}

const empty = () => recording(async () => ({ rows: [], rowCount: 0 }));

/** `context.sql` always throws: the candidate read must use the executor it was given. */
function contextFor(
	schema: string,
	overrides: Partial<CreatePostgresSharingAdapterOptions> = {},
): PostgresAdapterContext {
	const refuse = async () => {
		throw new Error("the candidate read used context.sql");
	};
	return createAdapterContext({
		executor: { query: refuse, transaction: refuse },
		resource: flatDescriptor(schema),
		lockEligibleSubjects: async () => true,
		...overrides,
	});
}

const slot = (
	position: number,
	attname: string,
	overrides: Partial<OrderedIndexSlot> = {},
): OrderedIndexSlot => ({
	position,
	attname,
	opclass_schema: "pg_catalog",
	opclass_name: "text_ops",
	opclass_default: true,
	indoption: 0,
	indcollation: 100,
	attcollation: 100,
	...overrides,
});

const index = (
	names: readonly string[],
	overrides: Partial<OrderedIndexProof> = {},
): OrderedIndexProof => ({
	amname: "btree",
	natts: names.length,
	nkeyatts: names.length,
	flags: true,
	slots: names.map((name, position) => slot(position, name)),
	...overrides,
});

const SUBJECT_KEYS = ["tenant_id", "subject_type", "subject_id", "resource_id"];
const PRIMARY = {
	owner: ["tenant_id", "resource_id"],
	member: ["tenant_id", "resource_id", "subject_type", "subject_id"],
} as const;

function proofRow(role: "application" | "owner" | "member"): OrderedProofRow {
	const sharing = role !== "application";
	return {
		role,
		column_name: sharing ? "resource_id" : "id",
		relkind: "r",
		rel_has_subclass: false,
		reloid: role === "application" ? "16385" : role === "owner" ? "16386" : "16387",
		is_text_type: true,
		attcollation: "100",
		provider: "d",
		deterministic: true,
		coll_collate: null,
		coll_locale: null,
		db_collate: "C",
		db_provider: "c",
		db_locale: null,
		primary_key_columns: sharing ? PRIMARY[role].toSorted() : ["id", "tenant_id"],
		primary_key: index(sharing ? PRIMARY[role] : ["tenant_id", "id"]),
		subject_index: sharing ? index(SUBJECT_KEYS) : null,
	};
}

const proofRows = () => [proofRow("application"), proofRow("owner"), proofRow("member")];

/** The accepted rows with `overrides` applied to one role, or to every row. */
function changed(
	role: "application" | "owner" | "member" | "every",
	overrides: Record<string, unknown>,
): OrderedProofRow[] {
	return proofRows().map((row) =>
		role === "every" || row.role === role ? ({ ...row, ...overrides } as OrderedProofRow) : row,
	);
}

/** The keys of `role`'s index with one slot replaced. */
function withSlot(
	names: readonly string[],
	position: number,
	overrides: Partial<OrderedIndexSlot>,
): OrderedIndexProof {
	return index(names, {
		slots: names.map((name, i) => slot(i, name, i === position ? overrides : {})),
	});
}

describe("ordered candidate proof", () => {
	test("accepts deterministic byte order from every provider that has one", () => {
		expect(orderedProofAccepts(proofRows())).toBe(true);
		expect(orderedProofAccepts(proofRows().reverse())).toBe(true);
		for (const collation of [
			{ provider: "c", coll_collate: "C" },
			{ provider: "c", coll_collate: "POSIX" },
			{ provider: "b", coll_locale: "C" },
			{ provider: "d", db_provider: "c", db_collate: "POSIX" },
			{ provider: "d", db_provider: "b", db_collate: "en_US.UTF-8", db_locale: "C" },
			{ attcollation: 100 },
			{ attcollation: 100n },
		])
			expect(orderedProofAccepts(changed("every", collation))).toBe(true);
		// An index with more keys after the four, or with included columns, stores the same order.
		const wider = index([...SUBJECT_KEYS, "role"], { natts: 6 });
		expect(orderedProofAccepts(changed("member", { subject_index: wider }))).toBe(true);
		// One explicit byte-order collation beside database defaults stays compatible; all three sharing it also passes.
		const explicitMember = proofRows().map((row) =>
			row.role === "member"
				? ({
						...row,
						provider: "c",
						coll_collate: "C",
						attcollation: "950",
						primary_key: index(PRIMARY.member, {
							slots: PRIMARY.member.map((name, i) =>
								slot(
									i,
									name,
									name === "resource_id" ? { indcollation: 950, attcollation: 950 } : {},
								),
							),
						}),
						subject_index: index(SUBJECT_KEYS, {
							slots: SUBJECT_KEYS.map((name, i) =>
								slot(
									i,
									name,
									name === "resource_id" ? { indcollation: 950, attcollation: 950 } : {},
								),
							),
						}),
					} as OrderedProofRow)
				: row,
		);
		expect(orderedProofAccepts(explicitMember)).toBe(true);
		const sharedExplicit = proofRows().map((row) => {
			const sharing = row.role === "owner" || row.role === "member";
			const names: readonly string[] =
				row.role === "owner" || row.role === "member" ? PRIMARY[row.role] : ["tenant_id", "id"];
			return {
				...row,
				provider: "c",
				coll_collate: "C",
				attcollation: "950",
				primary_key: index(names, {
					slots: names.map((name, i) =>
						slot(
							i,
							name,
							name === "resource_id" || (!sharing && name === "id")
								? { indcollation: 950, attcollation: 950 }
								: {},
						),
					),
				}),
				subject_index: sharing
					? index(SUBJECT_KEYS, {
							slots: SUBJECT_KEYS.map((name, i) =>
								slot(
									i,
									name,
									name === "resource_id" ? { indcollation: 950, attcollation: 950 } : {},
								),
							),
						})
					: null,
			} as OrderedProofRow;
		});
		expect(orderedProofAccepts(sharedExplicit)).toBe(true);
	});

	test("refuses non-regular, inheriting, non-text, malformed-oid, and mixed-collation rows", () => {
		for (const attcollation of [4_294_967_295, 4_294_967_295n, "4294967295"]) {
			expect(
				orderedProofAccepts(
					changed("application", {
						attcollation,
						primary_key: null,
						primary_key_columns: null,
					}),
				),
			).toBe(true);
			expect(
				orderedProofAccepts(
					changed("application", {
						attcollation,
						primary_key: index(["tenant_id", "id"], {
							slots: [
								slot(0, "tenant_id"),
								slot(1, "id", {
									indcollation: 4_294_967_295,
									attcollation: 4_294_967_295,
								}),
							],
						}),
					}),
				),
			).toBe(true);
		}
		expect(
			orderedProofAccepts(changed("application", { primary_key: null, primary_key_columns: null })),
		).toBe(true);
		expect(
			orderedProofAccepts(
				changed("application", {
					primary_key_columns: ["pk_id"],
					primary_key: index(["pk_id"], {
						slots: [
							slot(0, "pk_id", {
								opclass_name: "int8_ops",
								indcollation: 0,
								attcollation: 0,
							}),
						],
					}),
				}),
			),
		).toBe(true);
		for (const badApp of [
			{ primary_key: undefined },
			{ primary_key: { flags: true } as never },
			{ primary_key: null, primary_key_columns: ["id", "tenant_id"] },
			{ primary_key_columns: null },
			{ primary_key_columns: ["other"] },
			{ subject_index: index(SUBJECT_KEYS) },
			{ primary_key: index(["tenant_id", "id"], { flags: false }) },
			{
				primary_key: index(["tenant_id", "id"], {
					slots: [slot(0, "tenant_id"), slot(1, "id", { indcollation: 950, attcollation: 950 })],
				}),
			},
			{
				attcollation: "950",
				provider: "c",
				coll_collate: "C",
				primary_key: index(["tenant_id", "id"], {
					slots: [slot(0, "tenant_id"), slot(1, "id", { indcollation: 100, attcollation: 100 })],
				}),
			},
		])
			expect(orderedProofAccepts(changed("application", badApp))).toBe(false);
		for (const role of ["application", "owner", "member"] as const) {
			for (const relkind of ["p", "v", "f", null])
				expect(orderedProofAccepts(changed(role, { relkind }))).toBe(false);
			for (const rel_has_subclass of [true, null])
				expect(orderedProofAccepts(changed(role, { rel_has_subclass }))).toBe(false);
			for (const reloid of ["", "0", "4294967296", 0, -1, null, undefined, Number.NaN])
				expect(orderedProofAccepts(changed(role, { reloid }))).toBe(false);
			for (const is_text_type of [false, null])
				expect(orderedProofAccepts(changed(role, { is_text_type }))).toBe(false);
			for (const attcollation of [
				"",
				"0",
				"0100",
				"4294967296",
				4_294_967_296,
				4_294_967_296n,
				"99999999999",
				0n,
				-1n,
				null,
				undefined,
				Number.NaN,
				-1,
			])
				expect(orderedProofAccepts(changed(role, { attcollation }))).toBe(false);
		}
		const withExplicit = (
			role: "application" | "owner" | "member",
			provider: "c" | "b",
			locale: string,
			oid: string,
		): Partial<OrderedProofRow> => {
			const sharing = role !== "application";
			const names = sharing ? PRIMARY[role] : ["tenant_id", "id"];
			const oidNum = Number(oid);
			return {
				provider,
				coll_collate: provider === "c" ? locale : null,
				coll_locale: provider === "b" ? locale : null,
				attcollation: oid,
				primary_key: index(names, {
					slots: names.map((name, i) =>
						slot(
							i,
							name,
							name === "resource_id" || (!sharing && name === "id")
								? { indcollation: oidNum, attcollation: oidNum }
								: {},
						),
					),
				}),
				subject_index: sharing
					? index(SUBJECT_KEYS, {
							slots: SUBJECT_KEYS.map((name, i) =>
								slot(
									i,
									name,
									name === "resource_id" ? { indcollation: oidNum, attcollation: oidNum } : {},
								),
							),
						})
					: null,
			};
		};
		const mixedOwnerMember = proofRows().map((row) =>
			row.role === "owner"
				? ({ ...row, ...withExplicit("owner", "c", "C", "950") } as OrderedProofRow)
				: row.role === "member"
					? ({ ...row, ...withExplicit("member", "c", "POSIX", "951") } as OrderedProofRow)
					: row,
		);
		expect(orderedProofAccepts(mixedOwnerMember)).toBe(false);
		const mixedApp = proofRows().map((row) =>
			row.role === "application"
				? ({ ...row, ...withExplicit("application", "c", "POSIX", "951") } as OrderedProofRow)
				: ({
						...row,
						...withExplicit(row.role as "owner" | "member", "c", "C", "950"),
					} as OrderedProofRow),
		);
		expect(orderedProofAccepts(mixedApp)).toBe(false);
		const mixedBuiltin = proofRows().map((row) =>
			row.role === "owner"
				? ({ ...row, ...withExplicit("owner", "c", "C", "950") } as OrderedProofRow)
				: row.role === "member"
					? ({ ...row, ...withExplicit("member", "b", "C", "952") } as OrderedProofRow)
					: row,
		);
		expect(orderedProofAccepts(mixedBuiltin)).toBe(false);
		const sqlText = orderedProofSql(contextFor("app"));
		for (const fn of [
			"to_regclass",
			"to_jsonb",
			"jsonb_build_object",
			"jsonb_agg",
			"generate_series",
			"jsonb_to_recordset",
			"current_database",
			"count",
			"pg_get_indexdef",
			"pg_typeof",
			"pg_collation_for",
		]) {
			const unqualified = sqlText.match(new RegExp(`(?<!pg_catalog\\.)\\b${fn}\\s*\\(`, "g"));
			expect([fn, unqualified]).toEqual([fn, null]);
		}
		expect(sqlText.includes("to_regcollation")).toBe(false);
		expect(sqlText.match(/(?<!pg_catalog\.)COLLATE\s+"C"/g)).toBe(null);
		expect(sqlText.includes(`_rb_rel."tenant_id"`)).toBe(true);
		expect(sqlText.includes(`_rb_rel."id"`)).toBe(true);
		expect(sqlText.includes(`_rb_rel."role"`)).toBe(true);
		const candidateSqlText = orderedSqlFor(contextFor("app"), TEST_RELATIONS);
		for (const fn of ["to_regclass", "cardinality"]) {
			const unqualified = candidateSqlText.match(
				new RegExp(`(?<!pg_catalog\\.)\\b${fn}\\s*\\(`, "g"),
			);
			expect([fn, unqualified]).toEqual([fn, null]);
		}
		expect(candidateSqlText.includes("pg_typeof")).toBe(false);
		expect(candidateSqlText.includes("IS TRUE AS ok")).toBe(true);
		expect(candidateSqlText.includes("(SELECT ok FROM proof) IS TRUE")).toBe(true);
		expect(candidateSqlText.includes("WHERE (SELECT ok FROM proof) IS NOT TRUE")).toBe(true);
		expect(candidateSqlText.trimEnd().endsWith("ORDER BY resource_id ASC")).toBe(true);
		for (const badRelations of [
			{ application: "0", owner: "16386", member: "16387" },
			{ application: "16385", owner: "4294967296", member: "16387" },
			{ application: "16385", owner: "16386", member: "" },
			Object.create(TEST_RELATIONS) as OrderedCandidateRelations,
		])
			expect(() => orderedSqlFor(contextFor("app"), badRelations)).toThrow(TypeError);
	});

	test("refuses inherited, accessor, non-enumerable, and sparse prototype-backed proof evidence", () => {
		const [app, owner, member] = proofRows() as [OrderedProofRow, OrderedProofRow, OrderedProofRow];
		const protoApp = Object.assign(
			Object.create({ provider: "c", coll_collate: "C" }),
			app,
		) as Record<string, unknown>;
		delete protoApp.provider;
		delete protoApp.coll_collate;
		expect(orderedProofAccepts([protoApp as OrderedProofRow, owner, member])).toBe(false);

		const protoIndexOwner = {
			...owner,
			primary_key: Object.assign(Object.create({ amname: "btree" }), owner.primary_key),
		};
		delete (protoIndexOwner.primary_key as Record<string, unknown>).amname;
		expect(orderedProofAccepts([app, protoIndexOwner as OrderedProofRow, member])).toBe(false);

		const protoSlot = Object.assign(
			Object.create({ opclass_schema: "pg_catalog" }),
			owner.subject_index?.slots[0],
		) as Record<string, unknown>;
		delete protoSlot.opclass_schema;
		const protoSlotOwner = {
			...owner,
			subject_index: index(SUBJECT_KEYS, {
				slots: [
					protoSlot as unknown as OrderedIndexSlot,
					...(owner.subject_index?.slots.slice(1) ?? []),
				],
			}),
		};
		expect(orderedProofAccepts([app, protoSlotOwner, member])).toBe(false);

		const getterApp = { ...app } as Record<string, unknown>;
		Object.defineProperty(getterApp, "provider", {
			get: () => "c",
			enumerable: true,
			configurable: true,
		});
		expect(orderedProofAccepts([getterApp as OrderedProofRow, owner, member])).toBe(false);

		const nonEnumApp = { ...app } as Record<string, unknown>;
		Object.defineProperty(nonEnumApp, "provider", {
			value: "d",
			enumerable: false,
			configurable: true,
		});
		expect(orderedProofAccepts([nonEnumApp as OrderedProofRow, owner, member])).toBe(false);

		const sparseRows = [app, owner] as OrderedProofRow[];
		sparseRows.length = 3;
		Object.setPrototypeOf(sparseRows, Object.assign(Object.create(Array.prototype), { 2: member }));
		expect(orderedProofAccepts(sparseRows)).toBe(false);

		const sparseSlots = owner.subject_index?.slots.slice(0, 3) ?? [];
		sparseSlots.length = 4;
		Object.setPrototypeOf(
			sparseSlots,
			Object.assign(Object.create(Array.prototype), { 3: owner.subject_index?.slots[3] }),
		);
		expect(
			orderedProofAccepts([
				app,
				{ ...owner, subject_index: index(SUBJECT_KEYS, { slots: sparseSlots }) },
				member,
			]),
		).toBe(false);

		const sparseCols = ["resource_id"] as string[];
		sparseCols.length = 2;
		Object.setPrototypeOf(
			sparseCols,
			Object.assign(Object.create(Array.prototype), { 1: "tenant_id" }),
		);
		expect(orderedProofAccepts([app, { ...owner, primary_key_columns: sparseCols }, member])).toBe(
			false,
		);

		try {
			Object.defineProperty(Object.prototype, "value", {
				value: "resource_id",
				configurable: true,
				writable: true,
			});
			const accessorCols = ["placeholder", "tenant_id"];
			Object.defineProperty(accessorCols, 0, {
				get: () => "ignored",
				enumerable: true,
				configurable: true,
			});
			expect(
				orderedProofAccepts([app, { ...owner, primary_key_columns: accessorCols }, member]),
			).toBe(false);
		} finally {
			delete (Object.prototype as Record<string, unknown>).value;
		}

		try {
			Object.defineProperty(Object.prototype, "value", {
				value: true,
				configurable: true,
				writable: true,
			});
			const accessorProof = { relations: TEST_RELATIONS } as Record<string, unknown>;
			Object.defineProperty(accessorProof, "accepted", {
				get: () => false,
				enumerable: true,
				configurable: true,
			});
			expect(
				validOrderedCandidateRelations(accessorProof as unknown as OrderedCandidateProof),
			).toBe(null);
		} finally {
			delete (Object.prototype as Record<string, unknown>).value;
		}

		expect(orderedProofAccepts(new Proxy(proofRows(), {}))).toBe(false);
		expect(orderedProofAccepts([new Proxy(app, {}), owner, member])).toBe(false);
		expect(
			orderedProofAccepts([
				app,
				{
					...owner,
					primary_key: owner.primary_key ? new Proxy(owner.primary_key, {}) : null,
				},
				member,
			]),
		).toBe(false);
		expect(
			orderedProofAccepts([
				app,
				{
					...owner,
					subject_index: owner.subject_index
						? {
								...owner.subject_index,
								slots: new Proxy(owner.subject_index.slots, {}),
							}
						: null,
				},
				member,
			]),
		).toBe(false);
		expect(validOrderedCandidateRelations(new Proxy(PROVED, {}))).toBe(null);
		expect(
			validOrderedCandidateRelations({
				accepted: true,
				relations: new Proxy(TEST_RELATIONS, {}),
			}),
		).toBe(null);
		expect(() => orderedSqlFor(contextFor("app"), new Proxy(TEST_RELATIONS, {}))).toThrow(
			TypeError,
		);

		const revoke = <T extends object>(target: T): T => {
			const pair = Proxy.revocable(target, {});
			pair.revoke();
			return pair.proxy;
		};
		expect(orderedProofAccepts(revoke(proofRows()))).toBe(false);
		expect(orderedProofAccepts([revoke(app), owner, member])).toBe(false);
		expect(
			orderedProofAccepts([
				app,
				{
					...owner,
					primary_key: owner.primary_key ? revoke(owner.primary_key) : null,
				},
				member,
			]),
		).toBe(false);
		expect(
			orderedProofAccepts([
				app,
				{
					...owner,
					subject_index: owner.subject_index
						? {
								...owner.subject_index,
								slots: revoke(owner.subject_index.slots),
							}
						: null,
				},
				member,
			]),
		).toBe(false);
		expect(
			orderedProofAccepts([
				app,
				{
					...owner,
					primary_key_columns: owner.primary_key_columns
						? revoke([...owner.primary_key_columns])
						: null,
				},
				member,
			]),
		).toBe(false);
		expect(validOrderedCandidateRelations(revoke(PROVED))).toBe(null);
		expect(
			validOrderedCandidateRelations({
				accepted: true,
				relations: revoke(TEST_RELATIONS),
			}),
		).toBe(null);
		expect(() => orderedSqlFor(contextFor("app"), revoke(TEST_RELATIONS))).toThrow(
			"orderedCandidateSql requires valid 32-bit relation OIDs",
		);
	});

	const collations: Record<string, Record<string, unknown>> = {
		"ICU column": { provider: "i", coll_locale: "en-US" },
		"ICU column named C": { provider: "i", coll_locale: "C" },
		"ICU database": { db_provider: "i", db_locale: "en-US" },
		"built-in C.UTF-8 column": { provider: "b", coll_locale: "C.UTF-8" },
		"built-in C.UTF-8 database": { db_provider: "b", db_locale: "C.UTF-8" },
		"libc language column": { provider: "c", coll_collate: "en_US.UTF-8" },
		"libc language database": { db_collate: "en_US.UTF-8" },
		"libc C.UTF-8 database": { db_collate: "C.UTF-8" },
		"non-deterministic": { deterministic: false },
		"unknown determinism": { deterministic: null },
		"unknown provider": { provider: "x" },
		"missing provider": { provider: null },
		"missing database provider": { db_provider: null },
		"missing database collation": { db_collate: null },
		"missing column collation": { provider: "c", coll_collate: null },
	};
	for (const [name, overrides] of Object.entries(collations))
		test(`refuses a collation: ${name}`, () => {
			for (const role of ["application", "owner", "member"] as const)
				expect(orderedProofAccepts(changed(role, overrides))).toBe(false);
		});

	test("refuses missing, repeated or malformed rows", () => {
		const [application, owner, member] = proofRows() as [
			OrderedProofRow,
			OrderedProofRow,
			OrderedProofRow,
		];
		for (const rows of [
			[],
			[application, owner],
			[owner, member],
			[application, owner, owner],
			[owner, member, member],
			[application, owner, member, member],
			[application, owner, { ...member, role: "other" }],
			[application, owner, null],
			[application, owner, {}],
		])
			expect(orderedProofAccepts(rows as OrderedProofRow[])).toBe(false);
		expect(orderedProofAccepts(undefined as never)).toBe(false);
		for (const column_name of ["", null, undefined])
			expect(orderedProofAccepts(changed("application", { column_name }))).toBe(false);
		for (const role of ["owner", "member"] as const)
			expect(orderedProofAccepts(changed(role, { column_name: "id" }))).toBe(false);
	});

	for (const role of ["owner", "member"] as const) {
		const primary = PRIMARY[role];
		const cases: Record<string, readonly [readonly string[], number]> = {
			primary_key: [primary, 1],
			subject_index: [SUBJECT_KEYS, 3],
		};
		for (const [evidence, [names, resourceSlot]] of Object.entries(cases))
			test(`refuses the ${role} ${evidence} unless every key slot is plain and ascending`, () => {
				const slots: Record<string, Partial<OrderedIndexSlot>> = {
					"DESC NULLS LAST": { indoption: 1 },
					"DESC NULLS FIRST": { indoption: 3 },
					"NULLS FIRST": { indoption: 2 },
					"another operator class": { opclass_name: "text_pattern_ops", opclass_default: false },
					"a default class of that name": { opclass_name: "text_pattern_ops" },
					"a class from another schema": { opclass_schema: "app" },
					"a non-default class": { opclass_default: false },
					"another index collation": { indcollation: 950 },
					"an expression key": { attname: null, attcollation: null },
					"another column": { attname: "created_by_id" },
					"another position": { position: 9 },
					"missing collations": { indcollation: null as never, attcollation: null },
				};
				for (const [name, overrides] of Object.entries(slots))
					for (let position = 0; position < names.length; position += 1)
						expect([
							name,
							orderedProofAccepts(
								changed(role, { [evidence]: withSlot(names, position, overrides) }),
							),
						]).toEqual([name, false]);
				// The index must hold the collation the column row was judged by.
				expect(
					orderedProofAccepts(
						changed(role, {
							[evidence]: withSlot(names, resourceSlot, { indcollation: 950, attcollation: 950 }),
						}),
					),
				).toBe(false);
				// Non-resource_id slots must still carry a valid 32-bit unsigned PostgreSQL OID.
				expect(
					orderedProofAccepts(
						changed(role, {
							[evidence]: withSlot(names, 0, {
								indcollation: 4_294_967_295,
								attcollation: 4_294_967_295,
							}),
						}),
					),
				).toBe(true);
				for (const oid of [4_294_967_296, 0, -1, 1.5, Number.NaN])
					expect([
						oid,
						orderedProofAccepts(
							changed(role, {
								[evidence]: withSlot(names, 0, { indcollation: oid, attcollation: oid }),
							}),
						),
					]).toEqual([oid, false]);
				const reversed = names.toReversed();
				for (const value of [
					null,
					undefined,
					"{}",
					{},
					index(reversed),
					index(names.slice(0, -1)),
					index(names, { amname: "hash" }),
					index(names, { flags: false }),
					index(names, { flags: null as never }),
					index(names, { slots: null as never }),
					index(names, { slots: [] }),
					index(names, { nkeyatts: names.length - 1 }),
					index(names, { natts: names.length - 1 }),
					index(names, { natts: String(names.length) as never }),
					index(names, { natts: names.length + 0.5 }),
					index(names, { natts: Number.POSITIVE_INFINITY }),
					index(names, { nkeyatts: String(names.length) as never }),
				])
					expect(orderedProofAccepts(changed(role, { [evidence]: value }))).toBe(false);
				if (evidence === "subject_index") {
					const widerKeys = [...SUBJECT_KEYS, "role"];
					const sparseSlots = widerKeys.map((name, i) => slot(i, name));
					delete sparseSlots[4];
					for (const badWider of [
						withSlot(widerKeys, 4, { indcollation: -1, attcollation: -1 }),
						withSlot(widerKeys, 4, { attname: "" }),
						index(widerKeys, { slots: sparseSlots }),
					])
						expect(orderedProofAccepts(changed(role, { subject_index: badWider }))).toBe(false);
				}
			});

		test(`refuses a ${role} primary key with other columns`, () => {
			for (const primary_key_columns of [
				null,
				[],
				[...primary],
				primary.slice(1),
				[...primary, "z"],
			])
				expect(orderedProofAccepts(changed(role, { primary_key_columns }))).toBe(false);
			expect(orderedProofAccepts(changed(role, { primary_key: index([...primary, "role"]) }))).toBe(
				false,
			);
			expect(
				orderedProofAccepts(
					changed(role, { primary_key: index(primary, { natts: primary.length + 1 }) }),
				),
			).toBe(false);
		});
	}

	test("binds the four relations, and a driver error propagates", async () => {
		const context = contextFor("app");
		const { sql, statements } = empty();
		expect(await proveOrderedCandidatePlan(sql, context)).toEqual({ accepted: false });
		expect(statements).toEqual([
			{
				sql: orderedProofSql(context),
				values: [`"app"."project"`, "id", `"project_rolebook_owner"`, `"project_rolebook_member"`],
				rows: 0,
			},
		]);
		const failure = new Error("connection lost");
		await expect(
			proveOrderedCandidatePlan(
				{
					query: async () => {
						throw failure;
					},
				},
				context,
			),
		).rejects.toBe(failure);
	});
});

describe("ordered candidate eligibility", () => {
	const context = contextFor("app");
	const orderedAppSql = orderedSqlFor(context, TEST_RELATIONS);
	const legacy = legacyUnionSql("app");
	const run = async (
		input: ListInput,
		proof: OrderedCandidateProof | undefined,
		{ keys, on = context }: { keys?: KeyScan; on?: PostgresAdapterContext } = {},
	) => {
		const { sql, statements } = empty();
		await listOrderedCandidatesInTransaction(on, input, keys, true, sql, proof);
		return statements;
	};
	const binds = (overrides: Record<number, SqlValue> = {}) =>
		[FLAT_TENANT, null, ["user", "team"], ["alice", "eng"], [], 26, null].map(
			(value, i) => overrides[i] ?? value,
		);

	test("a proved plain scan sends the ordered statement with the legacy binds", async () => {
		const input = listInput({ cursor: "proj_1", limit: 2, memberRoles: ["viewer"] });
		const expected = binds({ 1: "proj_1", 5: 3, 6: ["viewer"] });
		expect((await run(input, PROVED)).at(-1)).toEqual({
			sql: orderedAppSql,
			values: expected,
			rows: 0,
		});
		expect((await run(input, undefined)).at(-1)).toEqual({
			sql: legacy,
			values: expected,
			rows: 0,
		});
	});

	test("without an accepted proof and valid relations the legacy statement and binds are unchanged", async () => {
		const getterProof = {} as OrderedCandidateProof;
		Object.defineProperty(getterProof, "accepted", { get: () => true, enumerable: true });
		Object.defineProperty(getterProof, "relations", {
			value: TEST_RELATIONS,
			enumerable: true,
		});
		const getterRelations = {} as OrderedCandidateRelations;
		Object.defineProperty(getterRelations, "application", {
			get: () => "16385",
			enumerable: true,
		});
		Object.defineProperty(getterRelations, "owner", { value: "16386", enumerable: true });
		Object.defineProperty(getterRelations, "member", { value: "16387", enumerable: true });
		const revokedProofPair = Proxy.revocable(PROVED, {});
		revokedProofPair.revoke();
		const revokedRelationsPair = Proxy.revocable(TEST_RELATIONS, {});
		revokedRelationsPair.revoke();
		for (const proof of [
			undefined,
			{ accepted: false },
			{ accepted: 1 } as never,
			{ accepted: true },
			{ accepted: true, relations: { application: "0", owner: "16386", member: "16387" } },
			{ accepted: true, relations: { application: "16385", owner: "4294967296", member: "16387" } },
			Object.create(PROVED) as OrderedCandidateProof,
			{ accepted: true, relations: Object.create(TEST_RELATIONS) as OrderedCandidateRelations },
			getterProof,
			{ accepted: true, relations: getterRelations },
			revokedProofPair.proxy,
			{ accepted: true, relations: revokedRelationsPair.proxy },
		])
			expect((await run(listInput(), proof)).at(-1)).toEqual({
				sql: legacy,
				values: binds(),
				rows: 0,
			});
	});

	test("a null sentinel row falls back to the legacy statement with the same binds", async () => {
		const { sql, statements } = recording(async (text) => {
			if (text === orderedAppSql) return { rows: [{ resource_id: null }], rowCount: 1 } as never;
			if (text === legacy) return { rows: [{ resource_id: "proj_1" }], rowCount: 1 } as never;
			return { rows: [], rowCount: 0 } as never;
		});
		const page = await listOrderedCandidatesInTransaction(
			context,
			listInput(),
			undefined,
			true,
			sql,
			PROVED,
		);
		expect(page).toEqual({
			candidates: [{ resourceId: "proj_1", cursor: "proj_1" }],
			exhausted: true,
		});
		expect(statements.slice(-2)).toEqual([
			{ sql: orderedAppSql, values: binds(), rows: 1 },
			{ sql: legacy, values: binds(), rows: 1 },
		]);
	});

	test("hints, tenant-wide and key scans ignore a proof", async () => {
		expect((await run(listInput({ resourceIds: ["proj_7"] }), PROVED)).at(-1)).toEqual({
			sql: legacy,
			values: binds({ 4: ["proj_7"] }),
			rows: 0,
		});
		// A hint its column rejects is dropped from the binds, but the request still carried one.
		expect((await run(listInput({ resourceIds: ["bad\u0000id"] }), PROVED)).at(-1)).toEqual({
			sql: legacy,
			values: binds(),
			rows: 0,
		});
		expect((await run(listInput({ includeAllTenantResources: true }), PROVED)).at(-1)).toEqual({
			sql: legacyTenantSql("app"),
			values: [FLAT_TENANT, null, 26],
			rows: 0,
		});
		const scan = { evaluatedAt: FLAT_CREATED_AT, progress: {} };
		expect(
			(await run(listInput(), PROVED, { keys: { ...scan, selection: undefined } })).at(-1),
		).toEqual({ sql: legacy, values: binds(), rows: 0 });
		const selected: KeyScan = { ...scan, selection: { directMembershipOnly: true } as never };
		const proved = await run(listInput(), PROVED, {
			keys: selected,
			on: { ...context, sql: empty().sql },
		});
		const plain = await run(listInput(), undefined, {
			keys: selected,
			on: { ...context, sql: empty().sql },
		});
		expect(proved).toEqual(plain);
		expect(proved.some(({ sql }) => sql === orderedAppSql)).toBe(false);
	});

	test("a hint that arrives while principals expand keeps the legacy statement", async () => {
		const resourceIds: string[] = [];
		const { sql, statements } = recording(async () => {
			// The first statement is the expansion's graph check, before the hints are captured.
			if (resourceIds.length === 0) resourceIds.push("proj_7");
			return { rows: [], rowCount: 0 };
		});
		await listOrderedCandidatesInTransaction(
			context,
			listInput({ resourceIds }),
			undefined,
			true,
			sql,
			PROVED,
		);
		expect(statements.length).toBeGreaterThan(1);
		expect(statements.at(-1)).toEqual({ sql: legacy, values: binds({ 4: ["proj_7"] }), rows: 0 });
		expect(statements.some((statement) => statement.sql === orderedAppSql)).toBe(false);
	});

	test("principals expanded through a team graph ignore a proof", async () => {
		const on = contextFor("app", {
			groupGraph: {
				teamType: "team",
				identityStability: "ids_never_reused",
				directory: {
					readDirectTeams: async () => [],
					readEndpoint: async () => null,
				} as never,
			},
		});
		const statements = await run(listInput({ principals: [FLAT_ACTOR] }), PROVED, { on });
		expect(statements.at(-1)).toEqual({
			sql: legacy,
			values: binds({ 2: ["user"], 3: ["alice"] }),
			rows: 0,
		});
	});

	test("each excluded route is ineligible on its own", () => {
		const eligible = (
			overrides: Partial<ListInput> = {},
			{
				on = context,
				keys,
				inherited = false,
				expanded = false,
			}: {
				on?: PostgresAdapterContext;
				keys?: KeyScan;
				inherited?: boolean;
				expanded?: boolean;
			} = {},
		) => isOrderedCandidateEligible(on, listInput(overrides), keys, inherited, expanded);
		expect(eligible()).toBe(true);
		expect(eligible({ memberRoles: [], cursor: "proj_1" })).toBe(true);
		expect(eligible({ includeAllTenantResources: true })).toBe(false);
		expect(eligible({ resourceIds: ["proj_1"] })).toBe(false);
		expect(eligible({ hierarchy: {} as never })).toBe(false);
		expect(eligible({}, { inherited: true })).toBe(false);
		expect(eligible({}, { expanded: true })).toBe(false);
		expect(
			eligible({}, { keys: { selection: undefined, evaluatedAt: FLAT_CREATED_AT, progress: {} } }),
		).toBe(false);
		expect(eligible({}, { on: { ...context, resourceSqlType: "uuid" } })).toBe(false);
		const inheriting = contextFor("app");
		registerStorageClaim(
			inheriting.options,
			{},
			{ resourceTable: "project", sharingTablePrefix: "project" },
		);
		claimStorage(inheriting.options, "inheriting");
		expect(eligible({}, { on: inheriting })).toBe(false);
	});
});

const server = postgresTestUrl ? describe : describe.skip;

/** How a listing's page session reads its candidates. `each-batch` is the rejected design. */
type Plan = "legacy" | "ordered" | "each-batch";

interface Decoder {
	readonly target: string;
	failures: number;
}

const open = new Set<() => Promise<void>>();
afterAll(async () => {
	await Promise.all([...open].map((dispose) => dispose()));
}, CASE_TIMEOUT);

async function prepare(extraGroups = 0, expiredPrefix = true) {
	const schema = `rbop_${crypto.randomUUID().replaceAll("-", "")}`;
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 4,
		idleTimeoutMillis: 1_000,
		connectionTimeoutMillis: 10_000,
		options: `-c search_path=${schema}`,
	});
	const dispose = async () => {
		if (!open.delete(dispose)) return;
		try {
			await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
		} finally {
			await pool.end();
		}
	};
	open.add(dispose);
	const seed: FlatSeed = await seedFlat(pool, { schema, expiredPrefix, extraGroups });
	const context = contextFor(schema);
	const { accepted } = await proveOrderedCandidatePlan(poolExecutor(pool), context);
	const counter = countingPoolSource(pool);
	const executor = createPgExecutor(counter.source);
	const cursorKey = generateListingCursorKey();
	const identity: TenantIdentityAdapter = {
		async resolvePrincipal(input) {
			return (await seed.projection.identity.resolvePrincipalInTransaction({ executor, ...input }))
				.principal;
		},
		async matchesInvitationRecipient() {
			return false;
		},
	};
	/** A listing for alice whose page session reads candidates by `plan`. */
	const listing = (plan: Plan, decoder?: Decoder) => {
		const resource: PostgresResourceDescriptor = {
			...seed.descriptor,
			resourceFromRow(row) {
				if (decoder && row.id === decoder.target) {
					decoder.failures += 1;
					throw new Error("injected decoder failure");
				}
				return seed.descriptor.resourceFromRow(row);
			},
		};
		const options: CreatePostgresSharingAdapterOptions = {
			executor,
			resource,
			lockEligibleSubjects: seed.projection.lockEligibleSubjects,
			pageIdentity: { source: identity, resolver: seed.projection.identity },
		};
		const adapter = createPostgresSharingAdapter(options);
		const ran = { ordered: 0, legacy: 0 };
		const own = createAdapterContext(options);
		const backend = postgresPageBackend(own, capturePostgresPageIdentity(options.pageIdentity));
		const runConsistentPage = createConsistentPageRunner({
			...backend,
			open(input, deadline) {
				const session = backend.open(input, deadline);
				let sql: ParameterizedSqlExecutor | undefined;
				let proof: OrderedCandidateProof | undefined;
				let orderedSql: string | undefined;
				return {
					...session,
					bindPage(page) {
						const release = session.bindPage?.(page);
						const { query } = postgresPageQuery(page, own);
						sql = {
							query: (text: string, values?: readonly SqlValue[]) => {
								if (orderedSql !== undefined && text === orderedSql) ran.ordered += 1;
								if (text === legacyUnionSql(schema)) ran.legacy += 1;
								return query(text, values);
							},
						} as ParameterizedSqlExecutor;
						return () => release?.();
					},
					async listCandidates(request) {
						if (!sql) throw new Error("the page was not bound");
						if (plan === "each-batch" || (plan === "ordered" && !proof)) {
							proof = await proveOrderedCandidatePlan(sql, own);
							orderedSql = proof.relations ? orderedSqlFor(own, proof.relations) : undefined;
						}
						return listOrderedCandidatesInTransaction(
							{ ...own, sql: contextFor(schema).sql },
							request,
							undefined,
							true,
							sql,
							proof,
						);
					},
				};
			},
		});
		const tenant = createSharing({
			definition: defineSharing({
				policy: FLAT_POLICY,
				resources: {
					project: {
						memberRoles: FLAT_MEMBER_ROLES,
						ownershipRole: FLAT_OWNERSHIP_ROLE,
						actions: { read: "project:read", manage: "project:manage" },
						management: {
							members: "project:manage",
							invitations: "project:manage",
							ownership: "project:manage",
						},
						adapter: { ...adapter, runConsistentPage },
					},
				},
			}),
			identity,
			invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
			listingCursorKey: cursorKey,
		}).forTenant({ tenantId: FLAT_TENANT, actor: FLAT_ACTOR });
		return {
			ran,
			page: (limit: number, cursor?: string) =>
				tenant.listAccessible({
					type: "project",
					action: "read",
					limit,
					...(cursor === undefined ? {} : { cursor }),
				}),
		};
	};
	return { schema, pool, seed, context, accepted, counter, listing, dispose };
}

/** The fixture's adapter with a membership kit attached, so production accepts only its own transaction. */
function boundContext(fixture: Pick<Fixture, "pool" | "schema">): PostgresAdapterContext {
	const refuse = async () => {
		throw new Error("no identity is resolved here");
	};
	const executor = createPgExecutor(fixture.pool);
	const resource = { ...flatDescriptor(fixture.schema) };
	const identity = { resolvePrincipal: refuse, matchesInvitationRecipient: refuse };
	const pageIdentity = {
		source: identity,
		resolver: { resolveQueryPrincipalInTransaction: refuse },
	};
	const fence = async () => true as const;
	const adapter = createPostgresSharingAdapter({
		executor,
		resource,
		pageIdentity,
		lockEligibleSubjects: fence,
	});
	membershipBridgeV1.attachAdapter(adapter, {
		protocol: membershipBridgeV1.protocol,
		dialect: "postgres",
		executor,
		context: resource,
		pageIdentity,
		identity,
		fence,
		kitToken: membershipBridgeV1.createKitToken(),
		dispatch: { begin: () => undefined },
	});
	return getPostgresAdapterAuthority(adapter);
}

type Fixture = Awaited<ReturnType<typeof prepare>>;
type Listing = ReturnType<Fixture["listing"]>;

const poolExecutor = (client: Pool | PoolClient): Executor =>
	({
		query: async (text: string, values: readonly SqlValue[] = []) => {
			const result = await client.query(text, [...values]);
			return { rows: result.rows, rowCount: result.rowCount ?? 0 };
		},
	}) as Executor;

/** Run in one transaction that is always rolled back. */
async function rolledBack<T>(
	fixture: Fixture,
	run: (client: PoolClient, sql: Executor) => Promise<T>,
): Promise<T> {
	const client = await fixture.pool.connect();
	try {
		await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
		return await run(client, poolExecutor(client));
	} finally {
		await client.query("ROLLBACK");
		client.release();
	}
}

/** Follow continuations until exhaustion or `atLeast` grants, taking request `i` from `next(i)`. */
async function walk(next: (request: number) => Listing, limit: number, atLeast = Infinity) {
	const ids: string[] = [];
	let cursor: string | undefined;
	for (let requests = 1; requests <= 500; requests += 1) {
		const page = await next(requests - 1).page(limit, cursor);
		ids.push(...page.resources.map((entry) => entry.resource.id));
		if (page.exhausted || ids.length >= atLeast) return { ids, requests };
		if (page.nextCursor === undefined) throw new Error("a continuation is missing");
		cursor = page.nextCursor;
	}
	throw new Error("the walk did not end");
}

/** Whether alice or eng reaches row `n` under a role filter, from the fixture's layout alone. */
function reachable(roles: readonly string[] | undefined, n: number): boolean {
	const owned = n >= 3001 && n <= 5000;
	return owned || roles === undefined || roles.includes("viewer");
}

server("ordered candidates on PostgreSQL", () => {
	let shared: Promise<Fixture> | undefined;
	const main = () => {
		shared ??= prepare();
		return shared;
	};

	test(
		"the proof follows the database's order and names no ordered plan elsewhere",
		async () => {
			const fixture = await main();
			const row = (
				await fixture.pool.query<{ encoding: string; provider: string; locale: string }>(
					`SELECT current_setting('server_encoding') AS encoding, to_jsonb(d) ->> 'datlocprovider' AS provider,
  COALESCE(to_jsonb(d) ->> 'datlocale', to_jsonb(d) ->> 'daticulocale', d.datcollate) AS locale
FROM pg_catalog.pg_database d WHERE d.datname = current_database()`,
				)
			).rows[0];
			console.log(`ORDERED_ENVIRONMENT ${JSON.stringify({ ...row, accepted: fixture.accepted })}`);
			expect(row?.encoding).toBe("UTF8");
			expect(fixture.accepted).toBe(
				(row?.provider === "c" || row?.provider === "b") &&
					(row.locale === "C" || row.locale === "POSIX"),
			);
		},
		CASE_TIMEOUT,
	);

	test(
		"the catalog proof rejects inheritance, custom search_path functions, mixed collations, and non-text IDs",
		async () => {
			const fixture = await main();
			const s = fixture.schema;
			await rolledBack(fixture, async (client, own) => {
				// 1. Legacy table inheritance breaks per-principal uniqueness.
				await client.query(
					`CREATE TABLE "${s}"."owner_child" () INHERITS (${trustedTable(s, "project_rolebook_owner")})`,
				);
				expect(await proveOrderedCandidatePlan(own, fixture.context)).toEqual({ accepted: false });
			});
			await rolledBack(fixture, async (client, own) => {
				// 1b. Qualified privilege probes fail with 42703 if member.role is missing instead of correlating to outer k.role.
				await client.query(
					`ALTER TABLE ${trustedTable(s, "project_rolebook_member")} RENAME COLUMN "role" TO "member_role"`,
				);
				await expect(proveOrderedCandidatePlan(own, fixture.context)).rejects.toMatchObject({
					code: "42703",
				});
			});
			await rolledBack(fixture, async (client, own) => {
				// 1c. Qualified privilege probes fail with 42703 if an application tenant column named "role" is missing.
				await client.query(
					`CREATE TABLE "${s}"."no_role_project" (id text COLLATE "C" NOT NULL, PRIMARY KEY (id))`,
				);
				const noRoleCtx: PostgresAdapterContext = {
					...fixture.context,
					resourceTable: trustedTable(s, "no_role_project"),
					tenantColumn: `"role"`,
				};
				await expect(proveOrderedCandidatePlan(own, noRoleCtx)).rejects.toMatchObject({
					code: "42703",
				});
			});
			await rolledBack(fixture, async (client, own) => {
				// 2. Custom functions ahead of pg_catalog on search_path cannot alter the proof.
				const shadow = `${s}_shadow`;
				await client.query(`CREATE SCHEMA "${shadow}"`);
				await client.query(
					`CREATE FUNCTION "${shadow}".to_jsonb(pg_catalog.pg_database) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$ SELECT '{"datlocprovider":"b","datlocale":"C"}'::jsonb $$`,
				);
				await client.query(`SET LOCAL search_path = "${shadow}", "${s}", pg_catalog`);
				const shadowed = await client.query<{ provider: string }>(
					`SELECT to_jsonb(d) ->> 'datlocprovider' AS provider FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database()`,
				);
				expect(shadowed.rows[0]?.provider).toBe("b");
				expect((await proveOrderedCandidatePlan(own, fixture.context)).accepted).toBe(
					fixture.accepted,
				);
			});
			await rolledBack(fixture, async (client, own) => {
				// 3. Mixed explicit byte-order collations fail closed.
				await client.query(`
          CREATE TABLE "${s}"."mix_app_c" (tenant_id text NOT NULL, id text COLLATE "C" NOT NULL, PRIMARY KEY (tenant_id, id));
          CREATE TABLE "${s}"."mix_app_posix" (tenant_id text NOT NULL, id text COLLATE "POSIX" NOT NULL, PRIMARY KEY (tenant_id, id));
          CREATE TABLE "${s}"."mix_owner_c" (tenant_id text NOT NULL, resource_id text COLLATE "C" NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL, PRIMARY KEY (tenant_id, resource_id));
          CREATE INDEX ON "${s}"."mix_owner_c" (tenant_id, subject_type, subject_id, resource_id);
          CREATE TABLE "${s}"."mix_member_c" (tenant_id text NOT NULL, resource_id text COLLATE "C" NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL, role text NOT NULL, PRIMARY KEY (tenant_id, resource_id, subject_type, subject_id));
          CREATE INDEX ON "${s}"."mix_member_c" (tenant_id, subject_type, subject_id, resource_id);
          CREATE TABLE "${s}"."mix_member_posix" (tenant_id text NOT NULL, resource_id text COLLATE "POSIX" NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL, role text NOT NULL, PRIMARY KEY (tenant_id, resource_id, subject_type, subject_id));
          CREATE INDEX ON "${s}"."mix_member_posix" (tenant_id, subject_type, subject_id, resource_id);
        `);
				expect(
					await proveOrderedCandidatePlan(own, {
						...fixture.context,
						resourceTable: `"${s}"."mix_app_c"`,
						ownerTable: `"${s}"."mix_owner_c"`,
						memberTable: `"${s}"."mix_member_posix"`,
					}),
				).toEqual({ accepted: false });
				expect(
					await proveOrderedCandidatePlan(own, {
						...fixture.context,
						resourceTable: `"${s}"."mix_app_posix"`,
						ownerTable: `"${s}"."mix_owner_c"`,
						memberTable: `"${s}"."mix_member_c"`,
					}),
				).toEqual({ accepted: false });
				expect(
					await proveOrderedCandidatePlan(own, {
						...fixture.context,
						resourceTable: `"${s}"."mix_app_c"`,
						ownerTable: `"${s}"."mix_owner_c"`,
						memberTable: `"${s}"."mix_member_c"`,
					}),
				).toMatchObject({ accepted: true });
			});
			await rolledBack(fixture, async (client, own) => {
				// 4. Non-text application ID column fails closed.
				await client.query(
					`CREATE TABLE "${s}"."char_app" (tenant_id text NOT NULL, id char(10) NOT NULL, PRIMARY KEY (tenant_id, id))`,
				);
				expect(
					await proveOrderedCandidatePlan(own, {
						...fixture.context,
						resourceTable: `"${s}"."char_app"`,
					}),
				).toEqual({ accepted: false });
			});
			await rolledBack(fixture, async (client, own) => {
				// 5. Custom collations in a schema without USAGE do not throw 42501.
				const priv = `${s}_priv_coll`;
				await client.query(`
          CREATE SCHEMA "${priv}";
          CREATE COLLATION "${priv}".priv_c (locale = 'C');
          CREATE COLLATION "${priv}".priv_icu (provider = icu, locale = 'en-US');
          CREATE TABLE "${s}"."priv_app_c" (tenant_id text NOT NULL, id text COLLATE "${priv}".priv_c NOT NULL, PRIMARY KEY (tenant_id, id));
          CREATE TABLE "${s}"."priv_owner_c" (tenant_id text NOT NULL, resource_id text COLLATE "${priv}".priv_c NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL, PRIMARY KEY (tenant_id, resource_id));
          CREATE INDEX ON "${s}"."priv_owner_c" (tenant_id, subject_type, subject_id, resource_id);
          CREATE TABLE "${s}"."priv_member_c" (tenant_id text NOT NULL, resource_id text COLLATE "${priv}".priv_c NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL, role text NOT NULL, PRIMARY KEY (tenant_id, resource_id, subject_type, subject_id));
          CREATE INDEX ON "${s}"."priv_member_c" (tenant_id, subject_type, subject_id, resource_id);
          CREATE TABLE "${s}"."priv_app_icu" (tenant_id text NOT NULL, id text COLLATE "${priv}".priv_icu NOT NULL, PRIMARY KEY (tenant_id, id));
          CREATE TABLE "${s}"."priv_owner_icu" (tenant_id text NOT NULL, resource_id text COLLATE "${priv}".priv_icu NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL, PRIMARY KEY (tenant_id, resource_id));
          CREATE INDEX ON "${s}"."priv_owner_icu" (tenant_id, subject_type, subject_id, resource_id);
          CREATE TABLE "${s}"."priv_member_icu" (tenant_id text NOT NULL, resource_id text COLLATE "${priv}".priv_icu NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL, role text NOT NULL, PRIMARY KEY (tenant_id, resource_id, subject_type, subject_id));
          CREATE INDEX ON "${s}"."priv_member_icu" (tenant_id, subject_type, subject_id, resource_id);
        `);
				await client.query(
					`INSERT INTO "${s}"."priv_owner_c" (tenant_id, resource_id, subject_type, subject_id) VALUES ($1, $2, 'user', 'alice')`,
					[FLAT_TENANT, flatId(3001)],
				);
				await client.query(`REVOKE ALL ON SCHEMA "${priv}" FROM PUBLIC, CURRENT_USER`);
				const roleRow = (
					await client.query<{ rolsuper: boolean }>(
						`SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user`,
					)
				).rows[0];
				if (!roleRow?.rolsuper) {
					await client.query("SAVEPOINT priv_check");
					await expect(
						client.query(`SELECT pg_catalog.to_regcollation('"${priv}".priv_c')`),
					).rejects.toMatchObject({ code: "42501" });
					await client.query("ROLLBACK TO SAVEPOINT priv_check");
					await client.query("RELEASE SAVEPOINT priv_check");
				}
				const privCContext = {
					...fixture.context,
					resourceTable: `"${s}"."priv_app_c"`,
					ownerTable: `"${s}"."priv_owner_c"`,
					memberTable: `"${s}"."priv_member_c"`,
				};
				const privProof = await proveOrderedCandidatePlan(own, privCContext);
				expect(privProof.accepted).toBe(true);
				expect(privProof.relations).toBeDefined();
				expect(
					await proveOrderedCandidatePlan(own, {
						...fixture.context,
						resourceTable: `"${s}"."priv_app_icu"`,
						ownerTable: `"${s}"."priv_owner_icu"`,
						memberTable: `"${s}"."priv_member_icu"`,
					}),
				).toEqual({ accepted: false });
				const input = listInput({ limit: 1 });
				const legacyPage = await listOrderedCandidatesInTransaction(
					privCContext,
					input,
					undefined,
					true,
					recording(own.query).sql,
				);
				const orderedPage = await listOrderedCandidatesInTransaction(
					privCContext,
					input,
					undefined,
					true,
					recording(own.query).sql,
					privProof,
				);
				expect(orderedPage).toEqual(legacyPage);
				expect(orderedPage).toEqual({
					candidates: [{ resourceId: flatId(3001), cursor: flatId(3001) }],
					exhausted: true,
				});
			});
		},
		CASE_TIMEOUT,
	);

	test(
		"112 cursor, limit and role comparisons answer the legacy page",
		async () => {
			const fixture = await main();
			const cursors = [undefined, 2000, 3000, 4999, 8000, 12_999, 13_000];
			let compared = 0;
			await rolledBack(fixture, async (_client, own) => {
				const proof = await proveOrderedCandidatePlan(own, fixture.context);
				const statement =
					fixture.accepted && proof.relations
						? orderedSqlFor(fixture.context, proof.relations)
						: legacyUnionSql(fixture.schema);
				for (const after of cursors)
					for (const limit of [1, 25, 100, 200])
						for (const memberRoles of [undefined, [], ["viewer"], ["other"]]) {
							const input = listInput({
								limit,
								...(after === undefined ? {} : { cursor: flatId(after) }),
								...(memberRoles === undefined ? {} : { memberRoles }),
							});
							const legacy = recording(own.query);
							const ordered = recording(own.query);
							const list = (sql: ParameterizedSqlExecutor, use?: OrderedCandidateProof) =>
								listOrderedCandidatesInTransaction(
									fixture.context,
									input,
									undefined,
									true,
									sql,
									use,
								);
							const expected = await list(legacy.sql);
							const actual = await list(ordered.sql, proof);
							expect(actual).toEqual(expected);
							const sent = ordered.statements.at(-1);
							expect(sent?.sql).toBe(statement);
							expect(legacy.statements.at(-1)?.sql).toBe(legacyUnionSql(fixture.schema));
							expect(sent?.values).toEqual(legacy.statements.at(-1)?.values as SqlValue[]);
							// The hand-written layout, independent of both statements.
							const rest = flatAllIds().filter(
								(_, i) => i + 1 > (after ?? 0) && reachable(memberRoles, i + 1),
							);
							expect(actual.candidates.map((entry) => entry.resourceId)).toEqual(
								rest.slice(0, limit),
							);
							expect(actual.exhausted).toBe(rest.length <= limit);
							expect(actual.nextCursor).toBe(
								rest.length > limit ? (rest[limit - 1] as string) : undefined,
							);
							// One row past the page proves there is more.
							expect(sent?.rows).toBe(Math.min(rest.length, limit + 1));
							compared += 1;
						}
			});
			expect(compared).toBe(112);
		},
		CASE_TIMEOUT,
	);

	test(
		"an expired membership stays a candidate",
		async () => {
			const fixture = await main();
			const input = listInput({ cursor: flatId(2999), limit: 2, memberRoles: ["viewer"] });
			await rolledBack(fixture, async (_client, own) => {
				for (const proof of [undefined, await proveOrderedCandidatePlan(own, fixture.context)]) {
					const { sql } = recording(own.query);
					const page = await listOrderedCandidatesInTransaction(
						fixture.context,
						input,
						undefined,
						true,
						sql,
						proof,
					);
					expect(page.candidates.map((entry) => entry.resourceId)).toEqual([
						"proj_03000",
						"proj_03001",
					]);
					expect(page.nextCursor).toBe("proj_03001");
					expect(page.exhausted).toBe(false);
				}
			});
		},
		CASE_TIMEOUT,
	);

	test(
		"an ID no cursor can hold is left out before the limit",
		async () => {
			const fixture = await main();
			const malformed = `${flatId(5000)}${"x".repeat(200)}`;
			await rolledBack(fixture, async (client, own) => {
				const table = (name: string) => trustedTable(fixture.schema, name);
				await client.query(
					`INSERT INTO ${table("project")} (tenant_id, id, version) VALUES ($1, $2, '1')`,
					[FLAT_TENANT, malformed],
				);
				await client.query(
					`INSERT INTO ${table("project_rolebook_member")} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES ($1, $2, 'user', 'alice', 'viewer', $3::timestamptz, 'user', 'sys')`,
					[FLAT_TENANT, malformed, FLAT_CREATED_AT],
				);
				const input = listInput({ cursor: flatId(4999), limit: 1 });
				for (const proof of [undefined, await proveOrderedCandidatePlan(own, fixture.context)]) {
					const { sql, statements } = recording(own.query);
					const page = await listOrderedCandidatesInTransaction(
						fixture.context,
						input,
						undefined,
						true,
						sql,
						proof,
					);
					expect(page.candidates.map((entry) => entry.resourceId)).toEqual(["proj_05000"]);
					expect(statements.at(-1)?.rows).toBe(2);
					const next = await listOrderedCandidatesInTransaction(
						fixture.context,
						{ ...input, cursor: flatId(5000) },
						undefined,
						true,
						sql,
						proof,
					);
					expect(next.candidates.map((entry) => entry.resourceId)).toEqual(["proj_05001"]);
				}
			});
		},
		CASE_TIMEOUT,
	);

	test(
		"a hierarchy runtime on a flat tenant keeps the legacy statement",
		async () => {
			const fixture = await main();
			await rolledBack(fixture, async (_client, own) => {
				const { sql, statements } = recording(own.query);
				await listOrderedCandidatesInTransaction(
					fixture.context,
					listInput({ hierarchy: {} as never }),
					undefined,
					true,
					sql,
					PROVED,
				);
				expect(statements.at(-1)).toEqual({
					sql: legacyUnionSql(fixture.schema),
					values: [FLAT_TENANT, null, ["user", "team"], ["alice", "eng"], [], 26, null],
					rows: 26,
				});
			});
		},
		CASE_TIMEOUT,
	);

	test(
		"a bound adapter outside a strict page gets its own transaction, not a wrapper",
		async () => {
			const fixture = await main();
			const bound = boundContext(fixture);
			// Production checks the transaction first (STALE_FRAME for a wrapper), then the invocation,
			// which this test never opens. So this refusal shows it was given the transaction itself.
			await expect(
				withBoundSerializableRetry(bound, (transaction) =>
					listOrderedCandidatesInTransaction(
						bound,
						listInput(),
						undefined,
						false,
						transaction,
						PROVED,
					),
				),
			).rejects.toMatchObject({ code: "NO_INVOCATION" });
			// A strict page is verified by its own session, so a proof still applies there.
			const { sql, statements } = recording(async (text) => {
				expect(text).not.toBe(legacyUnionSql(fixture.schema));
				return { rows: [], rowCount: 0 };
			});
			await listOrderedCandidatesInTransaction(bound, listInput(), undefined, true, sql, PROVED);
			expect(statements.at(-1)?.sql).toBe(orderedSqlFor(bound, TEST_RELATIONS));
		},
		CASE_TIMEOUT,
	);

	test(
		"the catalog query judges real indexes, keys and collations",
		async () => {
			const fixture = await main();
			const owner = trustedTable(fixture.schema, "project_rolebook_owner");
			const member = trustedTable(fixture.schema, "project_rolebook_member");
			const keys = "tenant_id, subject_type, subject_id, resource_id";
			const drop = `DROP INDEX "${fixture.schema}".project_rolebook_member_subject_idx`;
			const collate = (collation: string) =>
				[
					[trustedTable(fixture.schema, "project"), "id"],
					[owner, "resource_id"],
					[member, "resource_id"],
				]
					.map(
						([table, column]) =>
							`ALTER TABLE ${table} ALTER COLUMN ${column} TYPE text COLLATE "${collation}"`,
					)
					.join(";");
			const primary = (columns: string, suffix = "") =>
				`ALTER TABLE ${owner} DROP CONSTRAINT project_rolebook_owner_pkey, ADD PRIMARY KEY (${columns}) ${suffix}`;
			// The first statement makes every ID column byte-ordered whatever the database's own order.
			const cases: readonly (readonly [string, string, boolean])[] = [
				["explicit C columns", "", true],
				["ICU columns", collate("en-x-icu"), false],
				["built-in C.UTF-8 columns", collate("pg_c_utf8"), false],
				["no subject index", drop, false],
				["descending", `${drop}; CREATE INDEX ON ${member} (${keys} DESC)`, false],
				["partial", `${drop}; CREATE INDEX ON ${member} (${keys}) WHERE role = 'viewer'`, false],
				[
					"expression",
					`${drop}; CREATE INDEX ON ${member} (tenant_id, subject_type, lower(subject_id), resource_id)`,
					false,
				],
				["pattern class", `${drop}; CREATE INDEX ON ${member} (${keys} text_pattern_ops)`, false],
				["index collation", `${drop}; CREATE INDEX ON ${member} (${keys} COLLATE "POSIX")`, false],
				["key order", `${drop}; CREATE INDEX ON ${member} (tenant_id, resource_id)`, false],
				[
					"an unusable index before a wider usable one",
					`${drop}; CREATE INDEX ON ${member} (${keys} DESC); CREATE INDEX ON ${member} (${keys}, role) INCLUDE (expires_at)`,
					true,
				],
				["reversed primary key", primary("resource_id, tenant_id"), false],
				["deferrable primary key", primary("tenant_id, resource_id", "DEFERRABLE"), false],
			];
			for (const [name, ddl, accepted] of cases)
				await rolledBack(fixture, async (client, own) => {
					await client.query(`${collate("C")};${ddl}`);
					const proof = await proveOrderedCandidatePlan(own, fixture.context);
					expect([name, proof.accepted]).toEqual([name, accepted]);
				});
			await rolledBack(fixture, async (client, own) => {
				await client.query(`${collate("C")};ALTER TABLE ${member} RENAME TO elsewhere`);
				await expect(proveOrderedCandidatePlan(own, fixture.context)).rejects.toMatchObject({
					code: "42P01",
				});
			});
		},
		CASE_TIMEOUT,
	);

	test(
		"concurrent DDL cannot invalidate a proven candidate read inside a serializable transaction",
		async () => {
			const fx = await prepare();
			try {
				const s = fx.schema;
				const project = trustedTable(s, "project");
				const owner = trustedTable(s, "project_rolebook_owner");
				const member = trustedTable(s, "project_rolebook_member");
				// Explicit byte-order collations exercise the proved path on both C and ICU databases.
				await fx.pool.query(
					`ALTER TABLE ${project} ALTER COLUMN id TYPE text COLLATE "C";` +
						`ALTER TABLE ${owner} ALTER COLUMN resource_id TYPE text COLLATE "C";` +
						`ALTER TABLE ${member} ALTER COLUMN resource_id TYPE text COLLATE "C";`,
				);
				const input = listInput({ cursor: flatId(3000), limit: 1 });
				// Case B: concurrent AccessExclusiveLock DDL is blocked while the proof holds AccessShareLock.
				const b1 = await fx.pool.connect();
				const b2 = await fx.pool.connect();
				try {
					await b1.query("BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY");
					const bProof = await proveOrderedCandidatePlan(poolExecutor(b1), fx.context);
					expect(bProof.accepted).toBe(true);
					expect(bProof.relations).toBeDefined();
					await b2.query("SET lock_timeout = '100ms'");
					await expect(
						b2.query(`ALTER TABLE ${owner} DROP CONSTRAINT project_rolebook_owner_pkey`),
					).rejects.toMatchObject({ code: "55P03" });
					await expect(
						b2.query(`ALTER TABLE ${owner} ALTER COLUMN resource_id TYPE text COLLATE "POSIX"`),
					).rejects.toMatchObject({ code: "55P03" });
					const page = await listOrderedCandidatesInTransaction(
						fx.context,
						input,
						undefined,
						true,
						recording(poolExecutor(b1).query).sql,
						bProof,
					);
					expect(page.exhausted).toBe(false);
					await b1.query("COMMIT");
				} finally {
					await b1.query("ROLLBACK").catch(() => undefined);
					await b2.query("RESET lock_timeout").catch(() => undefined);
					b1.release();
					b2.release();
				}
				// Case D: a stale SERIALIZABLE snapshot cannot accept application tables without a primary key or with a surrogate primary key after ALTER COLUMN COLLATE/TYPE, including text -> int4 and drop/recreate same-name collation.
				const recreateSchema = `${s}_recreate_coll`;
				await fx.pool.query(
					`CREATE SCHEMA "${recreateSchema}";` +
						`CREATE COLLATION "${recreateSchema}".my_c (locale = 'C');` +
						`CREATE TABLE "${s}"."app_nopk_coll" (tenant_id text NOT NULL, id text COLLATE "C" NOT NULL);` +
						`CREATE UNIQUE INDEX ON "${s}"."app_nopk_coll" (tenant_id, id);` +
						`CREATE TABLE "${s}"."app_surr_coll" (pk_id bigint PRIMARY KEY, tenant_id text NOT NULL, id text COLLATE "C" NOT NULL);` +
						`CREATE UNIQUE INDEX ON "${s}"."app_surr_coll" (tenant_id, id);` +
						`CREATE TABLE "${s}"."app_nopk_type" (tenant_id text NOT NULL, id text COLLATE "C" NOT NULL);` +
						`CREATE UNIQUE INDEX ON "${s}"."app_nopk_type" (tenant_id, id);` +
						`CREATE TABLE "${s}"."app_surr_type" (pk_id bigint PRIMARY KEY, tenant_id text NOT NULL, id text COLLATE "C" NOT NULL);` +
						`CREATE UNIQUE INDEX ON "${s}"."app_surr_type" (tenant_id, id);` +
						`CREATE TABLE "${s}"."app_nopk_int" (tenant_id text NOT NULL, id text COLLATE "C" NOT NULL);` +
						`CREATE UNIQUE INDEX ON "${s}"."app_nopk_int" (tenant_id, id);` +
						`CREATE TABLE "${s}"."app_recreate_coll" (tenant_id text NOT NULL, id text COLLATE "${recreateSchema}".my_c NOT NULL);` +
						`CREATE UNIQUE INDEX ON "${s}"."app_recreate_coll" (tenant_id, id);` +
						`CREATE TABLE "${s}"."recreate_owner" (tenant_id text NOT NULL, resource_id text COLLATE "${recreateSchema}".my_c NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL, PRIMARY KEY (tenant_id, resource_id));` +
						`CREATE INDEX ON "${s}"."recreate_owner" (tenant_id, subject_type, subject_id, resource_id);` +
						`CREATE TABLE "${s}"."recreate_member" (tenant_id text NOT NULL, resource_id text COLLATE "${recreateSchema}".my_c NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL, role text NOT NULL, PRIMARY KEY (tenant_id, resource_id, subject_type, subject_id));` +
						`CREATE INDEX ON "${s}"."recreate_member" (tenant_id, subject_type, subject_id, resource_id);`,
				);
				const recreateContext = {
					...fx.context,
					resourceTable: trustedTable(s, "app_recreate_coll"),
					ownerTable: trustedTable(s, "recreate_owner"),
					memberTable: trustedTable(s, "recreate_member"),
				};
				const appContexts = [
					["app_nopk_coll", { ...fx.context, resourceTable: trustedTable(s, "app_nopk_coll") }],
					["app_surr_coll", { ...fx.context, resourceTable: trustedTable(s, "app_surr_coll") }],
					["app_nopk_type", { ...fx.context, resourceTable: trustedTable(s, "app_nopk_type") }],
					["app_surr_type", { ...fx.context, resourceTable: trustedTable(s, "app_surr_type") }],
					["app_nopk_int", { ...fx.context, resourceTable: trustedTable(s, "app_nopk_int") }],
					["app_recreate_coll", recreateContext],
				] as const;
				for (const [table, ctx] of appContexts)
					expect([
						table,
						(await proveOrderedCandidatePlan(poolExecutor(fx.pool), ctx)).accepted,
					]).toEqual([table, true]);
				const d1 = await fx.pool.connect();
				const d2 = await fx.pool.connect();
				try {
					await d1.query("BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY");
					await d1.query("SELECT 1");
					await d2.query(
						`ALTER TABLE ${trustedTable(s, "app_nopk_coll")} ALTER COLUMN id TYPE text COLLATE "en-x-icu";` +
							`ALTER TABLE ${trustedTable(s, "app_surr_coll")} ALTER COLUMN id TYPE text COLLATE "en-x-icu";` +
							`ALTER TABLE ${trustedTable(s, "app_nopk_type")} ALTER COLUMN id TYPE char(10);` +
							`ALTER TABLE ${trustedTable(s, "app_surr_type")} ALTER COLUMN id TYPE char(10);` +
							`ALTER TABLE ${trustedTable(s, "app_nopk_int")} ALTER COLUMN id TYPE int4 USING 1;` +
							`ALTER TABLE ${trustedTable(s, "app_recreate_coll")} ALTER COLUMN id TYPE text COLLATE "C";` +
							`ALTER TABLE ${trustedTable(s, "recreate_owner")} ALTER COLUMN resource_id TYPE text COLLATE "C";` +
							`ALTER TABLE ${trustedTable(s, "recreate_member")} ALTER COLUMN resource_id TYPE text COLLATE "C";` +
							`DROP COLLATION "${recreateSchema}".my_c;` +
							`CREATE COLLATION "${recreateSchema}".my_c (provider = icu, locale = 'en-US');` +
							`ALTER TABLE ${trustedTable(s, "app_recreate_coll")} ALTER COLUMN id TYPE text COLLATE "${recreateSchema}".my_c;` +
							`ALTER TABLE ${trustedTable(s, "recreate_owner")} ALTER COLUMN resource_id TYPE text COLLATE "${recreateSchema}".my_c;` +
							`ALTER TABLE ${trustedTable(s, "recreate_member")} ALTER COLUMN resource_id TYPE text COLLATE "${recreateSchema}".my_c;`,
					);
					for (const [table, ctx] of appContexts)
						expect([table, await proveOrderedCandidatePlan(poolExecutor(d1), ctx)]).toEqual([
							table,
							{ accepted: false },
						]);
					await d1.query("ROLLBACK");
				} finally {
					await d1.query("ROLLBACK").catch(() => undefined);
					d1.release();
					d2.release();
					await fx.pool.query(`DROP SCHEMA IF EXISTS "${recreateSchema}" CASCADE`);
				}
				// Case C: a stale SERIALIZABLE snapshot taken before ALTER COLUMN COLLATE on member (never inherited) is refused by CatalogSnapshot.
				const c1 = await fx.pool.connect();
				const c2 = await fx.pool.connect();
				try {
					await c1.query("BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY");
					await c1.query("SELECT 1");
					await c2.query(
						`ALTER TABLE ${member} ALTER COLUMN resource_id TYPE text COLLATE "en-x-icu"`,
					);
					expect(await proveOrderedCandidatePlan(poolExecutor(c1), fx.context)).toEqual({
						accepted: false,
					});
					await c1.query("ROLLBACK");
				} finally {
					await c1.query("ROLLBACK").catch(() => undefined);
					c1.release();
					c2.release();
				}
				await fx.pool.query(`ALTER TABLE ${member} ALTER COLUMN resource_id TYPE text COLLATE "C"`);
				expect(await proveOrderedCandidatePlan(poolExecutor(fx.pool), fx.context)).toMatchObject({
					accepted: true,
				});
				// Case A: concurrent ALTER TABLE ... INHERIT on owner and member with duplicates and child-only rows matches legacy for both proof-before-attach and snapshot-before-attach.
				const verifyInherit = async (
					targetFx: Fixture,
					label: "owner" | "member",
					child: string,
					parent: string,
					probes: readonly (readonly [string, string])[],
				) => {
					const tx1 = await targetFx.pool.connect();
					const tx2 = await targetFx.pool.connect();
					const tx3 = await targetFx.pool.connect();
					try {
						await tx1.query("BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY");
						const proof1 = await proveOrderedCandidatePlan(poolExecutor(tx1), targetFx.context);
						expect([label, "proof1", proof1.accepted]).toEqual([label, "proof1", true]);
						expect(proof1.relations).toBeDefined();
						await tx3.query("BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY");
						await tx3.query("SELECT 1");
						await tx2.query(`ALTER TABLE ${child} INHERIT ${parent}`);
						const proof3 = await proveOrderedCandidatePlan(poolExecutor(tx3), targetFx.context);
						expect([label, "proof3", proof3.accepted]).toEqual([label, "proof3", true]);
						expect(proof3.relations).toBeDefined();
						for (const [timing, client, proof] of [
							["proof-before-attach", tx1, proof1],
							["snapshot-before-attach", tx3, proof3],
						] as const) {
							if (!proof.relations) throw new Error("expected proof relations");
							const expectedSql = orderedSqlFor(targetFx.context, proof.relations);
							// Confirm with the affected principal and branch isolated that removing DISTINCT would falsely report exhaustion at the duplicate boundary.
							const noDistinctSql = expectedSql.replaceAll("SELECT DISTINCT ", "SELECT ");
							expect(noDistinctSql).not.toBe(expectedSql);
							const isolatedCursor = probes[0]?.[0];
							const isolatedExpectedId = probes[0]?.[1];
							if (isolatedCursor === undefined || isolatedExpectedId === undefined)
								throw new Error("expected duplicate boundary probe");
							const isolatedMemberRoles = label === "owner" ? ["no_such_role"] : null;
							const duplicateProbe = await client.query(noDistinctSql, [
								FLAT_TENANT,
								isolatedCursor,
								[FLAT_ACTOR.type],
								[FLAT_ACTOR.id],
								[],
								2,
								isolatedMemberRoles,
							]);
							expect([label, timing, "without-distinct", duplicateProbe.rows.length]).toEqual([
								label,
								timing,
								"without-distinct",
								1,
							]);
							const isolatedPage = await listOrderedCandidatesInTransaction(
								targetFx.context,
								listInput({
									principals: [FLAT_ACTOR],
									cursor: isolatedCursor,
									limit: 1,
									...(isolatedMemberRoles ? { memberRoles: isolatedMemberRoles } : {}),
								}),
								undefined,
								true,
								recording(poolExecutor(client).query).sql,
								proof,
							);
							expect([label, timing, "isolated-with-distinct", isolatedPage]).toEqual([
								label,
								timing,
								"isolated-with-distinct",
								{
									candidates: [{ resourceId: isolatedExpectedId, cursor: isolatedExpectedId }],
									exhausted: false,
									nextCursor: isolatedExpectedId,
								},
							]);
							for (const [cursor, expectedId] of probes) {
								const probeInput = listInput({
									principals: [FLAT_ACTOR],
									cursor,
									limit: 1,
								});
								const orderedRec = recording(poolExecutor(client).query);
								const orderedPage = await listOrderedCandidatesInTransaction(
									targetFx.context,
									probeInput,
									undefined,
									true,
									orderedRec.sql,
									proof,
								);
								const legacyPage = await listOrderedCandidatesInTransaction(
									targetFx.context,
									probeInput,
									undefined,
									true,
									recording(poolExecutor(client).query).sql,
								);
								expect(orderedRec.statements.at(-1)?.sql).toBe(expectedSql);
								const expected = {
									candidates: [{ resourceId: expectedId, cursor: expectedId }],
									exhausted: false,
									nextCursor: expectedId,
								};
								expect([label, timing, cursor, orderedPage]).toEqual([
									label,
									timing,
									cursor,
									expected,
								]);
								expect([label, timing, cursor, legacyPage]).toEqual([
									label,
									timing,
									cursor,
									expected,
								]);
							}
						}
						await tx1.query("COMMIT");
						await tx3.query("COMMIT");
					} finally {
						await tx1.query("ROLLBACK").catch(() => undefined);
						await tx3.query("ROLLBACK").catch(() => undefined);
						tx1.release();
						tx2.release();
						tx3.release();
					}
				};
				await fx.pool.query(`CREATE TABLE "${s}"."owner_child" (LIKE ${owner})`);
				await fx.pool.query(
					`INSERT INTO "${s}"."owner_child" SELECT * FROM ${owner} WHERE tenant_id = $1 AND resource_id = $2`,
					[FLAT_TENANT, flatId(3001)],
				);
				for (const [idx, childId] of (
					["proj_03001b", "proj_13001", "proj_13002"] as const
				).entries())
					await fx.pool.query(
						`INSERT INTO "${s}"."owner_child" (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id, incarnation_id)
VALUES ($1, $2, 'user', 'alice', $3::timestamptz, 'user', 'sys', $4)`,
						[FLAT_TENANT, childId, FLAT_CREATED_AT, `owner_child_${idx}`],
					);
				await verifyInherit(fx, "owner", `"${s}"."owner_child"`, owner, [
					[flatId(3000), flatId(3001)],
					[flatId(3001), "proj_03001b"],
					[flatId(13000), "proj_13001"],
				]);
				// Isolate member on a fresh fixture so owner still has relhassubclass = false.
				const mfx = await prepare();
				try {
					const ms = mfx.schema;
					const mProject = trustedTable(ms, "project");
					const mOwner = trustedTable(ms, "project_rolebook_owner");
					const mMember = trustedTable(ms, "project_rolebook_member");
					await mfx.pool.query(
						`ALTER TABLE ${mProject} ALTER COLUMN id TYPE text COLLATE "C";` +
							`ALTER TABLE ${mOwner} ALTER COLUMN resource_id TYPE text COLLATE "C";` +
							`ALTER TABLE ${mMember} ALTER COLUMN resource_id TYPE text COLLATE "C";` +
							`CREATE TABLE "${ms}"."member_child" (LIKE ${mMember});`,
					);
					await mfx.pool.query(
						`INSERT INTO "${ms}"."member_child" SELECT * FROM ${mMember} WHERE tenant_id = $1 AND resource_id = $2 AND subject_type = 'user' AND subject_id = 'alice'`,
						[FLAT_TENANT, flatId(5001)],
					);
					for (const childId of ["proj_05001b", "proj_13001", "proj_13002"] as const)
						await mfx.pool.query(
							`INSERT INTO "${ms}"."member_child" (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES ($1, $2, 'user', 'alice', 'viewer', $3::timestamptz, 'user', 'sys')`,
							[FLAT_TENANT, childId, FLAT_CREATED_AT],
						);
					await verifyInherit(mfx, "member", `"${ms}"."member_child"`, mMember, [
						[flatId(5000), flatId(5001)],
						[flatId(5001), "proj_05001b"],
						[flatId(13000), "proj_13001"],
					]);
				} finally {
					await mfx.dispose();
				}
			} finally {
				await fx.dispose();
			}
		},
		CASE_TIMEOUT,
	);

	test(
		"relation drift falls back to legacy and application table permissions stay enforced",
		async () => {
			const fx = await main();
			const suffix = crypto.randomUUID().replaceAll("-", "");
			const s1 = `rbswap1_${suffix}`;
			const s2 = `rbswap2_${suffix}`;
			const stmp = `rbswapt_${suffix}`;
			const sEarly = `rbpath1_${suffix}`;
			const sBase = `rbpath2_${suffix}`;
			const makeOrderedTables = (schema: string, prefix = "") => `
				CREATE TABLE "${schema}"."${prefix}project" (tenant_id text NOT NULL, id text COLLATE "C" NOT NULL, PRIMARY KEY (tenant_id, id));
				CREATE TABLE "${schema}"."${prefix}project_rolebook_owner" (tenant_id text NOT NULL, resource_id text COLLATE "C" NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL, PRIMARY KEY (tenant_id, resource_id));
				CREATE INDEX ON "${schema}"."${prefix}project_rolebook_owner" (tenant_id, subject_type, subject_id, resource_id);
				CREATE TABLE "${schema}"."${prefix}project_rolebook_member" (tenant_id text NOT NULL, resource_id text COLLATE "C" NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL, role text NOT NULL, PRIMARY KEY (tenant_id, resource_id, subject_type, subject_id));
				CREATE INDEX ON "${schema}"."${prefix}project_rolebook_member" (tenant_id, subject_type, subject_id, resource_id);
			`;
			// P1a: swapping two schema names after proof triggers the sentinel fallback to legacy.
			try {
				await fx.pool.query(`
					CREATE SCHEMA "${s1}";
					CREATE SCHEMA "${s2}";
					${makeOrderedTables(s1)}
					CREATE TABLE "${s2}"."project" (tenant_id text NOT NULL, id text COLLATE "en-x-icu" NOT NULL, PRIMARY KEY (tenant_id, id));
					CREATE TABLE "${s2}"."project_rolebook_owner" (tenant_id text NOT NULL, resource_id text NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL, PRIMARY KEY (tenant_id, resource_id));
					CREATE TABLE "${s2}"."project_rolebook_member" (tenant_id text NOT NULL, resource_id text NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL, role text NOT NULL, PRIMARY KEY (tenant_id, resource_id, subject_type, subject_id));
					INSERT INTO "${s2}"."project_rolebook_owner" (tenant_id, resource_id, subject_type, subject_id)
					VALUES ('${FLAT_TENANT}', 'Y', 'user', 'alice'), ('${FLAT_TENANT}', 'a', 'user', 'alice');
				`);
				const swapCtx: PostgresAdapterContext = {
					...fx.context,
					resourceTable: `"${s1}"."project"`,
					ownerTable: `"${s1}"."project_rolebook_owner"`,
					memberTable: `"${s1}"."project_rolebook_member"`,
				};
				const tx1 = await fx.pool.connect();
				const tx2 = await fx.pool.connect();
				try {
					await tx1.query("BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY");
					const proof = await proveOrderedCandidatePlan(poolExecutor(tx1), swapCtx);
					expect(proof.accepted).toBe(true);
					expect(proof.relations).toBeDefined();
					await tx2.query(
						`ALTER SCHEMA "${s1}" RENAME TO "${stmp}"; ALTER SCHEMA "${s2}" RENAME TO "${s1}"; ALTER SCHEMA "${stmp}" RENAME TO "${s2}";`,
					);
					const orderedRec = recording(poolExecutor(tx1).query);
					const orderedPage = await listOrderedCandidatesInTransaction(
						swapCtx,
						listInput({ principals: [FLAT_ACTOR], limit: 1 }),
						undefined,
						true,
						orderedRec.sql,
						proof,
					);
					const legacyPage = await listOrderedCandidatesInTransaction(
						swapCtx,
						listInput({ principals: [FLAT_ACTOR], limit: 1 }),
						undefined,
						true,
						recording(poolExecutor(tx1).query).sql,
					);
					const candidateStatements = orderedRec.statements.filter((st) =>
						st.sql.includes("UNION"),
					);
					expect(candidateStatements).toHaveLength(2);
					if (!proof.relations) throw new Error("expected proof relations");
					expect(candidateStatements[0]?.sql).toBe(orderedSqlFor(swapCtx, proof.relations));
					expect(candidateStatements[0]?.rows).toBe(1);
					expect(candidateStatements[1]?.sql).not.toBe(candidateStatements[0]?.sql);
					expect(orderedPage).toEqual({
						candidates: [{ resourceId: "a", cursor: "a" }],
						exhausted: false,
						nextCursor: "a",
					});
					expect(legacyPage).toEqual(orderedPage);
					expect(await proveOrderedCandidatePlan(poolExecutor(tx1), swapCtx)).toEqual({
						accepted: false,
					});
					await tx1.query("ROLLBACK");
				} finally {
					await tx1.query("ROLLBACK").catch(() => undefined);
					tx1.release();
					tx2.release();
				}
			} finally {
				await fx.pool.query(
					`DROP SCHEMA IF EXISTS "${s1}" CASCADE; DROP SCHEMA IF EXISTS "${s2}" CASCADE; DROP SCHEMA IF EXISTS "${stmp}" CASCADE;`,
				);
			}
			// P1b: creating an earlier shadowing table on search_path triggers sentinel fallback to legacy.
			try {
				await fx.pool.query(`
					CREATE SCHEMA "${sEarly}";
					CREATE SCHEMA "${sBase}";
					${makeOrderedTables(sBase)}
					CREATE TABLE "${sEarly}"."staged_owner" (tenant_id text NOT NULL, resource_id text NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL, PRIMARY KEY (tenant_id, resource_id));
					INSERT INTO "${sEarly}"."staged_owner" (tenant_id, resource_id, subject_type, subject_id)
					VALUES ('${FLAT_TENANT}', 'Y', 'user', 'alice'), ('${FLAT_TENANT}', 'a', 'user', 'alice');
				`);
				const unqualifiedCtx: PostgresAdapterContext = {
					...fx.context,
					resourceTable: `"project"`,
					ownerTable: `"project_rolebook_owner"`,
					memberTable: `"project_rolebook_member"`,
				};
				const tx1 = await fx.pool.connect();
				const tx2 = await fx.pool.connect();
				try {
					await tx1.query("BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY");
					await tx1.query(`SET LOCAL search_path = "${sEarly}", "${sBase}"`);
					const proof = await proveOrderedCandidatePlan(poolExecutor(tx1), unqualifiedCtx);
					expect(proof.accepted).toBe(true);
					expect(proof.relations).toBeDefined();
					await tx2.query(`
						CREATE TABLE "${sEarly}"."project" (
							t "${sBase}"."project",
							_rb_rel "${sBase}"."project",
							tenant_id text NOT NULL,
							id text COLLATE "en-x-icu" NOT NULL,
							PRIMARY KEY (tenant_id, id)
						);
						ALTER TABLE "${sEarly}"."staged_owner" RENAME TO "project_rolebook_owner";
						CREATE TABLE "${sEarly}"."project_rolebook_member" (tenant_id text NOT NULL, resource_id text NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL, role text NOT NULL, PRIMARY KEY (tenant_id, resource_id, subject_type, subject_id));
					`);
					const orderedRec = recording(poolExecutor(tx1).query);
					const orderedPage = await listOrderedCandidatesInTransaction(
						unqualifiedCtx,
						listInput({ principals: [FLAT_ACTOR], limit: 1 }),
						undefined,
						true,
						orderedRec.sql,
						proof,
					);
					const legacyPage = await listOrderedCandidatesInTransaction(
						unqualifiedCtx,
						listInput({ principals: [FLAT_ACTOR], limit: 1 }),
						undefined,
						true,
						recording(poolExecutor(tx1).query).sql,
					);
					const candidateStatements = orderedRec.statements.filter((st) =>
						st.sql.includes("UNION"),
					);
					expect(candidateStatements).toHaveLength(2);
					if (!proof.relations) throw new Error("expected proof relations");
					expect(candidateStatements[0]?.sql).toBe(orderedSqlFor(unqualifiedCtx, proof.relations));
					expect(candidateStatements[0]?.rows).toBe(1);
					expect(candidateStatements[1]?.sql).not.toBe(candidateStatements[0]?.sql);
					expect(orderedPage).toEqual({
						candidates: [{ resourceId: "a", cursor: "a" }],
						exhausted: false,
						nextCursor: "a",
					});
					expect(legacyPage).toEqual(orderedPage);
					const nextOrdered = await listOrderedCandidatesInTransaction(
						unqualifiedCtx,
						listInput({ principals: [FLAT_ACTOR], cursor: "a", limit: 1 }),
						undefined,
						true,
						recording(poolExecutor(tx1).query).sql,
						proof,
					);
					const nextLegacy = await listOrderedCandidatesInTransaction(
						unqualifiedCtx,
						listInput({ principals: [FLAT_ACTOR], cursor: "a", limit: 1 }),
						undefined,
						true,
						recording(poolExecutor(tx1).query).sql,
					);
					expect(nextOrdered).toEqual({
						candidates: [{ resourceId: "Y", cursor: "Y" }],
						exhausted: true,
					});
					expect(nextLegacy).toEqual(nextOrdered);
					await tx1.query("ROLLBACK");
				} finally {
					await tx1.query("ROLLBACK").catch(() => undefined);
					tx1.release();
					tx2.release();
				}
			} finally {
				await fx.pool.query(
					`DROP SCHEMA IF EXISTS "${sEarly}" CASCADE; DROP SCHEMA IF EXISTS "${sBase}" CASCADE;`,
				);
			}
			// P1c: when to_regclass() returns NULL at execution time after cursor parse, proof falls back with a single NULL sentinel row.
			const sNull = `rbnull_${suffix}`;
			const sNullMoved = `rbnullm_${suffix}`;
			try {
				await fx.pool.query(`
					CREATE SCHEMA "${sNull}";
					${makeOrderedTables(sNull)}
					INSERT INTO "${sNull}"."project_rolebook_owner" (tenant_id, resource_id, subject_type, subject_id)
					VALUES ('${FLAT_TENANT}', 'proj_1', 'user', 'alice'), ('${FLAT_TENANT}', 'proj_2', 'user', 'alice');
				`);
				const nullOwner = `"${sNull}"."project_rolebook_owner"`;
				const nullMember = `"${sNull}"."project_rolebook_member"`;
				const nullApp = `"${sNull}"."project"`;
				const nullCtx: PostgresAdapterContext = {
					...fx.context,
					resourceTable: nullApp,
					ownerTable: nullOwner,
					memberTable: nullMember,
				};
				const bindForCursor = (sqlText: string) =>
					sqlText
						.replaceAll("$1", `'${FLAT_TENANT.replaceAll("'", "''")}'`)
						.replaceAll("$2", "CAST(NULL AS text)")
						.replaceAll("$3", "ARRAY['user']::text[]")
						.replaceAll("$4", "ARRAY['alice']::text[]")
						.replaceAll("$5", "ARRAY[]::text[]")
						.replaceAll("$6", "26")
						.replaceAll("$7", "CAST(NULL AS text[])");
				const qualifiedLegacySql = (owner: string, member: string, app: string) =>
					`SELECT resource_id FROM (
  SELECT resource_id FROM ${owner} AS ownership WHERE tenant_id = $1 AND (ownership.subject_type, ownership.subject_id) IN (SELECT principal.subject_type, principal.subject_id FROM unnest(CAST($3 AS text[]), CAST($4 AS text[])) AS principal(subject_type, subject_id))
  UNION
  SELECT resource_id FROM ${member} AS membership WHERE tenant_id = $1 AND (membership.subject_type, membership.subject_id) IN (SELECT principal.subject_type, principal.subject_id FROM unnest(CAST($3 AS text[]), CAST($4 AS text[])) AS principal(subject_type, subject_id)) AND (CAST($7 AS text[]) IS NULL OR membership.role = ANY(CAST($7 AS text[])))
  UNION
  SELECT "id" AS resource_id FROM ${app} AS hinted WHERE "tenant_id" = $1 AND "id" = ANY(CAST($5 AS text[])) AND EXISTS (SELECT 1 FROM ${owner} AS ownership WHERE ownership.tenant_id = $1 AND ownership.resource_id = hinted."id")
) candidates WHERE (CAST($2 AS text) IS NULL OR resource_id > CAST($2 AS text)) AND ${representableTextIdSql("resource_id")} ORDER BY resource_id ASC LIMIT $6`;
				const tx1 = await fx.pool.connect();
				const tx2 = await fx.pool.connect();
				try {
					// Sub-case 1: schema rename followed by catalog invalidation.
					await tx1.query("BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY");
					const proof = await proveOrderedCandidatePlan(poolExecutor(tx1), nullCtx);
					expect(proof.accepted).toBe(true);
					expect(proof.relations).toBeDefined();
					if (!proof.relations) throw new Error("expected proof relations");
					await tx1.query(
						`DECLARE rb_ordered_cur CURSOR FOR ${bindForCursor(orderedSqlFor(nullCtx, proof.relations))}`,
					);
					await tx1.query(
						`DECLARE rb_legacy_cur CURSOR FOR ${bindForCursor(qualifiedLegacySql(nullOwner, nullMember, nullApp))}`,
					);
					await tx2.query(`ALTER SCHEMA "${sNull}" RENAME TO "${sNullMoved}"`);
					await tx1.query("SELECT nspname FROM pg_catalog.pg_namespace WHERE nspname = $1", [
						sNull,
					]);
					const invalidated = await tx1.query<{ rel: string | null }>(
						"SELECT pg_catalog.to_regclass($1) AS rel",
						[nullApp],
					);
					expect(invalidated.rows[0]?.rel).toBe(null);
					const orderedFetch = await tx1.query<{ resource_id: string | null }>(
						"FETCH ALL FROM rb_ordered_cur",
					);
					const legacyFetch = await tx1.query<{ resource_id: string | null }>(
						"FETCH ALL FROM rb_legacy_cur",
					);
					expect(orderedFetch.rows).toEqual([{ resource_id: null }]);
					expect(legacyFetch.rows).toEqual([{ resource_id: "proj_1" }, { resource_id: "proj_2" }]);
					await tx1.query("CLOSE rb_ordered_cur");
					await tx1.query("CLOSE rb_legacy_cur");
					await tx1.query("ROLLBACK");

					// Sub-case 2: SET LOCAL search_path change with unqualified table names.
					const spCtx: PostgresAdapterContext = {
						...fx.context,
						resourceTable: `"project"`,
						ownerTable: `"project_rolebook_owner"`,
						memberTable: `"project_rolebook_member"`,
					};
					await tx1.query("BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY");
					await tx1.query(`SET LOCAL search_path = "${sNullMoved}"`);
					const spProof = await proveOrderedCandidatePlan(poolExecutor(tx1), spCtx);
					expect(spProof.accepted).toBe(true);
					expect(spProof.relations).toBeDefined();
					if (!spProof.relations) throw new Error("expected proof relations");
					await tx1.query(
						`DECLARE rb_ordered_sp_cur CURSOR FOR ${bindForCursor(orderedSqlFor(spCtx, spProof.relations))}`,
					);
					await tx1.query(
						`DECLARE rb_legacy_sp_cur CURSOR FOR ${bindForCursor(qualifiedLegacySql(`"project_rolebook_owner"`, `"project_rolebook_member"`, `"project"`))}`,
					);
					await tx1.query("SET LOCAL search_path = pg_catalog");
					const spInvalidated = await tx1.query<{ rel: string | null }>(
						`SELECT pg_catalog.to_regclass('"project"') AS rel`,
					);
					expect(spInvalidated.rows[0]?.rel).toBe(null);
					const orderedSpFetch = await tx1.query<{ resource_id: string | null }>(
						"FETCH ALL FROM rb_ordered_sp_cur",
					);
					const legacySpFetch = await tx1.query<{ resource_id: string | null }>(
						"FETCH ALL FROM rb_legacy_sp_cur",
					);
					expect(orderedSpFetch.rows).toEqual([{ resource_id: null }]);
					expect(legacySpFetch.rows).toEqual([
						{ resource_id: "proj_1" },
						{ resource_id: "proj_2" },
					]);
					await tx1.query("CLOSE rb_ordered_sp_cur");
					await tx1.query("CLOSE rb_legacy_sp_cur");
					await tx1.query("ROLLBACK");
				} finally {
					await tx1.query("ROLLBACK").catch(() => undefined);
					tx1.release();
					tx2.release();
				}
			} finally {
				await fx.pool.query(
					`DROP SCHEMA IF EXISTS "${sNull}" CASCADE; DROP SCHEMA IF EXISTS "${sNullMoved}" CASCADE;`,
				);
			}
			// P2: application-table SELECT privileges (both tenant_id and id) remain enforced in both proof and ordered candidate read.
			const roleRow = (
				await fx.pool.query<{ rolsuper: boolean }>(
					`SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user`,
				)
			).rows[0];
			if (!roleRow?.rolsuper) {
				const permSchema = `rbperm_${suffix}`;
				try {
					await fx.pool.query(`
						CREATE SCHEMA "${permSchema}";
						CREATE TABLE "${permSchema}"."perm_project" (tenant_id text NOT NULL, id text COLLATE "C" NOT NULL, secret text NOT NULL DEFAULT 'top-secret', PRIMARY KEY (tenant_id, id));
						CREATE TABLE "${permSchema}"."perm_project_rolebook_owner" (tenant_id text NOT NULL, resource_id text COLLATE "C" NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL, secret text NOT NULL DEFAULT 'top-secret', PRIMARY KEY (tenant_id, resource_id));
						CREATE INDEX ON "${permSchema}"."perm_project_rolebook_owner" (tenant_id, subject_type, subject_id, resource_id);
						CREATE TABLE "${permSchema}"."perm_project_rolebook_member" (tenant_id text NOT NULL, resource_id text COLLATE "C" NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL, role text NOT NULL, secret text NOT NULL DEFAULT 'top-secret', PRIMARY KEY (tenant_id, resource_id, subject_type, subject_id));
						CREATE INDEX ON "${permSchema}"."perm_project_rolebook_member" (tenant_id, subject_type, subject_id, resource_id);
						INSERT INTO "${permSchema}"."perm_project_rolebook_owner" (tenant_id, resource_id, subject_type, subject_id)
						VALUES ('${FLAT_TENANT}', '${flatId(3001)}', 'user', 'alice');
					`);
					const permCtx: PostgresAdapterContext = {
						...fx.context,
						resourceTable: `"${permSchema}"."perm_project"`,
						ownerTable: `"${permSchema}"."perm_project_rolebook_owner"`,
						memberTable: `"${permSchema}"."perm_project_rolebook_member"`,
					};
					const tx1 = await fx.pool.connect();
					const tx2 = await fx.pool.connect();
					const tx3 = await fx.pool.connect();
					try {
						// Column-level SELECT on exact legacy columns (with ungranted `secret`) works for all three tables independently and together.
						const colGrants = [
							[`"${permSchema}"."perm_project"`, `"tenant_id", "id"`],
							[
								`"${permSchema}"."perm_project_rolebook_owner"`,
								`"tenant_id", "resource_id", "subject_type", "subject_id"`,
							],
							[
								`"${permSchema}"."perm_project_rolebook_member"`,
								`"tenant_id", "resource_id", "subject_type", "subject_id", "role"`,
							],
						] as const;
						for (const [table, cols] of colGrants) {
							await tx2.query(
								`REVOKE SELECT ON ${table} FROM PUBLIC, CURRENT_USER; GRANT SELECT (${cols}) ON ${table} TO CURRENT_USER;`,
							);
							await tx2.query("BEGIN");
							await tx2.query("SAVEPOINT secret_sp");
							await expect(tx2.query(`SELECT secret FROM ${table}`)).rejects.toMatchObject({
								code: "42501",
							});
							await tx2.query("ROLLBACK TO SAVEPOINT secret_sp");
							await tx2.query("RELEASE SAVEPOINT secret_sp");
							await tx2.query("ROLLBACK");
							const colProof = await proveOrderedCandidatePlan(poolExecutor(tx2), permCtx);
							expect([table, colProof.accepted]).toEqual([table, true]);
							const colOrdered = await listOrderedCandidatesInTransaction(
								permCtx,
								listInput({ principals: [FLAT_ACTOR], limit: 1 }),
								undefined,
								true,
								recording(poolExecutor(tx2).query).sql,
								colProof,
							);
							const colLegacy = await listOrderedCandidatesInTransaction(
								permCtx,
								listInput({ principals: [FLAT_ACTOR], limit: 1 }),
								undefined,
								true,
								recording(poolExecutor(tx2).query).sql,
							);
							expect([table, colOrdered]).toEqual([table, colLegacy]);
							expect([table, colOrdered]).toEqual([
								table,
								{
									candidates: [{ resourceId: flatId(3001), cursor: flatId(3001) }],
									exhausted: true,
								},
							]);
						}
						await tx1.query("BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY");
						const proof = await proveOrderedCandidatePlan(poolExecutor(tx1), permCtx);
						expect(proof.accepted).toBe(true);
						expect(proof.relations).toBeDefined();
						await tx2.query(
							`REVOKE SELECT ON "${permSchema}"."perm_project" FROM PUBLIC, CURRENT_USER`,
						);
						for (const useProof of [proof, undefined] as const) {
							await tx1.query("SAVEPOINT perm_sp");
							await expect(
								listOrderedCandidatesInTransaction(
									permCtx,
									listInput({ principals: [FLAT_ACTOR], limit: 1 }),
									undefined,
									true,
									recording(poolExecutor(tx1).query).sql,
									useProof,
								),
							).rejects.toMatchObject({ code: "42501" });
							await tx1.query("ROLLBACK TO SAVEPOINT perm_sp");
							await tx1.query("RELEASE SAVEPOINT perm_sp");
						}
						await tx1.query("ROLLBACK");
						await tx2.query(`GRANT SELECT (id) ON "${permSchema}"."perm_project" TO CURRENT_USER`);
						await tx3.query("BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY");
						await tx3.query("SAVEPOINT id_only_proof");
						await expect(
							proveOrderedCandidatePlan(poolExecutor(tx3), permCtx),
						).rejects.toMatchObject({ code: "42501" });
						await tx3.query("ROLLBACK TO SAVEPOINT id_only_proof");
						await tx3.query("RELEASE SAVEPOINT id_only_proof");
						for (const useProof of [proof, undefined] as const) {
							await tx3.query("SAVEPOINT id_only_sp");
							await expect(
								listOrderedCandidatesInTransaction(
									permCtx,
									listInput({ principals: [FLAT_ACTOR], limit: 1 }),
									undefined,
									true,
									recording(poolExecutor(tx3).query).sql,
									useProof,
								),
							).rejects.toMatchObject({ code: "42501" });
							await tx3.query("ROLLBACK TO SAVEPOINT id_only_sp");
							await tx3.query("RELEASE SAVEPOINT id_only_sp");
						}
						await tx3.query("ROLLBACK");
						await tx2.query(
							`GRANT SELECT (tenant_id) ON "${permSchema}"."perm_project" TO CURRENT_USER`,
						);
						const restoredProof = await proveOrderedCandidatePlan(poolExecutor(tx2), permCtx);
						expect(restoredProof.accepted).toBe(true);
						expect(restoredProof.relations).toBeDefined();
						const orderedPage = await listOrderedCandidatesInTransaction(
							permCtx,
							listInput({ principals: [FLAT_ACTOR], limit: 1 }),
							undefined,
							true,
							recording(poolExecutor(tx2).query).sql,
							restoredProof,
						);
						const legacyPage = await listOrderedCandidatesInTransaction(
							permCtx,
							listInput({ principals: [FLAT_ACTOR], limit: 1 }),
							undefined,
							true,
							recording(poolExecutor(tx2).query).sql,
						);
						expect(orderedPage).toEqual(legacyPage);
						expect(orderedPage).toEqual({
							candidates: [{ resourceId: flatId(3001), cursor: flatId(3001) }],
							exhausted: true,
						});
						await tx2.query(
							`REVOKE SELECT ON "${permSchema}"."perm_project_rolebook_member" FROM PUBLIC, CURRENT_USER; GRANT SELECT ("tenant_id", "resource_id", "subject_type", "subject_id") ON "${permSchema}"."perm_project_rolebook_member" TO CURRENT_USER;`,
						);
						await tx3.query("BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY");
						await tx3.query("SAVEPOINT missing_member_role_priv");
						await expect(
							proveOrderedCandidatePlan(poolExecutor(tx3), permCtx),
						).rejects.toMatchObject({ code: "42501" });
						await tx3.query("ROLLBACK TO SAVEPOINT missing_member_role_priv");
						await tx3.query("RELEASE SAVEPOINT missing_member_role_priv");
						await tx3.query("ROLLBACK");
					} finally {
						await tx1.query("ROLLBACK").catch(() => undefined);
						await tx3.query("ROLLBACK").catch(() => undefined);
						tx1.release();
						tx2.release();
						tx3.release();
					}
				} finally {
					await fx.pool.query(`DROP SCHEMA IF EXISTS "${permSchema}" CASCADE`);
				}
			}
		},
		CASE_TIMEOUT,
	);

	test(
		"a database error while proving propagates and no candidate read follows",
		async () => {
			const fixture = await main();
			await rolledBack(fixture, async (client, own) => {
				await client.query("SELECT 1 / 0").catch(() => undefined);
				await expect(proveOrderedCandidatePlan(own, fixture.context)).rejects.toMatchObject({
					code: "25P02",
				});
			});
		},
		CASE_TIMEOUT,
	);

	test(
		"walks at limit 100: legacy, ordered and alternating pages return the same grants",
		async () => {
			const fixture = await main();
			const legacy = fixture.listing("legacy");
			const ordered = fixture.listing("ordered");
			const alternating = [fixture.listing("legacy"), fixture.listing("ordered")] as const;
			const walks = [
				await walk(() => legacy, 100),
				await walk(() => ordered, 100),
				await walk((request) => alternating[(request % 2) as 0 | 1], 100),
			];
			const expected = { ids: [...fixture.seed.expectedGrants], requests: 101 };
			for (const result of walks) expect(result).toEqual(expected);
			expect(ordered.ran.ordered > 0).toBe(fixture.accepted);
			expect(ordered.ran.legacy > 0).toBe(!fixture.accepted);
			expect(ordered.ran.ordered + ordered.ran.legacy).toBe(legacy.ran.legacy);
			expect(alternating[1].ran.ordered > 0).toBe(fixture.accepted);
			expect(alternating[0].ran.ordered).toBe(0);
		},
		CASE_TIMEOUT,
	);

	// A listing page has two seconds. With 65 principals, scanning the expired prefix in one page can
	// miss that on a slow server, so 63 groups list without the prefix here. The next test takes 65
	// principals across it, below the page deadline.
	for (const { extraGroups, expiredPrefix, requests } of [
		{ extraGroups: 15, expiredPrefix: true, requests: 3 },
		{ extraGroups: 63, expiredPrefix: false, requests: 2 },
	])
		test(
			`${extraGroups} more groups: the first 50 grants and requests are the same`,
			async () => {
				const fixture = await prepare(extraGroups, expiredPrefix);
				try {
					const legacy = fixture.listing("legacy");
					const ordered = fixture.listing("ordered");
					const expected = await walk(() => legacy, 25, 50);
					expect(expected).toEqual({ ids: fixture.seed.expectedGrants.slice(0, 50), requests });
					expect(await walk(() => ordered, 25, 50)).toEqual(expected);
					expect(ordered.ran.ordered > 0).toBe(fixture.accepted);
				} finally {
					await fixture.dispose();
				}
			},
			CASE_TIMEOUT,
		);

	test(
		"65 principals read the same candidates across the expired prefix",
		async () => {
			const fixture = await prepare(63);
			try {
				const principals = [FLAT_ACTOR, ...fixture.seed.groups];
				expect(principals).toHaveLength(65);
				await rolledBack(fixture, async (_client, own) => {
					const proof = await proveOrderedCandidatePlan(own, fixture.context);
					expect(proof.accepted).toBe(fixture.accepted);
					const legacySql = legacyUnionSql(fixture.schema);
					const provedSql = proof.relations
						? orderedSqlFor(fixture.context, proof.relations)
						: legacySql;
					/** Follow candidate cursors from the first row to 50 rows past the prefix. */
					const scan = async (statement: string, use?: OrderedCandidateProof) => {
						const pages = [];
						let cursor: string | undefined;
						for (let read = 0; read < 3050; read += 200) {
							const { sql, statements } = recording(own.query);
							const page = await listOrderedCandidatesInTransaction(
								fixture.context,
								listInput({
									principals,
									limit: Math.min(200, 3050 - read),
									...(cursor === undefined ? {} : { cursor }),
								}),
								undefined,
								true,
								sql,
								use,
							);
							expect(statements.at(-1)?.sql).toBe(statement);
							expect(page.exhausted).toBe(false);
							pages.push(page);
							cursor = page.nextCursor;
						}
						return pages;
					};
					const expected = await scan(legacySql);
					expect(await scan(provedSql, proof)).toEqual(expected);
					// Every expired row stays a candidate, then the first 50 grants follow.
					expect(
						expected.flatMap((page) => page.candidates.map((entry) => entry.resourceId)),
					).toEqual([...flatAllIds().slice(0, 3000), ...fixture.seed.expectedGrants.slice(0, 50)]);
				});
			} finally {
				await fixture.dispose();
			}
		},
		CASE_TIMEOUT,
	);

	test(
		"proving in every batch fails the driver-call stop check",
		async () => {
			const fixture = await main();
			// The first useful page at limit 25: an empty prefix page, then 25 grants, in 17 batches.
			const measure = async (plan: Plan) => {
				const listing = fixture.listing(plan);
				fixture.counter.reset();
				const { ids, requests } = await walk(() => listing, 25, 25);
				const counts = await fixture.counter.settledCounts();
				expect(ids).toEqual(fixture.seed.expectedGrants.slice(0, 25));
				expect(counts.failures).toBe(0);
				expect(counts.buckets.candidate).toBe(listing.ran.legacy);
				return {
					requests,
					batches: listing.ran.ordered + listing.ran.legacy,
					proofs: counts.buckets.unclassified - listing.ran.ordered,
					calls: counts.total,
				};
			};
			const legacy = await measure("legacy");
			const ordered = await measure("ordered");
			const eachBatch = await measure("each-batch");
			// A page costs 21 calls and a batch 22. A proof is one query and one timeout update, so
			// proving in each of 17 batches takes the batches from 374 calls to 408, and the whole
			// listing from 416 to 450. Proving once for each of the 2 pages takes it to 420.
			expect(legacy).toEqual({ requests: 2, batches: 17, proofs: 0, calls: 2 * 21 + 17 * 22 });
			expect(eachBatch).toEqual({
				requests: 2,
				batches: 17,
				proofs: 17,
				calls: legacy.calls + 17 * 2,
			});
			expect(ordered).toEqual({ requests: 2, batches: 17, proofs: 2, calls: legacy.calls + 2 * 2 });
			// The stop check: at most one proof for each page over the legacy scan.
			const passes = ({ calls, requests }: typeof legacy) => calls <= legacy.calls + requests * 2;
			expect(passes(ordered)).toBe(true);
			expect(passes(eachBatch)).toBe(false);
		},
		CASE_TIMEOUT,
	);
});

server("ordered candidates: corrupt evidence is refused as before", () => {
	const faults = ["owner deleted", "decoder throws"] as const;
	for (const fault of faults)
		for (const target of [flatId(1), flatId(3001)])
			test(
				`${fault} at ${target}`,
				async () => {
					const fixture = await prepare();
					try {
						if (fault === "owner deleted") {
							const removed = await fixture.pool.query(
								`DELETE FROM ${trustedTable(fixture.schema, "project_rolebook_owner")} WHERE tenant_id = $1 AND resource_id = $2`,
								[FLAT_TENANT, target],
							);
							expect(removed.rowCount).toBe(1);
						}
						const refusal = async (plan: Plan) => {
							const decoder: Decoder = { target, failures: 0 };
							const listing = fixture.listing(
								plan,
								fault === "decoder throws" ? decoder : undefined,
							);
							let requests = 0;
							try {
								await walk(() => {
									requests += 1;
									return listing;
								}, 25);
							} catch (error) {
								if (!(error instanceof AccessListingUnavailableError)) throw error;
								expect(listing.ran.ordered > 0).toBe(plan === "ordered" && fixture.accepted);
								const { code, reason } = error;
								return { code, reason, requests, decoderFailures: decoder.failures };
							}
							throw new Error("the listing answered over corrupt evidence");
						};
						const expected = {
							code: "ACCESS_LISTING_UNAVAILABLE",
							reason: "snapshot_unavailable",
							requests: target === flatId(1) ? 1 : 2,
							// A refused request is three page attempts, each decoding the target once.
							decoderFailures: fault === "decoder throws" ? 3 : 0,
						};
						expect(await refusal("legacy")).toEqual(expected as never);
						expect(await refusal("ordered")).toEqual(expected as never);
					} finally {
						await fixture.dispose();
					}
				},
				CASE_TIMEOUT,
			);
});
