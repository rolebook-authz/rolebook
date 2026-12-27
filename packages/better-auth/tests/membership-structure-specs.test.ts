/**
 * The declarative specification of the structure inspection (internal, increment 1B.2d.2): for
 * 1, 2 and 64 families on both dialects, in both tenancy modes and with the families listed in
 * either order, the exact relation count (`9N + 18`), the one total order, family indexes in
 * code-unit order, the quoted qualified and bare names, resolved foreign-key targets and the
 * independently counted index, foreign-key and trigger totals; deep freezing and the
 * configuration errors. Pure, except one check: the SQLite `table_xinfo` columns each owned
 * spec derives from its audited template equal what real `@rolebook/sharing-sqlite` migrations
 * report, in UTF-8, UTF-16LE and UTF-16BE databases.
 */
import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { applyResourceSharingMigrations } from "@rolebook/sharing-sqlite";
import { RolebookConfigurationError } from "../src/errors.js";
import { type CapturedBinding, captureBinding } from "../src/membership-binding-config.js";
import { structureSpecs } from "../src/membership-structure-specs.js";
import { resolveTables } from "../src/tables.js";
import { onRolebookConnection, temporaryDatabasePath } from "./sqlite-second-connection.js";

const LEDGER = { deployment: "rb_deployment", families: "rb_family", bindings: "rb_binding" };
const SINGLE = { mode: "single", tenantId: "00000000-0000-4000-8000-000000000001" };
const MEMBERSHIP = {
	mode: "membership-table",
	membership: { table: "member", tenant: "org_id", subject: "user_id", tenure: "id" },
};

const types = (count: number) =>
	Array.from({ length: count }, (_, index) => `f${String(index).padStart(2, "0")}`);

function descriptor(type: string, postgres: boolean) {
	return {
		resourceType: type,
		table: postgres ? ["app", `${type}s`] : `${type}s`,
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: `rb_${type}`,
		...(postgres
			? {
					tenantSqlType: "uuid",
					resourceSqlType: "text",
					hierarchyControl: { schema: "ctl", prefix: "ctl" },
				}
			: {}),
		resourceFromRow() {
			throw new Error("never called");
		},
		resourceVersion() {
			throw new Error("never called");
		},
	};
}

function capturedFor(
	dialect: "postgres" | "sqlite",
	count: number,
	reverse = false,
	tenancy: unknown = SINGLE,
) {
	const postgres = dialect === "postgres";
	const names = types(count);
	const options = {
		tenancy,
		deploymentId: "dep",
		ledger: LEDGER,
		catalog: {
			resourceTypes: reverse ? [...names].reverse() : names,
			descriptors: Object.fromEntries(names.map((name) => [name, descriptor(name, postgres)])),
			...(postgres ? { sharingSchema: "shr" } : {}),
		},
	};
	return captureBinding(options, {
		tables: resolveTables(postgres ? { schema: "app" } : undefined),
		dialect,
	});
}

const specsFor = (...args: Parameters<typeof capturedFor>) => structureSpecs(capturedFor(...args));

/** `captured` with one of its catalog lists replaced by a frozen one. */
const withList = (
	captured: CapturedBinding,
	list: "relations" | "indexes" | "triggers",
	entries: readonly unknown[],
) =>
	({
		...captured,
		catalog: { ...captured.catalog, [list]: Object.freeze([...entries]) },
	}) as CapturedBinding;

/** Run `run` and return the length of every array it sorted in default string order. */
function defaultSorts(run: () => void): number[] {
	const lengths: number[] = [];
	const sort = Array.prototype.sort;
	const spy = spyOn(Array.prototype, "sort").mockImplementation(function (
		this: unknown[],
		compare?: (left: unknown, right: unknown) => number,
	) {
		if (compare === undefined) lengths.push(this.length);
		return sort.call(this, compare);
	});
	try {
		run();
	} finally {
		spy.mockRestore();
	}
	return lengths;
}

const CONTROLS = (postgres: boolean) => [
	"control_barrier",
	"control_admission",
	"control_hierarchyTenant",
	"control_link",
	"control_authoritySemantics",
	"control_inventory",
	"control_principalGeneration",
	"control_policyIssuer",
	postgres ? "control_tenantKeyCodec" : "control_admissionBootstrap",
	"control_controlReceipt",
	"control_verifierProgress",
	"control_groupGraph",
	"control_groupNode",
	"control_groupEdge",
	"control_groupRepair",
];
const FAMILY = [
	"resource",
	"sharing_owner",
	"sharing_member",
	"sharing_invitation",
	"sharing_audit",
	"sharing_idempotency",
	"sharing_lifecycle",
	"sharing_revisionFloor",
	"sharing_importReceipt",
];

describe.each(["postgres", "sqlite"] as const)("%s", (dialect) => {
	const postgres = dialect === "postgres";

	test.each([1, 2, 64])("%i families: count, total order and family indexes", (count) => {
		for (const reverse of [false, true])
			for (const tenancy of [SINGLE, MEMBERSHIP]) {
				const specs = specsFor(dialect, count, reverse, tenancy);
				expect(specs.length).toBe(9 * count + 18);
				expect(specs.map((spec) => spec.relation as string)).toEqual([
					"sharing_descriptor_binding",
					"control_descriptorProfile",
					postgres ? "access_delivery_origin" : "descriptor_hierarchy_binding",
					...CONTROLS(postgres),
					...types(count).flatMap(() => FAMILY),
				]);
				expect(specs.map((spec) => spec.ordinal)).toEqual(specs.map((_, at) => at));
				expect(specs.map((spec) => spec.familyIndex)).toEqual([
					...Array(18).fill(null),
					...types(count).flatMap((_, index) => Array(9).fill(index)),
				]);
				// Families in code-unit order of their key, whatever the listing order.
				const resources = specs.filter((spec) => spec.relation === "resource");
				expect(resources.map((spec) => spec.name)).toEqual(types(count).map((type) => `${type}s`));
				expect(new Set(specs.map((spec) => `${spec.schema}.${spec.name}`)).size).toBe(specs.length);
			}
	});

	test.each([1, 64])("%i families: names, keys, indexes, foreign keys and triggers", (count) => {
		const specs = specsFor(dialect, count);
		for (const spec of specs) {
			expect(spec.owned === null).toBe(spec.relation === "resource");
			expect(spec.resource === null).toBe(spec.relation !== "resource");
			if (postgres) {
				expect(spec.sql).toBe(`"${spec.schema}"."${spec.name}"`);
				const sharing =
					spec.relation.startsWith("sharing_") || spec.relation === "access_delivery_origin";
				expect([spec.relation, spec.bare]).toEqual([
					spec.relation,
					sharing ? `"${spec.name}"` : null,
				]);
				expect(spec.schema).toBe(spec.relation === "resource" ? "app" : sharing ? "shr" : "ctl");
				expect(spec.owned?.sqlite ?? null).toBeNull();
			} else {
				expect([spec.schema, spec.sql, spec.bare]).toEqual(["main", `"${spec.name}"`, null]);
				expect(spec.owned?.postgres ?? null).toBeNull();
			}
			// Every foreign key targets an earlier-ordered control or the same family's resource.
			for (const key of spec.owned?.foreignKeys ?? []) {
				const target = specs[key.target];
				expect(target).toBeDefined();
				if (target?.relation === "resource") {
					expect(target.familyIndex).toBe(spec.familyIndex);
					expect(key.cascade).toBe(true);
				} else {
					expect(target?.relation.startsWith("control_")).toBe(true);
					expect(key.cascade).toBe(false);
				}
				expect(key.columns.length).toBe(key.targetColumns.length);
			}
		}
		const sum = (read: (spec: (typeof specs)[number]) => number) =>
			specs.reduce((total, spec) => total + read(spec), 0);
		expect(sum((spec) => spec.owned?.lookups.length ?? 0)).toBe(7 * count + 3);
		expect(sum((spec) => spec.owned?.foreignKeys.length ?? 0)).toBe(
			4 * count + (postgres ? 11 : 12),
		);
		const triggers = sum(
			(spec) =>
				(spec.owned?.postgres?.triggers.length ?? 0) +
				(spec.owned?.sqlite?.triggers.length ?? 0) +
				(spec.resource?.triggers.length ?? 0),
		);
		expect(triggers).toBe(postgres ? 18 : 2 * count + 15);
		if (postgres) {
			expect(specs.filter((spec) => spec.bare !== null).length).toBe(8 * count + 2);
			const resource = specs.find((spec) => spec.relation === "resource");
			expect(resource?.resource).toMatchObject({
				tenantType: "uuid",
				idType: "text",
				reservedKey: "rb_f00_rolebook_owner_resource_key",
				revisionColumn: "rolebook_sharing_revision",
			});
		}
	});

	test("deeply frozen", () => {
		const specs = specsFor(dialect, 2);
		const frozen = (value: unknown): boolean =>
			typeof value !== "object" ||
			value === null ||
			(Object.isFrozen(value) && Object.values(value).every(frozen));
		expect(frozen(specs)).toBe(true);
	});

	test("configuration errors stay configuration errors", () => {
		expect(() => specsFor(dialect, 65)).toThrow(RolebookConfigurationError);
		expect(() => specsFor(dialect, 0)).toThrow(RolebookConfigurationError);
	});

	test.each([1, 16, 64])("%i families: coverage sorts each list once", (count) => {
		const captured = capturedFor(dialect, count);
		const { indexes, triggers } = captured.catalog;
		const sorts = defaultSorts(() => structureSpecs(captured));
		// Two sorts for each of the three comparisons: the specified list and the planned one.
		expect(sorts).toEqual(
			[9 * count + 18, indexes.length, triggers.length].flatMap((length) => [length, length]),
		);
	});

	describe.each(["relations", "indexes", "triggers"] as const)("coverage of %s", (list) => {
		const captured = capturedFor(dialect, 2);
		const entries: readonly { readonly schema: string; readonly name: string }[] =
			captured.catalog[list];
		const last = entries.length - 1;
		const final = entries[last] as (typeof entries)[number];
		const refuses = (changed: readonly unknown[]) =>
			expect(() => structureSpecs(withList(captured, list, changed))).toThrow(
				new RolebookConfigurationError(
					"INVALID_OPTIONS",
					`the structure specification does not cover the planned ${list} exactly`,
				),
			);

		const replaceLast = (entry: typeof final) => [...entries.slice(0, last), entry];

		test("accepts any order and leaves the frozen input as it was", () => {
			const reversed = [...entries].reverse();
			const input = withList(captured, list, reversed);
			expect(structureSpecs(input)).toHaveLength(9 * 2 + 18);
			expect(input.catalog[list] as readonly unknown[]).toEqual(reversed);
		});

		test("refuses a missing or an extra entry", () => {
			refuses(entries.slice(0, last));
			refuses([...entries, final]);
		});

		test("refuses another name or schema in a list of the same length", () => {
			refuses(replaceLast({ ...final, name: `${final.name}_other` }));
			refuses(replaceLast({ ...final, schema: `${final.schema}_other` }));
		});

		test("refuses a duplicate in place of a missing entry", () => {
			refuses(replaceLast(entries[last - 1] as typeof final));
		});
	});
});

describe("SQLite template columns against real migrations", () => {
	test.each(["UTF-8", "UTF-16le", "UTF-16be"])(
		"%s: every owned table's derived columns are its live table_xinfo",
		async (encoding) => {
			const specs = specsFor("sqlite", 2);
			// A file, so Rolebook's executor can open its own connection to it.
			const db = new Database(temporaryDatabasePath());
			db.exec(`PRAGMA encoding = '${encoding}'`);
			for (const type of types(2))
				db.exec(
					`CREATE TABLE "${type}s" (tenant_id TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY (tenant_id, id))`,
				);
			await onRolebookConnection(db, async (executor) => {
				for (const type of types(2))
					await applyResourceSharingMigrations(executor, descriptor(type, false) as never);
			});
			const owned = specs.filter((spec) => spec.owned !== null);
			expect(owned).toHaveLength(9 * 2 + 18 - 2);
			for (const spec of owned) {
				const live = (
					db.query(`PRAGMA main.table_xinfo('${spec.name}')`).all() as {
						name: string;
						type: string;
						notnull: number;
						dflt_value: string | null;
						pk: number;
						hidden: number;
					}[]
				).map((row) => ({
					name: row.name.toLowerCase(),
					type: row.type.toUpperCase(),
					notNull: row.notnull === 1,
					defaultValue: row.dflt_value,
					pk: row.pk,
				}));
				expect(live.length).toBeGreaterThan(0);
				expect([spec.name, spec.owned?.sqlite?.columns]).toEqual([spec.name, live]);
				expect(
					(spec.owned?.sqlite?.columns ?? [])
						.filter((column) => column.pk > 0)
						.sort((left, right) => left.pk - right.pk)
						.map((column) => column.name),
				).toEqual([...(spec.owned?.primaryKey ?? [])]);
			}
			db.close();
		},
	);
});
