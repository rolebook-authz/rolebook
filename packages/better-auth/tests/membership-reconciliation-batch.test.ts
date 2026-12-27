import { afterAll, describe, expect, test } from "bun:test";
import { ConsistencyUnavailableError } from "@rolebook/sharing";
import type { CapturedBinding } from "../src/membership-binding-config.js";
import type { Dialect, Row } from "../src/membership-evidence.js";
import { enrollmentWitness, planReconciliation } from "../src/membership-reconciliation-plan.js";
import { fixture, type FixtureOptions } from "./membership-reconciliation-fixtures.js";
import { dropScratchTemplates, requireSetupCapabilities, SETUP_CAPS } from "./pg-setup.js";

afterAll(dropScratchTemplates, 60_000);
requireSetupCapabilities("membership reconciliation batches");

const SLOT = "rolebook_batch_slot";
const unproven = { reason: "unproven" };

interface Read {
	/** The keys the statement looks up: one for a point read. */
	readonly keys: number;
	/** The rows the database returned. */
	readonly rows: number;
}

interface Scenario extends Pick<FixtureOptions, "single" | "account"> {
	/** The enrolled users. */
	readonly users?: readonly string[];
	/** Statements on the enrolled database, before arming. */
	readonly setup?: (app: string) => string[];
	/** Statements between the inspections and the first evidence read. */
	readonly beforeRead?: (app: string) => string[];
	readonly binding?: (c: CapturedBinding) => CapturedBinding;
	/** Replace the rows of the candidate statement at this position. */
	readonly tamper?: (rows: Row[], read: number) => readonly Row[];
	/** The tenure the ledger, the witness and the source all report for the first user. */
	readonly tenure?: string;
	/** Fail the statement that contains this text. */
	readonly failAt?: string;
}

const defaults = ["alice", "ben", "boss"];

/** Replaces the users that the fixture enrolled. */
function enroll(app: string, users: readonly string[], single = false, account = false) {
	const insert = (table: string, tuple: (id: string) => string) =>
		users.length ? [`INSERT INTO ${app}${table} VALUES ${users.map(tuple).join(",")}`] : [];
	const mode = single ? "single" : "membership-table";
	return [
		`DELETE FROM ${app}rb_binding`,
		...(single ? [] : [`DELETE FROM ${app}member`]),
		`DELETE FROM ${app}"user"`,
		...insert('"user"', (id) => `('${id}','a-${id}')`),
		...(single ? [] : insert("member", (id) => `('t','${id}','m-${id}','on')`)),
		...insert(
			"rb_binding",
			(id) =>
				`('dep','t','user','${id}','${mode}',1,'active',${single ? "NULL" : `'m-${id}'`},${account ? `'a-${id}'` : "NULL"})`,
		),
	];
}

/** Arms one enrolled database, recording each candidate statement. Every refusal must leave nothing. */
async function activate(dialect: Dialect, scenario: Scenario = {}) {
	const { users, setup, beforeRead, binding, tamper, tenure, failAt, ...options } = scenario;
	const pg = dialect === "postgres";
	const app = pg ? "app." : "";
	const ids = users ?? defaults;
	const reads: Read[] = [];
	let scanned = false;
	let defined = false;
	let rolledBack = false;
	let error: unknown;
	const hex = (value: string) => Buffer.from(value).toString("hex").toUpperCase();
	try {
		const w = await fixture(dialect, {
			...options,
			async beforeArm(q) {
				if (users)
					for (const sql of enroll(app, users, options.single, options.account)) await q(sql, []);
				for (const sql of setup?.(app) ?? []) await q(sql, []);
			},
			armDriver: (q) => async (sql, values) => {
				if (failAt && sql.includes(failAt)) throw Error("injected failure");
				if (sql.includes("rblm_rec_history")) defined = true;
				const lookups = sql.match(/ AS u\nWHERE .*\nLIMIT 2/g);
				if (lookups && !reads.length)
					for (const change of beforeRead?.(app) ?? []) await q(change, []);
				const rows = await q(sql, values);
				if (sql.includes("ORDER BY tenant_id,subject_id LIMIT 100001")) {
					scanned = true;
					if (tenure === undefined) return rows;
					return rows.map((row) =>
						row.subject_id === "alice"
							? { ...row, tenure, ...(pg ? {} : { tenure_hex: hex(tenure) }) }
							: row,
					);
				}
				if (!lookups) return rows;
				reads.push({ keys: lookups.length, rows: rows.length });
				const seen = rows.map((row) =>
					tenure !== undefined && row.m_subject === (pg ? "alice" : hex("alice"))
						? { ...row, m_tenure: pg ? tenure : hex(tenure) }
						: row,
				);
				return tamper?.(seen, reads.length - 1) ?? seen;
			},
			armWith(q, c) {
				const witness = enrollmentWitness(
					c,
					ids.map((id) => ({
						tenant_id: "t",
						subject_id: id,
						tenure: options.single ? null : id === "alice" && tenure ? tenure : `m-${id}`,
						account: options.account ? `a-${id}` : null,
					})),
				);
				return planReconciliation(binding?.(c) ?? c, "epoch", { bareUser: false }).arm(q, witness);
			},
			async refused(q) {
				const records = pg
					? "pg_catalog.pg_namespace WHERE nspname='rolebook_reconciliation'"
					: "main.sqlite_schema WHERE name GLOB 'rblm_rec_*'";
				expect(await q(`SELECT 1 FROM ${records}`, [])).toEqual([]);
				expect(
					await q(`SELECT subject_id,state FROM ${app}rb_binding ORDER BY subject_id`, []),
				).toEqual(defaults.map((id) => ({ subject_id: id, state: "active" })));
				rolledBack = true;
			},
		});
		await w.close();
	} catch (cause) {
		error = cause;
	}
	// The scan proves that a refusal comes from the evidence loops, not from an earlier inspection.
	expect(scanned).toBe(true);
	expect(rolledBack).toBe(error !== undefined);
	return { error, reads, keys: reads.map((read) => read.keys), defined };
}

const names = (count: number) =>
	Array.from({ length: count }, (_, i) => `u${String(i).padStart(3, "0")}`);

/** Unenrolled members, each with its user row. */
const extra = (ids: readonly string[], status: string) => (app: string) =>
	ids.flatMap((id) => [
		`INSERT INTO ${app}"user" VALUES ('${id}','a-${id}')`,
		`INSERT INTO ${app}member VALUES ('t','${id}','m-${id}','${status}')`,
	]);

for (const dialect of ["postgres", "sqlite"] as const) {
	const pg = dialect === "postgres";
	describe.skipIf(pg && !SETUP_CAPS.createdb)(`${dialect} activation evidence`, () => {
		const refuses = async (scenario: Scenario, keys: readonly number[] = [3]) => {
			const result = await activate(dialect, scenario);
			expect(result.error).toMatchObject(unproven);
			expect(result.keys).toEqual([...keys]);
			expect(result.defined).toBe(false);
			return result;
		};

		for (const single of [true, false])
			for (const [count, keys] of [
				[0, []],
				[1, [1]],
				[63, [63]],
				[64, [64]],
				[65, [64, 1]],
				[129, [64, 64, 1]],
			] as const)
				test(`${count} enrolled ${single ? "users" : "members"} take ${keys.length} statements`, async () => {
					const result = await activate(dialect, { single, account: true, users: names(count) });
					expect(result.error).toBeUndefined();
					expect(result.keys).toEqual([...keys]);
				}, 30_000);

		for (const [count, keys] of [
			[1, [1]],
			[64, [64]],
			[65, [64, 1]],
		] as const)
			test(`${count} suspended members outside the ledger take ${keys.length} statements`, async () => {
				const result = await activate(dialect, { setup: extra(names(count), "off") });
				expect(result.error).toBeUndefined();
				expect(result.keys).toEqual([3, ...keys]);
			}, 30_000);

		test("a suspended member cannot be an active binding", async () => {
			await refuses({ setup: (app) => [`UPDATE ${app}member SET status='off' WHERE uid='boss'`] });
		});

		test("an eligible source key outside the ledger aborts among suspended ones", async () => {
			await refuses(
				{ setup: (app) => [...extra(["x", "y"], "off")(app), ...extra(["z"], "on")(app)] },
				[3, 3],
			);
			await refuses(
				{ single: true, setup: (app) => [`INSERT INTO ${app}"user" VALUES ('z','a')`] },
				[3, 1],
			);
		});

		for (const [field, sql] of [
			["membership", "member SET tenure='other' WHERE uid='boss'"],
			["account", `"user" SET account='other' WHERE id='boss'`],
		] as const)
			test(`another ${field} incarnation aborts`, async () => {
				await refuses({ account: true, setup: (app) => [`UPDATE ${app}${sql}`] });
			});

		test("duplicate source rows abort before eligibility", async () => {
			// The inspections require this key, so drop it once they have passed.
			const { reads } = await refuses({
				beforeRead: (app) => [
					...(pg
						? ["ALTER TABLE app.member DROP CONSTRAINT member_pkey"]
						: [
								"CREATE TABLE copy AS SELECT * FROM member",
								"DROP TABLE member",
								"ALTER TABLE copy RENAME TO member",
							]),
					...["1", "2"].map((n) => `INSERT INTO ${app}member VALUES ('t','boss','m-${n}','off')`),
				],
			});
			// LIMIT 2 holds for each key: two of the three rows of one, and the row of each other.
			expect(reads).toEqual([{ keys: 3, rows: 4 }]);
			// Two suspended rows of one key are ambiguous, although neither is eligible.
			await refuses(
				{
					setup: extra(["x", "y"], "off"),
					tamper: (rows, read) => (read === 1 ? [...rows, ...rows.slice(0, 1)] : rows),
				},
				[3, 2],
			);
		});

		test("rows count for the key of their slot in any order", async () => {
			const reversed = await activate(dialect, { tamper: (rows) => rows.reverse() });
			expect(reversed.error).toBeUndefined();
			// Another key's row, with its own tenant and subject, is not evidence for this slot.
			await refuses({
				tamper: (rows) => rows.map((row) => ({ ...row, [SLOT]: 2 - Number(row[SLOT]) })),
			});
			await refuses({ tamper: (rows) => rows.slice(1) });
		});

		test("a row of another tenant is not evidence", async () => {
			await refuses({
				tamper: (rows) =>
					rows.map((row, i) => (i === 1 ? { ...row, m_tenant: pg ? "u" : "75" } : row)),
			});
		});

		test("another pinned tenant aborts before any source read", async () => {
			await refuses(
				{
					single: true,
					binding: (c) => ({ ...c, source: { ...c.source, pinnedTenantId: "other" } }),
				},
				[],
			);
		});

		test("an invalid source key aborts before any unmatched key is read", async () => {
			const long = "x".repeat(129);
			await refuses({ setup: extra(["y", "z", long], "off") });
		});

		for (const slot of [undefined, null, "x", "01", "3", 0.5, -1, 3, 3n])
			test(`a row with the ${typeof slot} slot ${String(slot)} aborts beside valid rows`, async () => {
				await refuses({ tamper: (rows) => [...rows, { ...rows[0], [SLOT]: slot }] });
			});

		test("a driver may return the slot as a bigint or decimal text", async () => {
			for (const parse of [BigInt, String])
				expect(
					(
						await activate(dialect, {
							tamper: (rows) => rows.map((row) => ({ ...row, [SLOT]: parse(Number(row[SLOT])) })),
						})
					).error,
				).toBeUndefined();
		});

		test("a projected column cannot take the slot's name", async () => {
			await refuses(
				{
					binding: (c) => ({
						...c,
						source: {
							...c.source,
							candidates: (...input) => {
								const { sql, columns } = c.source.candidates(...input);
								return { sql, columns: [...columns, { sql: "1", alias: SLOT.toUpperCase() }] };
							},
						},
					}),
				},
				[],
			);
		});

		for (const [name, tenure] of [
			["NUL", "m\0"],
			["leading byte order mark", "\uFEFFm"],
			["4097-byte", `${"é".repeat(2048)}m`],
		] as const)
			test(`a ${name} incarnation aborts even when the ledger holds it`, async () => {
				await refuses({ tenure });
			});

		test("an incarnation of 4096 bytes passes", async () => {
			const result = await activate(dialect, { tenure: "é".repeat(2048) });
			// The source and ledger agree, so arming proceeds to the reconciliation schema.
			expect(result.defined).toBe(true);
		});

		test("text that is not UTF-8 aborts", async () => {
			if (pg) {
				const { error, keys, defined } = await activate(dialect, {
					tamper: (rows) =>
						rows.map((row, i) => (i === 1 ? { ...row, rb_client_encoding: "LATIN1" } : row)),
				});
				expect(error).toBeInstanceOf(ConsistencyUnavailableError);
				expect({ keys, defined }).toEqual({ keys: [3], defined: false });
			} else
				await refuses({
					setup: () => ["UPDATE member SET tenure=CAST(X'FF61' AS TEXT) WHERE uid='boss'"],
				});
		});

		// The budget charges the configured eligibility text, so a long one shrinks the page.
		for (const [name, bytes, keys] of [
			["over a third of the budget shrinks the page", 14_000_000, [2, 1]],
			["over the budget falls back to point reads", 40_000_000, [1, 1, 1]],
		] as const)
			test(`eligibility text that ${name}`, async () => {
				const equals = "x".repeat(pg ? bytes : bytes / 4);
				const result = await activate(dialect, {
					binding(c) {
						const { configuration } = c.source;
						if (!configuration.membership) throw Error();
						const membership = {
							...configuration.membership,
							eligibility: { column: "status", equals },
						};
						return {
							...c,
							source: { ...c.source, configuration: { ...configuration, membership } },
						};
					},
				});
				expect(result.error).toBeUndefined();
				expect(result.keys).toEqual([...keys]);
			});

		test("a failure after the evidence rolls back every record", async () => {
			const result = await activate(dialect, { failAt: `rblm_rec_arming" VALUES` });
			expect(result.error).toMatchObject({ message: "injected failure" });
			expect(result.defined).toBe(true);
		});
	});
}
