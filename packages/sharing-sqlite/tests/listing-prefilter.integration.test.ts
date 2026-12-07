import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { applyResourceSharingMigrations, createSqliteSharingAdapter } from "../src/index.js";
import {
	APPLICATION_SCHEMA,
	applyStatements,
	bunExecutor,
	memoryDatabase,
	resource,
} from "./support.js";

const database = memoryDatabase();
const executor = bunExecutor(database);
const adapter = createSqliteSharingAdapter({
	executor,
	resource,
	lockEligibleSubjects: async () => true,
});

afterAll(() => {
	database.close();
});

async function candidateIds(input: {
	readonly includeAllTenantResources?: boolean;
	readonly resourceIds?: readonly string[];
	readonly memberRoles?: readonly string[];
	readonly limit?: number;
	readonly cursor?: string;
}): Promise<readonly string[]> {
	const page = await adapter.listCandidates({
		tenantId: "workspace-a",
		principals: [{ type: "user", id: "member" }],
		includeAllTenantResources: input.includeAllTenantResources ?? false,
		resourceIds: input.resourceIds ?? [],
		limit: input.limit ?? 100,
		...(input.memberRoles === undefined ? {} : { memberRoles: input.memberRoles }),
		...(input.cursor === undefined ? {} : { cursor: input.cursor }),
	});
	return page.candidates.map((candidate) => candidate.resourceId);
}

describe("SQLite listing pre-filter", () => {
	beforeAll(async () => {
		applyStatements(database, APPLICATION_SCHEMA);
		await applyResourceSharingMigrations(executor, resource);
		applyStatements(database, [
			`INSERT INTO project (workspace_id, id, version, visibility) VALUES
  ('workspace-a','p1','1','private'), ('workspace-a','p2','1','private'),
  ('workspace-a','p3','1','private'), ('workspace-a','p4','1','private'),
  ('workspace-a','p5','1','private'), ('workspace-a','p6','1','private'),
  ('workspace-a','p7','1','private')`,
			`INSERT INTO "project_rolebook_owner" (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id, incarnation_id) VALUES
  ('workspace-a','p1','user','owner',0,'user','owner','inc-p1'),
  ('workspace-a','p2','user','owner',0,'user','owner','inc-p2'),
  ('workspace-a','p3','user','owner',0,'user','owner','inc-p3'),
  ('workspace-a','p4','user','owner',0,'user','owner','inc-p4'),
  ('workspace-a','p5','user','member',0,'user','owner','inc-p5'),
  ('workspace-a','p7','user','owner',0,'user','owner','inc-p7')`,
			`INSERT INTO "project_rolebook_member" (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at) VALUES
  ('workspace-a','p1','user','member','viewer',0,'user','owner',NULL),
  ('workspace-a','p2','user','member','editor',0,'user','owner',NULL),
  ('workspace-a','p3','user','member','editor',0,'user','owner',946684800000),
  ('workspace-a','p4','user','member','editor',0,'user','owner',32503680000000),
  ('workspace-a','p7','user','member','ghost',0,'user','owner',NULL)`,
		]);
	});

	test("Q1 keeps expired memberships when memberRoles is omitted", async () => {
		expect(await candidateIds({})).toEqual(["p1", "p2", "p3", "p4", "p5", "p7"]);
	});

	test("Q2 keeps editor memberships and owned rows", async () => {
		expect(await candidateIds({ memberRoles: ["editor"] })).toEqual(["p2", "p3", "p4", "p5"]);
	});

	test("Q3 with an empty memberRoles list keeps owned rows only", async () => {
		expect(await candidateIds({ memberRoles: [] })).toEqual(["p5"]);
	});

	// p6 is an application row Sharing never initialized (no owner row): not a Sharing resource,
	// so a hint for it names no candidate (ROLEBOOK-33). An initialized hinted resource still joins.
	test("Q4 still unions resource id hints for initialized resources only", async () => {
		expect(await candidateIds({ memberRoles: ["editor"], resourceIds: ["p6", "p1"] })).toEqual([
			"p1",
			"p2",
			"p3",
			"p4",
			"p5",
		]);
	});

	test("Q5 ignores memberRoles on the tenant-wide path and drops unowned rows", async () => {
		expect(
			await candidateIds({ includeAllTenantResources: true, memberRoles: ["editor"] }),
		).toEqual(["p1", "p2", "p3", "p4", "p5", "p7"]);
	});

	test("Q6 pages the editor filter in order", async () => {
		const ids: string[] = [];
		let cursor: string | undefined;
		for (let calls = 0; calls < 20; calls += 1) {
			const page = await adapter.listCandidates({
				tenantId: "workspace-a",
				principals: [{ type: "user", id: "member" }],
				includeAllTenantResources: false,
				resourceIds: [],
				memberRoles: ["editor"],
				limit: 1,
				...(cursor === undefined ? {} : { cursor }),
			});
			ids.push(...page.candidates.map((candidate) => candidate.resourceId));
			if (page.exhausted) break;
			if (page.nextCursor === undefined) throw new Error("a non-exhausted page must continue");
			cursor = page.nextCursor;
		}
		expect(ids).toEqual(["p2", "p3", "p4", "p5"]);
	});

	test("Q7 hydration still drops an expired membership", async () => {
		const snapshots = await adapter.readAccessBatch({
			tenantId: "workspace-a",
			resourceIds: ["p3"],
			requiredEligibleSubjects: [{ type: "user", id: "owner" }],
			requestingPrincipals: [{ type: "user", id: "member" }],
		});
		expect(snapshots).toHaveLength(1);
		expect(snapshots[0]?.memberships).toHaveLength(0);
	});
});
