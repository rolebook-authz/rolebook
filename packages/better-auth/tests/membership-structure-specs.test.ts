import { describe, expect, test } from "bun:test";
import { captureBinding } from "../src/membership-binding-config.js";
import { structureSpecs } from "../src/membership-structure-specs.js";
import { resolveTables } from "../src/tables.js";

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

function specsFor(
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
	return structureSpecs(
		captureBinding(options, {
			tables: resolveTables(postgres ? { schema: "app" } : undefined),
			dialect,
		}),
	);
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
});
