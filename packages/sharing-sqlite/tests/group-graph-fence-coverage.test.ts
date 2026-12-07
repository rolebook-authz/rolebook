import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { ResourceRef } from "@rolebook/core";
import { createBunSqliteExecutor } from "../src/bun.js";
import {
	admitSqliteGroupGraph,
	expandSqliteLineagePrincipals,
	lockSqliteGraphSubjects,
	type SqliteGroupDirectory,
} from "../src/group-graph-fence.js";
import { hierarchyControlTables } from "../src/hierarchy-profile.js";
import { createHierarchyControlMigrations } from "../src/hierarchy-store.js";

const TENANT = "tenantfence";
const ACTOR: ResourceRef = { type: "user", id: "ada" };
const TEAM: ResourceRef = { type: "team", id: "design" };
const ORG: ResourceRef = { type: "org", id: "acme" };

function directory(present: boolean): SqliteGroupDirectory & { readonly calls: string[] } {
	const calls: string[] = [];
	return {
		calls,
		async readDirectTeams(input) {
			calls.push(`direct:${input.subject.id}:${input.lock ?? ""}`);
			return input.subject.id === ACTOR.id ? [TEAM] : [];
		},
		async readEndpoint(input) {
			calls.push(`endpoint:${input.group.id}:${input.lock ?? ""}`);
			return present && input.group.id === TEAM.id
				? { present: true, incarnation: "1" }
				: { present: false };
		},
	};
}

function context(source: SqliteGroupDirectory, tables = hierarchyControlTables()) {
	return {
		writerBarrier: tables,
		groupSubjectTypes: new Set(["team"]),
		options: {
			groupGraph: {
				teamType: "team",
				identityStability: "registry_incarnation" as const,
				directory: source,
			},
		},
	} as unknown as Parameters<typeof lockSqliteGraphSubjects>[0];
}

describe("sqlite group graph fence coverage", () => {
	test("a share lock reads each direct endpoint, and a missing team is unavailable", async () => {
		const database = new Database(":memory:");
		const tables = hierarchyControlTables();
		for (const migration of createHierarchyControlMigrations()) database.run(migration.sql);
		const executor = createBunSqliteExecutor(database);
		const live = directory(true);
		const bound = context(live, tables);
		await executor.transaction({ behavior: "immediate" }, async (tx) => {
			const gate = await admitSqliteGroupGraph(bound, tx, TENANT);
			if (gate.kind !== "nested") throw new Error("expected a nested graph admission");
			await lockSqliteGraphSubjects(bound, tx, gate, {
				tenantId: TENANT,
				actor: ACTOR,
				subjects: [ACTOR, TEAM],
			});
			expect(live.calls).toContain(`direct:${ACTOR.id}:share`);
			expect(live.calls).toContain(`endpoint:${TEAM.id}:share`);

			const missing = directory(false);
			const missingContext = context(missing, tables);
			const missingGate = await admitSqliteGroupGraph(missingContext, tx, TENANT);
			if (missingGate.kind !== "nested") throw new Error("expected a nested graph admission");
			await expect(
				lockSqliteGraphSubjects(missingContext, tx, missingGate, {
					tenantId: TENANT,
					actor: ACTOR,
					subjects: [],
				}),
			).rejects.toMatchObject({ reason: "registry_unavailable" });
			expect(missing.calls).toContain(`endpoint:${TEAM.id}:share`);

			const expanded = await expandSqliteLineagePrincipals(bound, tx, TENANT, [ACTOR, ORG, ORG]);
			expect(expanded).toEqual([ACTOR, ORG, TEAM]);
			await expect(
				expandSqliteLineagePrincipals(context(directory(false), tables), tx, TENANT, [ACTOR]),
			).rejects.toMatchObject({ reason: "registry_unavailable" });

			const unbound = {
				...bound,
				writerBarrier: undefined,
			} as unknown as Parameters<typeof admitSqliteGroupGraph>[0];
			await expect(admitSqliteGroupGraph(unbound, tx, TENANT)).rejects.toMatchObject({
				reason: "profile_unbound",
			});
		});
		database.close();
	});
});
