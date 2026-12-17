import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
/**
 * The bounded local table inventory of the combined catalog inspection (internal, increment
 * 1B.2d.3): the pure classifier over synthesized entries in both dialects (every recognized group,
 * partial and uncorroborated lookalikes, precedence), and both readers at their budgets, with
 * malformed or inconsistent evidence. PostgreSQL readers run on a statement function returning
 * shaped rows (the live census is exercised in the PostgreSQL catalog inspection suite); SQLite
 * readers run on in-memory databases.
 */
import { ConsistencyUnavailableError } from "@rolebook/sharing";
import {
	classifyInventory,
	INVENTORY_BUDGET,
	type InventoryEntry,
	inventoryPostgres,
	inventoryScope,
	inventorySqlite,
	rolebookOwned,
	unplannedIncomingPostgres,
	unplannedIncomingSqlite,
} from "../src/membership-catalog-inventory.js";
import type { Row } from "../src/membership-evidence.js";

const table = (
	name: string,
	columns: readonly string[] | null = [],
	indexes: InventoryEntry["indexes"] = null,
	schema = "s",
): InventoryEntry => ({
	schema,
	name,
	kind: "table",
	columns: columns === null ? null : new Set(columns),
	indexes,
});

const SUBJECT = ["tenant_id", "resource_id", "subject_type", "subject_id"];
const FAMILY = [
	"_rolebook_owner",
	"_rolebook_member",
	"_rolebook_invitation",
	"_rolebook_audit",
	"_rolebook_idempotency",
	"_rolebook_lifecycle",
	"_rolebook_revision_floor",
	"_rolebook_import_receipt",
];
const family = (prefix: string, schema = "s") =>
	FAMILY.map((suffix) =>
		table(
			`${prefix}${suffix}`,
			suffix === "_rolebook_owner" || suffix === "_rolebook_member" ? SUBJECT : [],
			null,
			schema,
		),
	);

const control = (prefix: string) => [
	table(`${prefix}_descriptor_profile`, ["profile_id", "sharing_table_prefix"]),
	table(`${prefix}_tenant_writer_barrier`, ["tenant_id"]),
	table(`${prefix}_hierarchy_admission`, ["tenant_id"]),
];

const APPROVAL_COLUMNS = [
	"seq",
	"id",
	"tenant",
	"request_key",
	"status",
	"policy_id",
	"subject_type",
	"subject_id",
	"expires_at_ms",
	"grant_expires_at_ms",
	"document",
];
const approvalIndexes = (tenant = ["tenant", "seq"], key = ["request_key"]) =>
	new Map([
		["x_approval_request_tenant_idx", tenant],
		["x_approval_request_key_idx", key],
	]);
const approval = table("x_approval_request", APPROVAL_COLUMNS, approvalIndexes());

/** Same suffixes and one plausible table are insufficient without the companions' columns. */
const lookalikes = [
	[
		table("x_access_subscription_v1", ["environment_id", "subscription_id", "tenant_id"]),
		table("x_access_cursor_v1"),
		table("x_access_delivery_v1"),
	],
	[
		table("x_receipt_v1", [
			"environment_id",
			"scope_id",
			"actor_id",
			"idempotency_key",
			"payload_digest",
		]),
		table("x_outbox_v1"),
		table("x_dead_v1"),
		table("x_actions_v1"),
	],
	[
		table("x_governance_request", ["tenant_id", "request_id"]),
		table("x_governance_approval"),
		table("x_governance_owner_consent"),
		table("x_governance_outcome"),
	],
	[
		table("x_delegation_grant_v1"),
		table("x_delegated_outcome_v1"),
		table("x_delegation_audit_v1"),
		table("x_delegation_write_idempotency_v1"),
		table("x_decision_event_v1", ["tenant_id", "decision_id"]),
	],
	[
		table("x_policy_version"),
		table("x_policy_active", ["singleton", "generation", "digest"]),
		table("x_policy_activation"),
		table("x_tenant_role"),
		table("x_tenant_role_revision"),
		table("x_policy_audit"),
		table("x_policy_header"),
		table("x_policy_catalog"),
	],
];

describe("scope", () => {
	test("reserves non-application names, every family prefix and the control prefix", () => {
		const scope = inventoryScope({
			relations: [
				{ name: "user", content: "source_user" },
				{ name: "documents", content: "application_data" },
				{ name: "rb_docs_rolebook_owner", content: "sharing_owner" },
			],
			families: [{ storage: { sharingTablePrefix: "rb_docs" } }],
			control: { prefix: "rolebook" },
		});
		expect(scope).toEqual({
			names: ["user", "rb_docs_rolebook_owner"],
			prefixes: ["rb_docs_rolebook_", "rolebook_"],
		});
		expect(Object.isFrozen(scope.names) && Object.isFrozen(scope.prefixes)).toBe(true);
	});
});

describe("classification", () => {
	test("nothing unplanned: no finding", () => {
		for (const dialect of ["postgres", "sqlite"] as const)
			expect(classifyInventory([], dialect)).toBeUndefined();
	});

	test("a complete corroborated family is an extra family; anything less is unproven", () => {
		for (const dialect of ["postgres", "sqlite"] as const) {
			expect(classifyInventory(family("rb_other"), dialect)).toBe("extra_family");
			expect(classifyInventory(family("rb_other").slice(1), dialect)).toBe("boundary_unproven");
			// Owner without its subject columns: a lookalike, not a family.
			const lookalike = family("rb_other").map((entry) =>
				entry.name.endsWith("_owner") ? table(entry.name, ["tenant_id"]) : entry,
			);
			expect(classifyInventory(lookalike, dialect)).toBe("boundary_unproven");
			// Metadata not read: never a family.
			const unread = family("rb_other").map((entry) => table(entry.name, null));
			expect(classifyInventory(unread, dialect)).toBe("boundary_unproven");
			// Split across schemas: two partial groups.
			const split = [...family("rb_other").slice(0, 4), ...family("rb_other", "t").slice(4)];
			expect(classifyInventory(split, dialect)).toBe("boundary_unproven");
			// A bare suffix (no prefix) belongs to no group but is still reserved.
			expect(classifyInventory([table("_rolebook_owner", SUBJECT)], dialect)).toBe(
				"boundary_unproven",
			);
			// One reserved name of any kind is enough.
			for (const name of ["x_rolebook_audit", "rblm_notes", "rolebook_membership"])
				expect(
					classifyInventory(
						[{ schema: "s", name, kind: "other", columns: null, indexes: null }],
						dialect,
					),
				).toBe("boundary_unproven");
			expect(classifyInventory([{ ...table("anything"), reserved: true }], dialect)).toBe(
				"boundary_unproven",
			);
		}
	});

	test("another control profile, or the legacy admission, is an extra control", () => {
		for (const dialect of ["postgres", "sqlite"] as const) {
			expect(classifyInventory(control("other"), dialect)).toBe("extra_control");
			// A partial profile is refused on its characteristic columns, never on its name alone.
			expect(classifyInventory(control("other").slice(0, 2), dialect)).toBeUndefined();
			expect(
				classifyInventory(
					[
						table("other_descriptor_profile", [
							"sharing_table_prefix",
							"resource_type",
							"descriptor_binding",
							"profile_id",
						]),
					],
					dialect,
				),
			).toBe("boundary_unproven");
			expect(
				classifyInventory(
					[table("other_tenant_writer_barrier", ["tenant_id", "revision", "enrollment_lifecycle"])],
					dialect,
				),
			).toBe("boundary_unproven");
			expect(
				classifyInventory([table("rolebook_hierarchy_admission", ["tenant_id"])], dialect),
			).toBe("extra_control");
			expect(classifyInventory([table("rolebook_hierarchy_admission", ["x"])], dialect)).toBe(
				"boundary_unproven",
			);
			expect(classifyInventory([table("rolebook_hierarchy_admission", null)], dialect)).toBe(
				"boundary_unproven",
			);
		}
	});

	test("partial extension groups are refused on a table's signature; lookalike names are not", () => {
		for (const dialect of ["postgres", "sqlite"] as const) {
			for (const [i, entries] of lookalikes.entries()) {
				const group =
					i === 0 && dialect === "sqlite" ? [...entries, table("x_access_position_v1")] : entries;
				// Only SQLite's subscription signature is complete among the lookalikes.
				expect([i, classifyInventory(group, dialect)]).toEqual([
					i,
					i === 0 && dialect === "sqlite" ? "boundary_unproven" : undefined,
				]);
				expect(classifyInventory(group.slice(1), dialect)).toBeUndefined();
			}
			for (const signed of [
				table("x_policy_active", ["singleton", "generation", "digest", "activated_at"]),
				table("x_tenant_role_revision", ["tenant_id", "revision"]),
				table("x_dead_v1", [
					"environment_id",
					"event_id",
					"generation",
					"reason",
					"quarantined_at",
				]),
			])
				expect([signed.name, classifyInventory([signed], dialect)]).toEqual([
					signed.name,
					"boundary_unproven",
				]);
			// A bare suffix is not a group member.
			expect(
				classifyInventory([table("_tenant_role_revision", ["tenant_id", "revision"])], dialect),
			).toBeUndefined();
			expect(classifyInventory([approval], dialect)).toBe("unsupported_extension");
			for (const indexes of [
				null,
				new Map([["x_approval_request_tenant_idx", ["tenant", "seq"]]]),
				approvalIndexes(["tenant"]),
				approvalIndexes(["seq", "tenant"]),
				approvalIndexes(["tenant", "seq"], ["id"]),
				approvalIndexes(["tenant", "seq"], ["request_key", "id"]),
			]) {
				expect(classifyInventory([{ ...approval, indexes }], dialect)).toBe("boundary_unproven");
			}
			for (const column of APPROVAL_COLUMNS)
				expect(
					classifyInventory(
						[{ ...approval, columns: new Set(APPROVAL_COLUMNS.filter((name) => name !== column)) }],
						dialect,
					),
				).toBeUndefined();
		}
	});

	test("precedence: family, then control, then extension, then reserved; ordinary objects pass", () => {
		const extension = [approval];
		expect(classifyInventory([...extension, ...control("o"), ...family("rb_o")], "postgres")).toBe(
			"extra_family",
		);
		expect(classifyInventory([...extension, ...control("o")], "postgres")).toBe("extra_control");
		expect(classifyInventory([...extension, table("session", ["id"])], "postgres")).toBe(
			"unsupported_extension",
		);
		expect(
			classifyInventory(
				[{ schema: "s", name: "v", kind: "other", columns: null, indexes: null }],
				"postgres",
			),
		).toBeUndefined();
		expect(classifyInventory([...extension, { ...table("v"), reserved: true }], "postgres")).toBe(
			"unsupported_extension",
		);
		expect(
			classifyInventory([table("session", ["id"]), table("account", null)], "sqlite"),
		).toBeUndefined();
	});
});

/** A PostgreSQL statement function answering the inventory's three statements from fixtures. */
function pgAnswers(answers: {
	census: Row[];
	columns?: Row[];
	indexes?: Row[];
}): (sql: string, values: readonly string[]) => Promise<readonly Row[]> {
	return async (sql) => {
		if (sql.includes("pg_catalog.pg_index")) return answers.indexes ?? [];
		if (sql.includes("pg_catalog.pg_attribute")) return answers.columns ?? [];
		return answers.census;
	};
}

const censusRow = (oid: number, name: string, kind = "r", schema = "s"): Row => ({
	oid: String(oid),
	schema,
	name,
	kind,
});

describe("the PostgreSQL reader", () => {
	const planned = [{ schema: "s", name: "planned", oid: "1" }];

	test("only planned objects: no finding; ordinary objects pass, candidates classified from their metadata", async () => {
		expect(await inventoryPostgres(pgAnswers({ census: [censusRow(1, "planned")] }), planned)).toBe(
			undefined,
		);
		expect(
			await inventoryPostgres(
				pgAnswers({ census: [censusRow(1, "planned"), censusRow(2, "notes")] }),
				planned,
			),
		).toBeUndefined();
		// A reserved name, a planned bare name in another schema, a planned prefix, TEMP.
		const scope = { names: ["planned"], prefixes: ["rb_x_rolebook_"] };
		for (const row of [
			censusRow(2, "rblm_notes", "v"),
			censusRow(2, "planned", "r", "other"),
			censusRow(2, "rb_x_rolebook_anything", "S"),
			censusRow(2, "anything", "r", "rolebook_membership"),
			{ ...censusRow(2, "scratch"), temp: true },
		])
			expect([
				row,
				await inventoryPostgres(
					pgAnswers({ census: [censusRow(1, "planned"), row] }),
					planned,
					scope,
				),
			]).toEqual([row, "boundary_unproven"]);
		const census = [
			censusRow(1, "planned"),
			censusRow(2, "x_approval_request"),
			censusRow(3, "x_approval_request_seq_seq", "S"),
		];
		const columns = APPROVAL_COLUMNS.map((name) => ({ relation: "2", name }));
		for (const [signature, expected] of [
			[approvalIndexes(), "unsupported_extension"],
			[approvalIndexes(["seq", "tenant"]), "boundary_unproven"],
			[approvalIndexes(["tenant", "seq"], ["id"]), "boundary_unproven"],
		] as const) {
			const indexes = [...signature]
				.flatMap(([name, keys]) =>
					keys.map((column_name, i) => ({ relation: "2", name, column_name, ordinal: i + 1 })),
				)
				.reverse();
			expect(await inventoryPostgres(pgAnswers({ census, columns, indexes }), planned)).toBe(
				expected,
			);
		}
		// A sequence named after a group member is an ordinary object.
		const stray = [censusRow(1, "planned"), censusRow(4, "y_approval_request_seq_seq", "S")];
		expect(await inventoryPostgres(pgAnswers({ census: stray }), planned)).toBeUndefined();
	});

	test("budgets: objects, candidates and metadata rows", async () => {
		const many = Array.from({ length: INVENTORY_BUDGET.objects + 1 }, (_, index) =>
			censusRow(index + 10, `t${index}`),
		);
		expect(await inventoryPostgres(pgAnswers({ census: many }), [])).toBe("boundary_unproven");
		const candidates = Array.from({ length: INVENTORY_BUDGET.candidates + 1 }, (_, index) =>
			censusRow(index + 10, `p${index}_rolebook_owner`),
		);
		expect(await inventoryPostgres(pgAnswers({ census: candidates }), [])).toBe(
			"boundary_unproven",
		);
		const one = [censusRow(10, "p_rolebook_owner")];
		const wide = Array.from({ length: INVENTORY_BUDGET.metadataRows + 1 }, (_, index) => ({
			relation: "10",
			name: `c${index}`,
		}));
		expect(await inventoryPostgres(pgAnswers({ census: one, columns: wide }), [])).toBe(
			"boundary_unproven",
		);
		const half = wide.slice(0, INVENTORY_BUDGET.metadataRows);
		expect(
			await inventoryPostgres(
				pgAnswers({ census: one, columns: half, indexes: [{ relation: "10", name: "i" }] }),
				[],
			),
		).toBe("boundary_unproven");
	});

	test("inconsistent evidence throws", async () => {
		const cases: [Row[], { schema: string; name: string; oid: string }[], Row[]?][] = [
			[[], planned],
			[[censusRow(1, "moved")], planned],
			[[censusRow(1, "planned", "v")], planned],
			[[censusRow(1, "planned"), censusRow(1, "planned")], planned],
			[[{ ...censusRow(2, "x"), oid: "0" }], []],
			[[{ ...censusRow(2, "x"), name: 1 }], []],
			[[censusRow(2, "p_rolebook_owner")], [], [{ relation: "3", name: "c" }]],
			[[censusRow(2, "p_rolebook_owner")], [], [{ relation: "2", name: null }]],
		];
		for (const [census, identities, columns] of cases)
			await expect(
				inventoryPostgres(pgAnswers({ census, columns: columns ?? [] }), identities),
			).rejects.toThrow(ConsistencyUnavailableError);
		await expect(
			inventoryPostgres(pgAnswers({ census: [] }), [...planned, ...planned]),
		).rejects.toThrow(ConsistencyUnavailableError);
		await expect(
			inventoryPostgres(pgAnswers({ census: [] }), [
				{ schema: "s", name: "x", oid: null as never },
			]),
		).rejects.toThrow(ConsistencyUnavailableError);
	});
});

function sqliteQuery(db: Database) {
	return async (sql: string, values: readonly string[]): Promise<readonly Row[]> => {
		const statement = db.prepare(sql);
		try {
			return statement.all(...(values as never[])) as Row[];
		} finally {
			statement.finalize();
		}
	};
}

describe("the SQLite reader", () => {
	const planned = [{ schema: "main", name: "planned", oid: null }];
	const fresh = () => {
		const db = new Database(":memory:");
		db.exec("CREATE TABLE planned (id TEXT)");
		return db;
	};

	test("database_list cannot inherit a valid main row", async () => {
		const query = sqliteQuery(fresh());
		const proto = Object.create(Array.prototype);
		proto[0] = { seq: 0, name: "main", file: "" };
		const rows = Object.setPrototypeOf(new Array(1), proto);
		const run = inventorySqlite(
			async (sql, values) => (sql === "PRAGMA database_list" ? rows : query(sql, values)),
			planned,
		);
		await expect(run).rejects.toThrow(ConsistencyUnavailableError);
		await expect(run).rejects.toMatchObject({ reason: "dependency_unavailable" });
	});

	test("sparse census and database rows are unavailable evidence", async () => {
		const sparse: Row[] = [];
		sparse.length = 1;
		const query = sqliteQuery(fresh());
		for (const marker of ["PRAGMA database_list", "main.sqlite_schema", "temp.sqlite_schema"]) {
			await expect(
				inventorySqlite(
					async (sql, values) => (sql.includes(marker) ? sparse : query(sql, values)),
					planned,
				),
			).rejects.toThrow(ConsistencyUnavailableError);
		}
		await expect(inventoryPostgres(async () => sparse, [])).rejects.toThrow(
			ConsistencyUnavailableError,
		);
	});

	test("database_list must identify main exactly once and validate every attachment", async () => {
		const db = fresh();
		db.exec("ATTACH ':memory:' AS aux");
		const query = sqliteQuery(db);
		const main = { seq: 0n, name: "main", file: "" };
		const aux = { seq: 2, name: "aux", file: "" };
		for (const rows of [
			[],
			[aux],
			[{ ...main, seq: 2 }],
			[main, { ...aux, seq: 0 }],
			[main, { ...aux, name: "main" }],
			[main, aux, { ...aux, seq: 3 }],
			[main, { ...aux, seq: "2" }],
			[main, { ...aux, file: null }],
			[main, { ...aux, name: 1 }],
			[main, { ...aux, seq: -1 }],
		]) {
			await expect(
				inventorySqlite(
					async (sql, values) => (sql === "PRAGMA database_list" ? rows : query(sql, values)),
					planned,
				),
			).rejects.toThrow(ConsistencyUnavailableError);
		}
		db.close();
	});

	test("planned only; bookkeeping exempt; ordinary objects pass; reserved, TEMP, attached and folded names", async () => {
		const db = fresh();
		expect(await inventorySqlite(sqliteQuery(db), planned)).toBeUndefined();
		db.exec(
			"CREATE TABLE seq (id INTEGER PRIMARY KEY AUTOINCREMENT); INSERT INTO seq DEFAULT VALUES; ANALYZE",
		);
		expect(
			await inventorySqlite(sqliteQuery(db), [
				...planned,
				{ schema: "main", name: "SEQ", oid: null },
			]),
		).toBeUndefined();
		const unknown = fresh();
		unknown.exec("CREATE VIEW v AS SELECT 1; CREATE TABLE session (id TEXT)");
		expect(await inventorySqlite(sqliteQuery(unknown), planned)).toBeUndefined();
		for (const ddl of [
			"CREATE VIEW RBLM_V AS SELECT 1",
			"CREATE TABLE Planned_Elsewhere_Rolebook_Owner (id TEXT)",
			"CREATE TABLE _rolebook_owner (id TEXT)",
			"CREATE TABLE rolebook_reconciliation (id TEXT)",
			"CREATE TABLE app_x (id TEXT)",
			"CREATE TABLE Rb_P_anything (id TEXT)",
		]) {
			const reserved = fresh();
			reserved.exec(ddl);
			expect([
				ddl,
				await inventorySqlite(sqliteQuery(reserved), planned, {
					names: ["App_X"],
					prefixes: ["rb_p_"],
				}),
			]).toEqual([ddl, "boundary_unproven"]);
			reserved.close();
		}
		const temp = fresh();
		temp.exec("CREATE TEMP TABLE t (id TEXT)");
		expect(await inventorySqlite(sqliteQuery(temp), planned)).toBe("boundary_unproven");
		const attached = fresh();
		attached.exec("ATTACH ':memory:' AS aux");
		expect(await inventorySqlite(sqliteQuery(attached), planned)).toBe("boundary_unproven");
		const approval = fresh();
		approval.exec(
			"CREATE TABLE X_Approval_Request (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT, tenant TEXT, request_key TEXT, status TEXT, policy_id TEXT, subject_type TEXT, subject_id TEXT, expires_at_ms INTEGER, grant_expires_at_ms INTEGER, document TEXT); CREATE INDEX x_approval_request_tenant_idx ON X_Approval_Request (tenant); CREATE INDEX X_APPROVAL_REQUEST_KEY_IDX ON X_Approval_Request (request_key)",
		);
		expect(await inventorySqlite(sqliteQuery(approval), planned)).toBe("boundary_unproven");
		approval.exec(
			"DROP INDEX x_approval_request_tenant_idx; CREATE INDEX x_approval_request_tenant_idx ON X_Approval_Request(tenant,seq DESC)",
		);
		expect(await inventorySqlite(sqliteQuery(approval), planned)).toBe("unsupported_extension");
		approval.exec(
			"DROP INDEX x_approval_request_key_idx; CREATE INDEX x_approval_request_key_idx ON X_Approval_Request(lower(request_key))",
		);
		expect(await inventorySqlite(sqliteQuery(approval), planned)).toBe("boundary_unproven");
		const virtual = fresh();
		virtual.exec("CREATE VIRTUAL TABLE p_rolebook_owner USING fts5(a)");
		expect(await inventorySqlite(sqliteQuery(virtual), planned)).toBe("boundary_unproven");
	});

	test("budgets: candidates, metadata rows and names", async () => {
		const db = fresh();
		for (let index = 0; index <= INVENTORY_BUDGET.candidates; index++)
			db.exec(`CREATE TABLE p${index}_rolebook_owner (id TEXT)`);
		expect(await inventorySqlite(sqliteQuery(db), planned)).toBe("boundary_unproven");
		const wide = fresh();
		const columns = Array.from({ length: 2_000 }, (_, index) => `c${index} TEXT`).join(", ");
		for (let index = 0; index < 5; index++)
			wide.exec(`CREATE TABLE p${index}_rolebook_owner (${columns})`);
		expect(await inventorySqlite(sqliteQuery(wide), planned)).toBe("boundary_unproven");
		const indexed = fresh();
		indexed.exec(
			`CREATE TABLE p_rolebook_owner (${Array.from({ length: 2_000 }, (_, index) => `c${index} TEXT`).join(", ")})`,
		);
		indexed.exec(
			`CREATE TABLE q_rolebook_owner (${Array.from({ length: 2_000 }, (_, index) => `c${index} TEXT`).join(", ")})`,
		);
		indexed.exec(
			`CREATE TABLE r_rolebook_owner (${Array.from({ length: 2_000 }, (_, index) => `c${index} TEXT`).join(", ")})`,
		);
		indexed.exec(
			`CREATE TABLE x_approval_request (${Array.from({ length: 2_000 }, (_, index) => `c${index} TEXT`).join(", ")})`,
		);
		for (let index = 0; index < 200; index++)
			indexed.exec(`CREATE INDEX x_approval_request_i${index} ON x_approval_request (c${index})`);
		const query = sqliteQuery(indexed);
		const counts: number[] = [];
		expect(
			await inventorySqlite(async (sql, values) => {
				const rows = await query(sql, values);
				if (sql.includes("WHERE type = 'index'")) {
					expect(sql).toEndWith("LIMIT 193");
					expect(values).toEqual(["x_approval_request"]);
					counts.push(rows.length);
				}
				return rows;
			}, planned),
		).toBe("boundary_unproven");
		// 8,000 column rows leave 192 index rows plus one overflow witness.
		expect(counts).toEqual([193]);
		const long = fresh();
		long.exec(`CREATE TABLE "${"n".repeat(INVENTORY_BUDGET.sqliteNameBytes + 1)}" (id TEXT)`);
		expect(await inventorySqlite(sqliteQuery(long), planned)).toBe("boundary_unproven");
	});

	test("the object budget counts only filtered names in main, and all of TEMP", async () => {
		// More unrelated application objects than the budget: filtered out in SQL, never counted.
		const unrelated = fresh();
		unrelated.exec("BEGIN");
		for (let index = 0; index <= INVENTORY_BUDGET.objects; index++)
			unrelated.exec(`CREATE TABLE app_${index} (id TEXT)`);
		unrelated.exec("COMMIT");
		const seen: number[] = [];
		const query = sqliteQuery(unrelated);
		expect(
			await inventorySqlite(async (sql, values) => {
				const rows = await query(sql, values);
				if (sql.includes("main.sqlite_schema WHERE type IN")) seen.push(rows.length);
				return rows;
			}, planned),
		).toBeUndefined();
		expect(seen).toEqual([1]);
		const main = fresh();
		main.exec("BEGIN");
		for (let index = 0; index < INVENTORY_BUDGET.objects; index++)
			main.exec(`CREATE VIEW rblm_v${index} AS SELECT 1`);
		main.exec("COMMIT");
		expect(await inventorySqlite(sqliteQuery(main), planned)).toBe("boundary_unproven");
		const temp = fresh();
		temp.exec("BEGIN");
		for (let index = 0; index < INVENTORY_BUDGET.objects - 1; index++)
			temp.exec(`CREATE VIEW rblm_v${index} AS SELECT 1`);
		temp.exec("COMMIT");
		temp.exec("CREATE TEMP VIEW t1 AS SELECT 1; CREATE TEMP VIEW t2 AS SELECT 1");
		expect(await inventorySqlite(sqliteQuery(temp), planned)).toBe("boundary_unproven");
	});

	test("inconsistent evidence throws", async () => {
		const db = fresh();
		const query = sqliteQuery(db);
		for (const identities of [
			[{ schema: "temp", name: "planned", oid: null }],
			[{ schema: "main", name: "planned", oid: "1" }],
			[...planned, { schema: "main", name: "PLANNED", oid: null }],
			[{ schema: "main", name: "missing", oid: null }],
		])
			await expect(inventorySqlite(query, identities)).rejects.toThrow(ConsistencyUnavailableError);
		db.exec("CREATE VIEW missing AS SELECT 1");
		await expect(
			inventorySqlite(query, [...planned, { schema: "main", name: "missing", oid: null }]),
		).rejects.toThrow(ConsistencyUnavailableError);
		const forged = async (sql: string, values: readonly string[]) =>
			sql.includes("sqlite_schema")
				? [{ ...(await query(sql, values))[0], type: "index" }]
				: query(sql, values);
		await expect(inventorySqlite(forged, planned)).rejects.toThrow(ConsistencyUnavailableError);
	});
});

describe("incoming foreign keys", () => {
	test("application roles are not Rolebook-owned; every other role is", () => {
		for (const role of ["source_user", "source_membership", "resource"])
			expect(rolebookOwned(role)).toBe(false);
		for (const role of ["ledger_bindings", "sharing_owner", "control_barrier"])
			expect(rolebookOwned(role)).toBe(true);
	});

	test("PostgreSQL: any returned row is an incoming key; the owned OIDs are bound", async () => {
		const seen: (readonly string[])[] = [];
		expect(
			await unplannedIncomingPostgres(
				async (_sql, values) => {
					seen.push(values);
					return [];
				},
				["12", "13"],
			),
		).toBe(false);
		expect(seen).toEqual([["{12,13}"]]);
		expect(await unplannedIncomingPostgres(async () => [{ found: 1 }], ["12"])).toBe(true);
	});

	test("SQLite: application children pass; children of owned or rblm_ tables refuse", async () => {
		const db = new Database(":memory:");
		db.exec(
			`CREATE TABLE "user" (id TEXT PRIMARY KEY); CREATE TABLE Rb_Binding (id TEXT PRIMARY KEY); CREATE TABLE rblm_anchor (id TEXT PRIMARY KEY); CREATE TABLE owned_child (id TEXT REFERENCES rb_binding(id)); CREATE TABLE session (id TEXT, user_id TEXT REFERENCES "user"(id)); CREATE TABLE mention (note TEXT DEFAULT 'rb_binding'); CREATE VIRTUAL TABLE search USING fts5(rb_binding)`,
		);
		const query = sqliteQuery(db);
		expect(await unplannedIncomingSqlite(query, ["rb_binding", "OWNED_CHILD"])).toBe(false);
		db.exec("CREATE TABLE note (binding TEXT REFERENCES RB_BINDING(id))");
		expect(await unplannedIncomingSqlite(query, ["rb_binding", "owned_child"])).toBe(true);
		db.exec("DROP TABLE note; CREATE TABLE note (anchor TEXT REFERENCES rblm_anchor(id))");
		expect(await unplannedIncomingSqlite(query, ["rb_binding", "owned_child"])).toBe(true);
		db.exec("DROP TABLE note; CREATE TABLE rblm_note (binding TEXT REFERENCES rb_binding(id))");
		expect(await unplannedIncomingSqlite(query, ["rb_binding", "owned_child"])).toBe(true);
		db.exec("DROP TABLE rblm_note");
		expect(await unplannedIncomingSqlite(query, ["rb_binding", "owned_child"])).toBe(false);
		db.close();
	});

	test("SQLite: budgets and unreadable names fail closed", async () => {
		const many = new Database(":memory:");
		many.exec("CREATE TABLE rb_binding (id TEXT PRIMARY KEY); BEGIN");
		for (let index = 0; index <= INVENTORY_BUDGET.objects; index++)
			many.exec(`CREATE TABLE m${index} (note TEXT DEFAULT 'rb_binding')`);
		many.exec("COMMIT");
		expect(await unplannedIncomingSqlite(sqliteQuery(many), ["rb_binding"])).toBe(true);
		many.close();
		const wide = new Database(":memory:");
		const keys = Array.from(
			{ length: 1_100 },
			(_, index) => `c${index} TEXT REFERENCES other(id)`,
		).join(", ");
		wide.exec("CREATE TABLE rb_binding (id TEXT PRIMARY KEY)");
		for (let index = 0; index < 8; index++)
			wide.exec(`CREATE TABLE w${index} (note TEXT DEFAULT 'rb_binding', ${keys})`);
		expect(await unplannedIncomingSqlite(sqliteQuery(wide), ["rb_binding"])).toBe(true);
		const query = sqliteQuery(wide);
		expect(
			await unplannedIncomingSqlite(
				async (sql, values) =>
					sql.includes("main.sqlite_schema") ? [{ rb_name: null }] : query(sql, values),
				["rb_binding"],
			),
		).toBe(true);
		wide.close();
	});
});
