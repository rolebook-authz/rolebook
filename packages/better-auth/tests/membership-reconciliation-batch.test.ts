import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { ConsistencyUnavailableError } from "@rolebook/sharing";
import pg from "pg";
import { activateEnrollment } from "../src/membership-activation-plan.js";
import { createMembershipActivator } from "../src/membership-activation.js";
import type { CapturedBinding } from "../src/membership-binding-config.js";
import type { BindingPgPool } from "../src/membership-binding.js";
import { planEnrollment } from "../src/membership-enrollment-plan.js";
import type { Dialect, Row } from "../src/membership-evidence.js";
import type { InspectionQuery } from "../src/membership-inspection-sqlite-metadata.js";
import { enrollmentWitness, planReconciliation } from "../src/membership-reconciliation-plan.js";
import {
	activationFixture,
	fixture,
	type FixtureOptions,
} from "./membership-reconciliation-fixtures.js";
import { dropScratchTemplates, requireSetupCapabilities, SETUP_CAPS } from "./pg-setup.js";

setDefaultTimeout(30_000);
afterAll(dropScratchTemplates, 60_000);
requireSetupCapabilities("membership reconciliation batches");

const SLOT = "rolebook_batch_slot";
const CANDIDATES = / AS u\nWHERE .*\nLIMIT 2/g;
const unproven = { reason: "unproven" };
const refusal = { status: "refused", reason: "layout_changed" };

type Mode = Pick<FixtureOptions, "single" | "account">;
type Statements = (app: string) => string[];

/** What happens between arming's first read and its result. */
interface Attempt {
	/** Statements after every inspection, just before the first evidence read. */
	readonly beforeRead?: Statements;
	/** `armed` turns true when arming reads the ledger, after enrollment has scanned the source. */
	readonly binding?: (c: CapturedBinding, armed: () => boolean) => CapturedBinding;
	/** Replace the rows of the candidate statement at this position. */
	readonly tamper?: (rows: readonly Row[], read: number) => readonly unknown[];
	/** Reorder the source keys that the second loop checks. */
	readonly order?: (rows: readonly Row[]) => readonly Row[];
	/** The tenure that the ledger, the witness and the source all report for alice. */
	readonly tenure?: string;
	/** Fail the statement that contains this text. */
	readonly failAt?: string;
}

const hex = (value: string) => Buffer.from(value).toString("hex").toUpperCase();

/** Records the evidence reads of one arming, and applies the attempt's changes to it. */
function observe(dialect: Dialect, attempt: Attempt, q: InspectionQuery) {
	const { beforeRead, tamper, order, tenure, failAt } = attempt;
	const postgres = dialect === "postgres";
	/** `keys`: how many keys each statement looks up. `rows`: how many rows it returned. */
	const seen = { armed: false, defined: false, keys: [] as number[], rows: [] as number[] };
	const driver: InspectionQuery = async (sql, values) => {
		if (sql.includes("ORDER BY tenant_id,subject_id LIMIT 100001")) {
			seen.armed = true;
			const rows = await q(sql, values);
			if (tenure === undefined) return rows;
			return rows.map((row) =>
				row.subject_id === "alice"
					? { ...row, tenure, ...(postgres ? {} : { tenure_hex: hex(tenure) }) }
					: row,
			);
		}
		// Enrollment also composes the candidate statement. Count only what arming reads.
		if (!seen.armed) return q(sql, values);
		if (failAt && sql.includes(failAt)) throw Error("injected failure");
		if (sql.includes("rblm_rec_history")) seen.defined = true;
		if (sql.endsWith("LIMIT 100001")) {
			const rows = await q(sql, values);
			return order?.(rows) ?? rows;
		}
		const lookups = sql.match(CANDIDATES);
		if (!lookups) return q(sql, values);
		if (!seen.keys.length)
			for (const change of beforeRead?.(postgres ? "app." : "") ?? []) await q(change, []);
		const rows = await q(sql, values);
		seen.keys.push(lookups.length);
		seen.rows.push(rows.length);
		const read = rows.map((row) =>
			tenure !== undefined && row.m_subject === (postgres ? "alice" : hex("alice"))
				? { ...row, m_tenure: postgres ? tenure : hex(tenure) }
				: row,
		);
		return (tamper?.(read, seen.keys.length - 1) ?? read) as readonly Row[];
	};
	return { seen, driver };
}

/** Members with their user rows. */
const members =
	(ids: readonly string[], status: string): Statements =>
	(app) =>
		ids.length
			? [
					`INSERT INTO ${app}"user" VALUES ${ids.map((id) => `('${id}','a-${id}')`).join(",")}`,
					`INSERT INTO ${app}member VALUES ${ids.map((id) => `('t','${id}','m-${id}','${status}')`).join(",")}`,
				]
			: [];

const onlyUsers =
	(ids: readonly string[], account = (id: string) => `a-${id}`): Statements =>
	(app) =>
		ids.length
			? [
					`INSERT INTO ${app}"user" VALUES ${ids.map((id) => `('${id}','${account(id)}')`).join(",")}`,
				]
			: [];

const names = (count: number) =>
	Array.from({ length: count }, (_, i) => `u${String(i).padStart(3, "0")}`);

/** One database whose enrollment and arming run in one transaction. Each attempt rolls back. */
async function atomic(dialect: Dialect, mode: Mode = {}, setup: Statements = () => []) {
	const w = await activationFixture(dialect, mode);
	const postgres = dialect === "postgres";
	const { app, raw } = w;
	try {
		for (const sql of setup(app)) await raw(sql, []);
	} catch (error) {
		await w.close();
		throw error;
	}
	const untouched = async () => {
		const records = postgres
			? "pg_catalog.pg_namespace WHERE nspname='rolebook_reconciliation'"
			: "main.sqlite_schema WHERE name GLOB 'rblm_rec_*'";
		expect(await raw(`SELECT 1 FROM ${records}`, [])).toEqual([]);
		for (const table of ["rb_deployment", "rb_family", "rb_binding"])
			expect(await raw(`SELECT 1 FROM ${app}${table}`, [])).toEqual([]);
	};
	const run = async (attempt: Attempt = {}) => {
		const rollback = Error("roll back");
		let outcome: ReturnType<typeof observe> | undefined;
		let result: Awaited<ReturnType<typeof activateEnrollment>> | undefined;
		let error: unknown;
		try {
			await w.offline(async (q) => {
				outcome = observe(dialect, attempt, q);
				const { seen, driver } = outcome;
				const c = attempt.binding?.(w.c, () => seen.armed) ?? w.c;
				const plan = planEnrollment(c, w.verifier);
				result = await activateEnrollment(plan, driver, () => {}, "deploy", undefined, undefined);
				throw rollback;
			});
		} catch (cause) {
			if (cause !== rollback) error = cause;
		}
		await untouched();
		const seen = outcome?.seen;
		// The ledger read proves that a refusal comes from arming, not from enrollment.
		expect(seen?.armed).toBe(true);
		return { ...result, error, keys: seen?.keys, rows: seen?.rows, defined: seen?.defined };
	};
	return {
		...w,
		untouched,
		run,
		async activates(attempt: Attempt, keys: readonly number[]) {
			const result = await run(attempt);
			expect(result.error).toBeUndefined();
			expect(result).toMatchObject({ status: "activated", keys, defined: true });
			return result;
		},
		async refuses(attempt: Attempt, keys: readonly number[]) {
			const result = await run(attempt);
			expect(result.error).toBeUndefined();
			expect(result).toMatchObject({ ...refusal, keys, defined: false });
			return result;
		},
	};
}

/** Runs `body` on one such database, then drops it. */
async function using(
	dialect: Dialect,
	mode: Mode,
	setup: Statements | undefined,
	body: (w: Awaited<ReturnType<typeof atomic>>) => Promise<unknown>,
) {
	const w = await atomic(dialect, mode, setup);
	try {
		await body(w);
	} finally {
		await w.close();
	}
}

/** Lets every database be dropped before the first failure ends the test. */
async function together(runs: readonly Promise<unknown>[]) {
	for (const run of await Promise.allSettled(runs)) if (run.status === "rejected") throw run.reason;
}

const defaults = ["alice", "ben", "boss"];

/** Arms a database that an earlier transaction enrolled, without `activation`. */
async function standalone(
	dialect: Dialect,
	attempt: Attempt & Mode & { readonly setup?: Statements | undefined } = {},
) {
	const { single = false, account = false, setup, tenure } = attempt;
	const postgres = dialect === "postgres";
	const app = postgres ? "app." : "";
	let outcome: ReturnType<typeof observe> | undefined;
	let rolledBack = false;
	let error: unknown;
	try {
		const w = await fixture(dialect, {
			single,
			account,
			async beforeArm(q) {
				for (const sql of setup?.(app) ?? []) await q(sql, []);
			},
			armDriver(q) {
				outcome = observe(dialect, attempt, q);
				return outcome.driver;
			},
			armWith(q, c) {
				const witness = enrollmentWitness(
					c,
					defaults.map((id) => ({
						tenant_id: "t",
						subject_id: id,
						tenure: single ? null : id === "alice" && tenure ? tenure : `m-${id}`,
						account: account ? `a-${id}` : null,
					})),
				);
				const captured = attempt.binding?.(c, () => outcome?.seen.armed === true) ?? c;
				return planReconciliation(captured, "epoch", { bareUser: false }).arm(q, witness);
			},
			async refused(q) {
				const records = postgres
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
	const seen = outcome?.seen;
	expect(seen?.armed).toBe(true);
	expect(rolledBack).toBe(error !== undefined);
	return { error, keys: seen?.keys, defined: seen?.defined };
}

const otherTenant = (c: CapturedBinding): CapturedBinding => ({
	...c,
	source: { ...c.source, pinnedTenantId: "other" },
});

const long = "x".repeat(129);
/** Puts the oversized key last, after every valid unmatched key. */
const longLast = (rows: readonly Row[]) => {
	const last = rows.filter((row) => row.id === long);
	const rest = rows.filter((row) => row.id !== long);
	expect(last).toHaveLength(1);
	expect(rest.map((row) => row.id)).toEqual(expect.arrayContaining(["y", "z"]));
	return [...rest, ...last];
};

const incarnations = [
	["NUL", "m\0"],
	["leading byte order mark", "\uFEFFm"],
	["4097-byte", `${"é".repeat(2048)}m`],
] as const;

const slotOf = (row: Row) => Number(row[SLOT]);
/** Gives each row the slot of its mirror image, so rows name other keys than their own. */
const swapped = (rows: readonly Row[]) =>
	rows.map((row) => ({ ...row, [SLOT]: rows.length - 1 - slotOf(row) }));

describe.skipIf(!SETUP_CAPS.createdb)("PostgreSQL atomic activation reads in batches", () => {
	for (const single of [true, false])
		test(`enrolled ${single ? "users" : "members"} take one statement for every 64`, () =>
			using("postgres", { single, account: true }, undefined, async (w) => {
				for (const [count, keys] of [
					[0, []],
					[1, [1]],
					[63, [63]],
					[64, [64]],
					[65, [64, 1]],
					[129, [64, 64, 1]],
				] as const) {
					for (const sql of [
						...(single ? [] : ["DELETE FROM app.member"]),
						'DELETE FROM app."user"',
						...(single ? onlyUsers(names(count)) : members(names(count), "on"))(w.app),
					])
						await w.raw(sql, []);
					const result = await w.activates({}, keys);
					expect(result).toMatchObject({ seal: { count: String(count) } });
				}
			}));

	test("suspended members outside the ledger take one statement for every 64", () =>
		using("postgres", {}, undefined, async (w) => {
			const ids = names(65);
			for (const [added, keys] of [
				[ids.slice(0, 1), [3, 1]],
				[ids.slice(1, 64), [3, 64]],
				[ids.slice(64), [3, 64, 1]],
			] as const) {
				for (const sql of members(added, "off")(w.app)) await w.raw(sql, []);
				await w.activates({}, keys);
			}
		}));

	test("a member suspended after enrollment cannot be an active binding", () =>
		using("postgres", {}, undefined, (w) =>
			w.refuses(
				{ beforeRead: (app) => [`UPDATE ${app}member SET status='off' WHERE uid='boss'`] },
				[3],
			),
		));

	test("an eligible source key outside the ledger aborts", async () => {
		await using("postgres", {}, members(["x", "y"], "off"), (w) =>
			w.refuses({ beforeRead: members(["z"], "on") }, [3, 3]),
		);
		await using("postgres", { single: true }, undefined, (w) =>
			w.refuses({ beforeRead: onlyUsers(["z"]) }, [3, 1]),
		);
	});

	test("another membership or account incarnation aborts", () =>
		using("postgres", { account: true }, undefined, async (w) => {
			for (const change of [
				"member SET tenure='other' WHERE uid='boss'",
				`"user" SET account='other' WHERE id='boss'`,
			])
				await w.refuses({ beforeRead: (app) => [`UPDATE ${app}${change}`] }, [3]);
		}));

	test("duplicate source rows abort before eligibility", () =>
		using("postgres", {}, members(["x", "y"], "off"), async (w) => {
			// Enrollment requires this key, so drop it once every inspection has passed.
			const duplicate = (id: string) => (app: string) => [
				`ALTER TABLE ${app}member DROP CONSTRAINT member_pkey`,
				...["1", "2"].map((n) => `INSERT INTO ${app}member VALUES ('t','${id}','m-${n}','off')`),
			];
			// LIMIT 2 holds for each key: two of boss's three rows, and the row of each other.
			expect((await w.refuses({ beforeRead: duplicate("boss") }, [3])).rows).toEqual([4]);
			// Three suspended rows of x are ambiguous, although none is eligible: x is read once for
			// each of its source rows, two rows at a time, and y once.
			expect((await w.refuses({ beforeRead: duplicate("x") }, [3, 4])).rows).toEqual([3, 7]);
		}));

	test("rows count for the key of their slot in any order", () =>
		using("postgres", {}, undefined, async (w) => {
			await w.activates({ tamper: (rows) => [...rows].reverse() }, [3]);
			await w.refuses({ tamper: swapped }, [3]);
			await w.refuses({ tamper: (rows) => rows.slice(1) }, [3]);
			await w.refuses(
				{ tamper: (rows) => rows.map((row, i) => (i === 1 ? { ...row, m_tenant: "u" } : row)) },
				[3],
			);
		}));

	test("a row of another key is never an absent source key", async () => {
		const second = (change: (rows: readonly Row[]) => readonly unknown[]): Attempt => ({
			tamper: (rows, read) => (read === 1 ? change(rows) : rows),
		});
		await together([
			using("postgres", {}, members(["x", "y"], "off"), async (w) => {
				await w.activates({}, [3, 2]);
				await w.refuses(second(swapped), [3, 2]);
				// The user row belongs to the membership row's key as well.
				for (const field of ["m_tenant", "m_subject", "u_id"])
					await w.refuses(
						second((rows) => rows.map((row, i) => (i === 1 ? { ...row, [field]: "other" } : row))),
						[3, 2],
					);
			}),
			// Each row hides behind the other's key: neither slot would show the eligible member.
			using("postgres", {}, members(["x"], "off"), (w) =>
				w.refuses({ beforeRead: members(["z"], "on"), ...second(swapped) }, [3, 2]),
			),
			// In single mode an empty account is no evidence, as suspension is for a member.
			using("postgres", { single: true, account: true }, undefined, async (w) => {
				const beforeRead = onlyUsers(["x", "y"], () => "");
				await w.activates({ beforeRead }, [3, 2]);
				await w.refuses({ beforeRead, ...second(swapped) }, [3, 2]);
				await w.refuses({ beforeRead: onlyUsers(["x", "y"]), ...second(swapped) }, [3, 2]);
			}),
		]);
	});

	test("a malformed slot aborts beside valid rows and in place of one", async () => {
		// Each slot with the key that a lenient decoder would give it. That key's own row carries it,
		// so such a decoder would find exactly one row for every key and accept.
		const slots = [
			[undefined, 0],
			[null, 0],
			["x", 0],
			["01", 1],
			["3", 0],
			[0.5, 0],
			[-1, 2],
			[3, 0],
			[3n, 0],
		] as const;
		const spellings = [
			["", 0],
			["+1", 1],
			[" 1", 1],
			["1.0", 1],
			["0x1", 1],
		] as const;
		const replaced = (cases: readonly (readonly [unknown, number])[]) =>
			using("postgres", {}, undefined, async (w) => {
				for (const [slot, lenient] of cases)
					await w.refuses(
						{
							tamper: (rows) =>
								rows.map((row) => (slotOf(row) === lenient ? { ...row, [SLOT]: slot } : row)),
						},
						[3],
					);
			});
		await together([
			using("postgres", {}, undefined, async (w) => {
				for (const [slot] of slots)
					await w.refuses({ tamper: (rows) => [...rows, { ...rows[0], [SLOT]: slot }] }, [3]);
			}),
			replaced(slots),
			replaced(spellings),
			// A corrupt driver's null row refuses as well, instead of a TypeError.
			using("postgres", {}, undefined, async (w) => {
				await w.refuses({ tamper: (rows) => [...rows, null] }, [3]);
				await w.refuses({ tamper: (rows) => [null, ...rows.slice(1)] }, [3]);
			}),
		]);
	});

	test("a driver may return the slot as a bigint or decimal text", () =>
		using("postgres", {}, undefined, async (w) => {
			for (const parse of [BigInt, String])
				await w.activates(
					{ tamper: (rows) => rows.map((row) => ({ ...row, [SLOT]: parse(slotOf(row)) })) },
					[3],
				);
		}));

	test("a projected column cannot take the slot's name", () =>
		using("postgres", {}, undefined, (w) =>
			w.refuses(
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
			),
		));

	test("another pinned tenant aborts before any source read", () =>
		using("postgres", { single: true }, undefined, (w) => w.refuses({ binding: otherTenant }, [])));

	test("an invalid source key aborts before any unmatched key is read", () =>
		using("postgres", {}, members(["y", "z"], "off"), (w) =>
			w.refuses({ beforeRead: members([long], "off"), order: longLast }, [3]),
		));

	test("an incarnation outside the bounds aborts", async () => {
		await using("postgres", {}, undefined, async (w) => {
			for (const [, tenure] of incarnations)
				await w.refuses(
					{
						tamper: (rows) => rows.map((row, i) => (i === 1 ? { ...row, m_tenure: tenure } : row)),
					},
					[3],
				);
		});
		// Enrollment admits a stored byte order mark, so here ledger, witness and source agree.
		await using(
			"postgres",
			{},
			(app) => [`UPDATE ${app}member SET tenure=U&'\\FEFFm' WHERE uid='alice'`],
			(w) => w.refuses({}, [3]),
		);
	});

	test("a stored incarnation of 4096 bytes activates", () =>
		using(
			"postgres",
			{ account: true },
			(app) => [
				`UPDATE ${app}member SET tenure=repeat('é',2048) WHERE uid='alice'`,
				`UPDATE ${app}"user" SET account=repeat('é',2048) WHERE id='alice'`,
			],
			(w) => w.activates({}, [3]),
		));

	test("a row that is not UTF-8 is an unusable dependency", () =>
		using("postgres", {}, undefined, async (w) => {
			const result = await w.run({
				tamper: (rows) =>
					rows.map((row, i) => (i === 1 ? { ...row, rb_client_encoding: "LATIN1" } : row)),
			});
			expect(result.error).toBeInstanceOf(ConsistencyUnavailableError);
			expect(result).toMatchObject({ keys: [3], defined: false });
		}));

	test("long eligibility text shrinks the page, then falls back to point reads", () =>
		using("postgres", {}, undefined, async (w) => {
			for (const [bytes, keys] of [
				[14_000_000, [2, 1]],
				[40_000_000, [1, 1, 1]],
			] as const) {
				const eligibility = { column: "status", equals: "x".repeat(bytes) };
				await w.activates(
					{
						// Only the page budget sees the long text: enrollment would find nobody eligible.
						binding: (c, armed) => ({
							...c,
							source: {
								...c.source,
								get configuration() {
									const { configuration } = c.source;
									const { membership } = configuration;
									if (!membership || !armed()) return configuration;
									return { ...configuration, membership: { ...membership, eligibility } };
								},
							},
						}),
					},
					keys,
				);
			}
		}));

	test("the activator rolls back everything after a late failure, then activates", () =>
		using("postgres", {}, members(["x", "y"], "off"), async (w) => {
			const keys: number[] = [];
			let failing = true;
			class Client extends pg.Client {
				override query(...input: never[]): never {
					const sql: unknown = input[0];
					if (typeof sql === "string") {
						// Arming's statements end with LIMIT 2, enrollment's verifier composes them.
						const lookups = sql.match(CANDIDATES);
						if (lookups && !sql.includes("json_agg")) keys.push(lookups.length);
						if (failing && sql.includes('rblm_rec_arming" VALUES')) throw Error("injected failure");
					}
					return super.query(...(input as unknown as [string])) as never;
				}
			}
			const pool = new pg.Pool({
				connectionString: w.url,
				options: "-c search_path=rolebook,pg_catalog",
				Client,
			});
			try {
				const owner = createMembershipActivator(w.config, w.context);
				const db = pool as unknown as BindingPgPool;
				await expect(owner.activate(db, "deploy")).rejects.toThrow("injected failure");
				expect(keys).toEqual([3, 2]);
				await w.untouched();
				failing = false;
				expect(await owner.activate(db, "deploy")).toMatchObject({
					status: "activated",
					seal: { count: "3" },
				});
				expect(keys).toEqual([3, 2, 3, 2]);
				expect((await owner.activate(db, "deploy")).status).toBe("already_activated");
			} finally {
				await pool.end();
			}
		}));
});

describe("SQLite atomic activation reads evidence key by key", () => {
	test("enrolled and suspended members each take one statement", async () => {
		await using("sqlite", {}, undefined, (w) => w.activates({}, [1, 1, 1]));
		await using("sqlite", { account: true }, members(["x", "y"], "off"), (w) =>
			w.activates({}, [1, 1, 1, 1, 1]),
		);
		await using("sqlite", { single: true, account: true }, undefined, (w) =>
			w.activates({}, [1, 1, 1]),
		);
	});

	test("changed evidence aborts at its own key", () =>
		using("sqlite", { account: true }, members(["y", "z"], "off"), async (w) => {
			// The ledger is read in key order: boss is the third enrolled member.
			for (const change of [
				"member SET status='off' WHERE uid='boss'",
				"member SET tenure='other' WHERE uid='boss'",
				"user SET account='other' WHERE id='boss'",
				"member SET tenure=CAST(X'FF61' AS TEXT) WHERE uid='boss'",
			])
				await w.refuses({ beforeRead: () => [`UPDATE ${change}`] }, [1, 1, 1]);
			await w.refuses(
				{ beforeRead: () => ["UPDATE member SET status='on' WHERE uid='y'"] },
				[1, 1, 1, 1],
			);
			await w.refuses({ beforeRead: members([long], "off"), order: longLast }, [1, 1, 1]);
			await w.refuses({ tamper: (rows) => [...rows, ...rows] }, [1]);
		}));

	test("a late failure rolls back every record", () =>
		using("sqlite", {}, undefined, async (w) => {
			const result = await w.run({ failAt: 'rblm_rec_arming" VALUES' });
			expect(result.error).toMatchObject({ message: "injected failure" });
			expect(result).toMatchObject({ keys: [1, 1, 1], defined: true });
		}));
});

for (const dialect of ["postgres", "sqlite"] as const)
	describe.skipIf(dialect === "postgres" && !SETUP_CAPS.createdb)(
		`${dialect} standalone arming reads evidence key by key`,
		() => {
			const refuses = async (attempt: Parameters<typeof standalone>[1], keys: number[]) => {
				const result = await standalone(dialect, attempt);
				expect(result.error).toMatchObject(unproven);
				expect(result).toMatchObject({ keys, defined: false });
			};

			test("enrolled and suspended members each take one statement", async () => {
				for (const [setup, keys] of [
					[undefined, [1, 1, 1]],
					[members(["x", "y"], "off"), [1, 1, 1, 1, 1]],
				] as const)
					expect(await standalone(dialect, { account: true, setup })).toEqual({
						error: undefined,
						keys: [...keys],
						defined: true,
					});
			});

			test("suspended bindings and eligible source keys outside the ledger abort", async () => {
				await refuses(
					{ setup: (app) => [`UPDATE ${app}member SET status='off' WHERE uid='boss'`] },
					[1, 1, 1],
				);
				await refuses({ setup: members(["z"], "on") }, [1, 1, 1, 1]);
			});

			test("another pinned tenant aborts before any source read", () =>
				refuses({ single: true, binding: otherTenant }, []));

			test("an invalid source key aborts before any unmatched key is read", () =>
				refuses({ setup: members(["y", "z", long], "off"), order: longLast }, [1, 1, 1]));

			for (const [name, tenure] of incarnations)
				test(`a ${name} incarnation aborts even when ledger and witness hold it`, () =>
					refuses({ tenure }, [1]));

			test("a late failure rolls back every record", async () => {
				const result = await standalone(dialect, { failAt: 'rblm_rec_arming" VALUES' });
				expect(result.error).toMatchObject({ message: "injected failure" });
				expect(result).toMatchObject({ keys: [1, 1, 1], defined: true });
			});
		},
	);
