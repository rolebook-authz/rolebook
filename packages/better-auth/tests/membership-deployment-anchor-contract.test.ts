import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { RolebookConfigurationError } from "../src/errors.js";
import { captureBinding, elements } from "../src/membership-binding-config.js";
import { planDeploymentAnchor } from "../src/membership-deployment-anchor-plan.js";
import * as facade from "../src/membership-deployment-anchor.js";
import {
	createMembershipBindingVerifier,
	createMembershipDeploymentAnchorInspector as inspect,
} from "../src/membership-runtime.js";
import { resolveTables } from "../src/tables.js";

const reserved = "rolebook_membership";
const sqlite = { dialect: "sqlite" as const, tables: resolveTables(undefined) };
const postgres = { dialect: "postgres" as const, tables: resolveTables({ schema: "Source" }) };
let calls = 0;
function callback(): never {
	calls++;
	throw Error("unexpected callback");
}
function config(pg = false, count = 1) {
	const resourceTypes = Array.from({ length: count }, (_, i) => `f${i}`);
	return {
		tenancy: { mode: "single", tenantId: "workspace" },
		deploymentId: "sentinel",
		ledger: { deployment: "Deployment", families: "Families", bindings: "Bindings" },
		catalog: {
			resourceTypes,
			...(pg ? { sharingSchema: "Sharing" } : {}),
			descriptors: Object.fromEntries(
				resourceTypes.map((resourceType) => [
					resourceType,
					{
						resourceType,
						table: pg ? ["Resources", resourceType] : resourceType,
						tenantColumn: "tenant_id",
						idColumn: "id",
						resourceVersionColumn: "version",
						sharingTablePrefix: `rb_${resourceType}`,
						resourceFromRow: callback,
						...(pg
							? {
									tenantSqlType: "text",
									resourceSqlType: "text",
									hierarchyControl: { schema: "Control", prefix: "ctl" },
								}
							: { resourceVersion: callback }),
					},
				]),
			),
		},
	};
}

test("fixed internal surface, capture once, immutable results and no callback capability", async () => {
	expect(Object.keys(facade)).toEqual(["createMembershipDeploymentAnchorInspector"]);
	expect(facade.createMembershipDeploymentAnchorInspector).toBe(inspect);
	const options = config(false, 64);
	options.catalog.resourceTypes.reverse();
	const observer = inspect(options, sqlite);
	const plan = planDeploymentAnchor(captureBinding(options, sqlite));
	expect(Object.keys(plan.compose).sort()).toEqual([
		"bindPostgres",
		"bindSqlite",
		"inventoryPostgres",
		"inventorySqlite",
		"lockPostgres",
		"readPostgres",
		"readSqlite",
		"verifyPostgres",
		"verifySqlite",
	]);
	for (const value of [plan, plan.compose, observer]) expect(Object.isFrozen(value)).toBe(true);
	expect(Object.keys(observer).sort()).toEqual(["dialect", "inspect", "mode"]);
	options.ledger.deployment = "rblm_deployment_anchor";
	options.catalog.resourceTypes.length = 0;
	const db = new Database();
	try {
		const result = await observer.inspect(db);
		expect(result).toEqual({ anchorMatches: false, reason: "anchor_missing" });
		expect(Object.isFrozen(result)).toBe(true);
		expect(JSON.stringify(result)).not.toContain("sentinel");
		db.exec("BEGIN");
		await expect(observer.inspect(db)).rejects.toThrow();
		expect(db.inTransaction).toBe(true);
		db.exec("ROLLBACK; PRAGMA query_only=ON");
		await expect(observer.inspect(db)).rejects.toThrow();
		expect(db.inTransaction).toBe(false);
	} finally {
		db.close();
	}
	expect(() => inspect(new Proxy(config(), { ownKeys: callback }), sqlite)).toThrow();
	expect(() =>
		inspect(Object.defineProperty(config(), "deploymentId", { get: callback }), sqlite),
	).toThrow();
	expect(calls).toBe(0);
});

test("reject every reserved PostgreSQL placement before checkout, including defaults", () => {
	const options = config(true, 2);
	expect(inspect(options, postgres).dialect).toBe("postgres");
	expect(() => inspect({ ...options, deploymentId: "bad\0id" }, postgres)).toThrow();
	expect(() =>
		inspect(options, { ...postgres, tables: resolveTables({ schema: reserved }) }),
	).toThrow();
	expect(() =>
		inspect({ ...options, ledger: { ...options.ledger, schema: reserved } }, postgres),
	).toThrow();
	expect(() =>
		inspect({ ...options, catalog: { ...options.catalog, sharingSchema: reserved } }, postgres),
	).toThrow();
	for (const change of [
		{ table: [reserved, "Items"] },
		{ hierarchyControl: { schema: reserved, prefix: "ctl" } },
	]) {
		const one = config(true);
		Object.assign(one.catalog.descriptors.f0 as object, change);
		expect(() => inspect(one, postgres)).toThrow();
	}
	for (const name of ["Pg_test", "sQLite_reserved", "RbLm_other"]) {
		expect(() =>
			inspect({ ...options, ledger: { ...options.ledger, bindings: name } }, postgres),
		).toThrow();
	}
	expect(calls).toBe(0);
});

test("lock errors stay finite, operational errors propagate", async () => {
	const plan = planDeploymentAnchor(captureBinding(config(true), postgres));
	for (const [code, reason] of [
		["42501", "privilege_missing"],
		["42809", "relation_incompatible"],
	] as const) {
		expect(
			await plan.compose.lockPostgres(async () => {
				throw { code };
			}),
		).toEqual({ anchorMatches: false, reason });
	}
	const timeout = Object.assign(new Error("timeout"), { code: "55P03" });
	await expect(
		plan.compose.lockPostgres(async () => {
			throw timeout;
		}),
	).rejects.toBe(timeout);
});

test("nested capture rejects proxies before any reflection or property access", async () => {
	const eligibility = { column: "active", equals: true };
	const user = { eligibility };
	const membership = {
		table: "member",
		tenant: "tenant",
		subject: "uid",
		tenure: "id",
		eligibility,
	};
	const tenancy = { mode: "membership-table", user, membership };
	const options = { ...config(), tenancy };
	expect(inspect(options, sqlite).mode).toBe("membership-table");
	let traps = 0;
	function trap(): never {
		traps++;
		throw Error("unexpected trap");
	}
	const wrapped = <T extends object>(value: T) =>
		new Proxy(value, {
			get: trap,
			getPrototypeOf: trap,
			ownKeys: trap,
			getOwnPropertyDescriptor: trap,
		});
	for (const create of [
		() => inspect(options, wrapped(sqlite)),
		() => inspect(options, { ...sqlite, tables: wrapped(sqlite.tables) }),
		() => inspect({ ...options, tenancy: wrapped(tenancy) }, sqlite),
		() => inspect({ ...options, tenancy: { ...tenancy, user: wrapped(user) } }, sqlite),
		() =>
			inspect(
				{ ...options, tenancy: { ...tenancy, user: { eligibility: wrapped(eligibility) } } },
				sqlite,
			),
		() => inspect({ ...options, tenancy: { ...tenancy, membership: wrapped(membership) } }, sqlite),
		() =>
			inspect(
				{
					...options,
					tenancy: { ...tenancy, membership: { ...membership, eligibility: wrapped(eligibility) } },
				},
				sqlite,
			),
		() => inspect({ ...options, ledger: wrapped(options.ledger) }, sqlite),
	]) {
		expect(create).toThrow(RolebookConfigurationError);
		expect(traps).toBe(0);
	}
	expect(elements(wrapped([]), 10)).toBeUndefined();
	expect(traps).toBe(0);
	const verifier = createMembershipBindingVerifier(config(), sqlite);
	await expect(
		verifier.verify({
			purpose: "read",
			executor: { query: callback },
			tenantId: "workspace",
			subjects: wrapped([]),
		}),
	).rejects.toBeInstanceOf(TypeError);
	expect(traps).toBe(0);
});
