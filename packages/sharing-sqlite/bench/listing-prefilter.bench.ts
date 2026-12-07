import { Database } from "bun:sqlite";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
} from "@rolebook/sharing";
import { createBunSqliteExecutor } from "../src/bun.js";
import { applyResourceSharingMigrations, createSqliteSharingAdapter } from "../src/index.js";
import { APPLICATION_SCHEMA, resource } from "../tests/support.js";

const N = Number(process.env.ROLEBOOK_BENCH_RESOURCES ?? "100000");
const tenantId = "bench";

const benchResource = {
	...resource,
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource({ type: "project", id: String(row.id) }, [{ type: "workspace", id: "bench" }], {
			visibility: String(row.visibility),
		}),
};

const database = new Database(":memory:");
for (const statement of APPLICATION_SCHEMA) database.run(statement);
const executor = createBunSqliteExecutor(database);
await applyResourceSharingMigrations(executor, benchResource);

const counts = { listCandidatesCalls: 0, hydrated: 0 };
const storage = createSqliteSharingAdapter({
	executor,
	resource: benchResource,
	lockEligibleSubjects: async () => true,
});
const adapter = {
	...storage,
	async listCandidates(input: Parameters<typeof storage.listCandidates>[0]) {
		counts.listCandidatesCalls += 1;
		return storage.listCandidates(input);
	},
	async readAccessBatch(input: Parameters<typeof storage.readAccessBatch>[0]) {
		counts.hydrated += input.resourceIds.length;
		return storage.readAccessBatch(input);
	},
};

const policy = definePolicy({
	resources: {
		workspace: { actions: ["read"] },
		project: { parent: "workspace", actions: ["read", "update"] },
	},
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		project_editor: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:update" },
			],
		},
		workspace_reader: {
			scope: "workspace",
			rules: [{ effect: "allow", permission: "project:read" }],
		},
	},
});

const sharing = createSharing({
	definition: defineSharing({
		policy,
		resources: {
			project: {
				memberRoles: { viewer: "project_viewer", editor: "project_editor" },
				ownershipRole: "project_owner",
				actions: { read: "project:read", update: "project:update" },
				management: {
					members: "project:update",
					invitations: "project:update",
					ownership: "project:update",
				},
				adapter,
			},
		},
	}),
	identity: {
		async resolvePrincipal(input) {
			const subject = Object.freeze({ type: input.subject.type, id: input.subject.id });
			const reader = subject.type === "user" && subject.id === "reader";
			return Object.freeze({
				eligible: input.tenantId === tenantId,
				subject,
				tenantScope: Object.freeze({ type: "workspace", id: tenantId }),
				assignments: Object.freeze(
					reader
						? [
								Object.freeze({
									subject,
									role: "workspace_reader",
									scope: Object.freeze({
										resource: Object.freeze({ type: "workspace", id: tenantId }),
										appliesTo: "descendants" as const,
									}),
								}),
							]
						: [],
				),
			});
		},
		async matchesInvitationRecipient() {
			return false;
		},
	},
	invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
});

const insertProject = database.prepare(
	"INSERT INTO project (workspace_id, id, version, visibility) VALUES ('bench', ?, '1', 'private')",
);
const insertOwner = database.prepare(
	`INSERT INTO "project_rolebook_owner" (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id, incarnation_id) VALUES ('bench', ?, 'user', 'owner', 0, 'user', 'owner', ?)`,
);
const insertMember = database.prepare(
	`INSERT INTO "project_rolebook_member" (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at) VALUES ('bench', ?, 'user', 'heavy', ?, 0, 'user', 'owner', NULL)`,
);

const seedStarted = performance.now();
database.transaction(() => {
	for (let index = 0; index < N; index += 1) {
		const id = `r${String(index).padStart(6, "0")}`;
		insertProject.run(id);
		insertOwner.run(id, `inc-${id}`);
		if (index < 50_000) insertMember.run(id, index % 500 === 0 ? "editor" : "viewer");
	}
})();
console.log(JSON.stringify({ scenario: "seed", totalMs: performance.now() - seedStarted }));

function percentile(samples: readonly number[], percent: number): number {
	const sorted = [...samples].sort((left, right) => left - right);
	const rank = Math.ceil((percent / 100) * sorted.length);
	const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
	return sorted[index] ?? 0;
}

function takeCounts(): { listCandidatesCalls: number; hydrated: number } {
	const snapshot = { listCandidatesCalls: counts.listCandidatesCalls, hydrated: counts.hydrated };
	counts.listCandidatesCalls = 0;
	counts.hydrated = 0;
	return snapshot;
}

async function scenarioA(): Promise<void> {
	takeCounts();
	const times: number[] = [];
	let listed = 0;
	let cursor: string | undefined;
	const started = performance.now();
	for (let page = 0; page < 20; page += 1) {
		const pageStarted = performance.now();
		const result = await sharing
			.forTenant({ tenantId, actor: { type: "user", id: "reader" } })
			.listAccessible({
				type: "project",
				action: "read",
				limit: 100,
				...(cursor === undefined ? {} : { cursor }),
			});
		times.push(performance.now() - pageStarted);
		listed += result.resources.length;
		if (result.resources.length !== 100 || result.exhausted) process.exitCode = 1;
		cursor = result.nextCursor;
	}
	const stats = takeCounts();
	console.log(
		JSON.stringify({
			scenario: "A",
			resources: N,
			pages: 20,
			listed,
			listCandidatesCalls: stats.listCandidatesCalls,
			hydrated: stats.hydrated,
			p50Ms: percentile(times, 50),
			p95Ms: percentile(times, 95),
			totalMs: performance.now() - started,
		}),
	);
}

async function scenarioB(): Promise<void> {
	takeCounts();
	const times: number[] = [];
	let listed = 0;
	let pages = 0;
	let exhausted = false;
	let cursor: string | undefined;
	const started = performance.now();
	for (let calls = 0; calls < 1_000; calls += 1) {
		const pageStarted = performance.now();
		const result = await sharing
			.forTenant({ tenantId, actor: { type: "user", id: "heavy" } })
			.listAccessible({
				type: "project",
				action: "update",
				limit: 100,
				...(cursor === undefined ? {} : { cursor }),
			});
		times.push(performance.now() - pageStarted);
		pages += 1;
		listed += result.resources.length;
		exhausted = result.exhausted;
		if (result.exhausted) break;
		if (result.nextCursor === undefined) break;
		cursor = result.nextCursor;
	}
	if (!(pages === 1 && listed === 100 && exhausted)) process.exitCode = 1;
	const stats = takeCounts();
	console.log(
		JSON.stringify({
			scenario: "B",
			resources: N,
			pages,
			listed,
			listCandidatesCalls: stats.listCandidatesCalls,
			hydrated: stats.hydrated,
			p50Ms: percentile(times, 50),
			p95Ms: percentile(times, 95),
			totalMs: performance.now() - started,
		}),
	);
}

await scenarioA();
await scenarioB();
