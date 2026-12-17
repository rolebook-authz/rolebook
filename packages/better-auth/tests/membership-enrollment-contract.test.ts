import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { RolebookConfigurationError } from "../src/errors.js";
import * as facade from "../src/membership-enrollment.js";
import { createMembershipEnroller } from "../src/membership-runtime.js";
import { resolveTables } from "../src/tables.js";
import {
	created,
	options,
	postgres,
	sqlite,
	sqliteWorld,
} from "./membership-enrollment-fixtures.js";

test("one captured private factory, immutable facade and exact results", async () => {
	expect(Object.keys(facade)).toEqual(["createMembershipEnroller"]);
	expect(facade.createMembershipEnroller).toBe(createMembershipEnroller);
	const w = await sqliteWorld();
	try {
		const owner = w.owner;
		expect(Object.keys(owner).sort()).toEqual(["dialect", "enroll", "mode"]);
		expect(Object.isFrozen(owner)).toBe(true);
		Object.assign(w.config.ledger, { bindings: "bad" });
		Object.assign(w.config.catalog, { resourceTypes: [] });
		const answer = await owner.enroll(w.db);
		expect(answer).toStrictEqual(created);
		expect(Object.isFrozen(answer)).toBe(true);
		w.db.exec("CREATE INDEX RBLM_REC_unexpected ON member(org)");
		const refusal = await owner.enroll(w.db);
		expect(refusal).toStrictEqual({ enrolled: false, reason: "boundary_unproven" });
		expect(Object.isFrozen(refusal)).toBe(true);
	} finally {
		w.close();
	}
});

test("wrong dialect, pipeline, getters and proxies never reach checkout or traps", async () => {
	let calls = 0;
	function trap(): never {
		calls++;
		throw Error("unexpected access");
	}
	const proxy = <T extends object>(o: T) =>
		new Proxy(o, {
			get: trap,
			getOwnPropertyDescriptor: trap,
			ownKeys: trap,
			getPrototypeOf: trap,
		});
	const config = options();
	for (const bad of [
		proxy(config),
		{ ...config, ledger: proxy(config.ledger) },
		{ ...config, catalog: proxy(config.catalog) },
		{
			...config,
			tenancy: {
				mode: "single",
				tenantId: "t",
				user: { eligibility: proxy({ column: "name", equals: "" }) },
			},
		},
		Object.defineProperty(options(), "deploymentId", { get: trap }),
	])
		expect(() => createMembershipEnroller(bad, sqlite)).toThrow(RolebookConfigurationError);
	for (const context of [proxy(sqlite), { ...sqlite, tables: proxy(sqlite.tables) }])
		expect(() => createMembershipEnroller(config, context)).toThrow(RolebookConfigurationError);
	const pg = createMembershipEnroller(options(true), postgres);
	const local = createMembershipEnroller(config, sqlite);
	const db = new Database();
	const pool = { options: { pipeline: true }, connect: trap, on: trap };
	try {
		for (const candidate of [db, proxy(pool), pool])
			await expect(pg.enroll(candidate as never)).rejects.toThrow(TypeError);
		for (const candidate of [pool, proxy(db)])
			await expect(local.enroll(candidate as never)).rejects.toThrow(TypeError);
		expect(calls).toBe(0);
	} finally {
		db.close();
	}
});

test("fixed reconciliation and anchor names are unavailable to every configured store", () => {
	for (const schema of ["rolebook_membership", "rolebook_reconciliation"]) {
		expect(() =>
			createMembershipEnroller(options(true), { ...postgres, tables: resolveTables({ schema }) }),
		).toThrow(RolebookConfigurationError);
		const o = options(true);
		Object.assign(o.catalog, { sharingSchema: schema });
		expect(() => createMembershipEnroller(o, postgres)).toThrow(RolebookConfigurationError);
	}
	for (const change of [{ table: "rBlM_ReC_Job" }, { sharingTablePrefix: "rblm_rec_test" }]) {
		const o = options();
		Object.assign(o.catalog.descriptors.f00 as object, change);
		expect(() => createMembershipEnroller(o, sqlite)).toThrow(RolebookConfigurationError);
	}
});
