/**
 * ROLEBOOK-33 strict listing page cost on the memory adapter (scan-bound measurement).
 *
 * Run: bun bench/strict-page-scan.bench.ts [samples]
 *
 * The production memory `runConsistentPage` copies every resource of the tenant in one synchronous
 * turn, then scans that copy. Over 2,000 resources whose memberships are candidates but whose
 * condition denies (`all-denied`, and `mostly-denied` with the last allowed), at limit 1 and 100:
 * page latency, attempts, candidate reads and examined (hydrated) candidates, exhausted/cursor, and
 * `openingTurnMs`: the observed synchronous snapshot work of the page's opening turn (clock, copy of
 * every tenant resource, policy read, eligibility evidence and identity capture) that cannot
 * interleave with a writer. It is not isolated copy CPU time and not the total delay any writer
 * schedule can see (later synchronous evaluation and scheduling can also delay one). Every
 * `runConsistentPage` invocation is counted on its own. The known fixture outcome (0 returned
 * all-denied, 1 mostly-denied, exhausted, no cursor, 2,000 examined by the final invocation) is
 * asserted; latency is recorded, not judged.
 */
import { cpus, loadavg, platform, release } from "node:os";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	type SharingAdapter,
} from "../src/index.js";

const SAMPLES = Number(process.argv[2] ?? 10);
const actor = { type: "user", id: "alice" };
const memory = createMemorySharingAdapter();
for (let n = 1; n <= 2_000; n += 1) {
	const id = `r${String(n).padStart(4, "0")}`;
	memory.seed({
		tenantId: "t",
		resourceId: id,
		resource: trustedResource({ type: "project", id }, [], { open: false }),
		owner: { type: "user", id: "owner" },
		memberships: [{ subject: actor, role: "viewer" }],
	});
}
interface Invocation {
	opened: boolean;
	openingTurnMs: number;
	candidateReads: number;
	examined: number;
}
let invocations: Invocation[] = [];
const run = memory.runConsistentPage as NonNullable<SharingAdapter["runConsistentPage"]>;
const observed: SharingAdapter = {
	...memory,
	runConsistentPage: (input, operation) => {
		const invocation: Invocation = {
			opened: false,
			openingTurnMs: 0,
			candidateReads: 0,
			examined: 0,
		};
		invocations.push(invocation);
		const started = performance.now();
		return run.call(memory, input, (page) => {
			invocation.opened = true;
			invocation.openingTurnMs = Math.round((performance.now() - started) * 10) / 10;
			return operation({
				...page,
				listCandidates: (request) => {
					invocation.candidateReads += 1;
					return page.listCandidates(request);
				},
				readAccessBatch: (request) => {
					invocation.examined += request.resourceIds.length;
					return page.readAccessBatch(request);
				},
			});
		}) as never;
	},
};
const tenant = createSharing({
	definition: defineSharing({
		policy: definePolicy({
			resources: { project: { actions: ["read"] } },
			roles: {
				owner: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
				viewer: {
					scope: "project",
					rules: [
						{
							effect: "allow",
							permission: "project:read",
							where: { fact: "resource.open", operator: "equals", value: true },
						},
					],
				},
			},
		}),
		resources: {
			project: {
				adapter: observed,
				ownershipRole: "owner",
				memberRoles: { viewer: "viewer" },
				actions: { read: "project:read" },
				management: {
					members: "project:read",
					invitations: "project:read",
					ownership: "project:read",
				},
			},
		},
	}),
	identity: {
		async resolvePrincipal(input) {
			return {
				eligible: true,
				subject: input.subject,
				tenantScope: { type: "tenant", id: input.tenantId },
				assignments: [],
			};
		},
		capturePagePrincipal(input) {
			return {
				principal: {
					eligible: true,
					subject: input.subject,
					tenantScope: { type: "tenant", id: input.tenantId },
					assignments: [],
				},
				expiryDependencies: [],
			};
		},
		async matchesInvitationRecipient() {
			return false;
		},
	},
	invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
}).forTenant({ tenantId: "t", actor });

const results: unknown[] = [];
for (const world of ["all-denied", "mostly-denied"] as const) {
	if (world === "mostly-denied")
		memory.advanceResourceVersion({
			tenantId: "t",
			resourceId: "r2000",
			resource: trustedResource({ type: "project", id: "r2000" }, [], { open: true }),
		});
	for (const method of ["listAccessible", "listAccess"] as const)
		for (const limit of [1, 100]) {
			const samples: unknown[] = [];
			for (let index = 0; index < SAMPLES; index += 1) {
				invocations = [];
				const started = performance.now();
				const page =
					method === "listAccess"
						? await tenant.listAccess({ type: "project", limit })
						: await tenant.listAccessible({ type: "project", action: "read", limit });
				const expected = world === "all-denied" ? 0 : 1;
				if (
					page.resources.length !== expected ||
					!page.exhausted ||
					page.nextCursor !== undefined ||
					invocations.at(-1)?.examined !== 2_000 ||
					invocations.some((call) => call.examined > 2_000)
				)
					throw new Error(
						`unexpected ${world} ${method} ${limit} outcome: ${JSON.stringify({ returned: page.resources.length, exhausted: page.exhausted, invocations })}`,
					);
				samples.push({
					latencyMs: Math.round((performance.now() - started) * 10) / 10,
					invocations: invocations.length,
					openedSessions: invocations.filter((call) => call.opened).length,
					returned: page.resources.length,
					exhausted: page.exhausted,
					nextCursor: page.nextCursor !== undefined,
					perInvocation: invocations,
				});
			}
			results.push({ world, method, limit, samples });
		}
}
console.log(
	JSON.stringify(
		{
			environment: {
				backend: "memory",
				bun: Bun.version,
				platform: `${platform()} ${release()}`,
				cpus: cpus().length,
				cpuModel: cpus()[0]?.model,
				loadAverage: loadavg(),
				resources: 2_000,
				samples: SAMPLES,
			},
			results,
		},
		null,
		2,
	),
);
