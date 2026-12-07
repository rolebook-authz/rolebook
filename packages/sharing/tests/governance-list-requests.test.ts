/**
 * `GovernedSharing.listRequests()` (E6.1): admission before any governance row read, current
 * tenant eligibility over history, per-request visibility (requester, approver of record, or an
 * explicit `management.governanceInspect` Core grant), authorize-before-limit paging, and the
 * sealed AES-256-GCM cursor bound to tenant, actor and filters.
 */
import { expect, test } from "bun:test";
import { createGovernanceRequestCursorSealer, generateListingCursorKey } from "../src/cursors.js";
import { InvalidCursorError } from "../src/errors.js";
import {
	createGovernanceFoundationRequest,
	EMPTY_GOVERNANCE_FOUNDATION_LEDGER,
	type GovernanceFoundationRequest,
	governanceFoundationExecutionKey,
	readGovernanceFoundationClock,
	recordGovernanceFoundationDecision,
} from "../src/governance-foundation-state.js";
import { GOVERNANCE_FOUNDATION_PAYLOAD_VERSION } from "../src/governance-foundation-types.js";
import {
	createGovernanceRequestId,
	createGovernedSharing,
	type GovernanceAttachment,
	type GovernanceSession,
	type GovernedSharingListing,
} from "../src/governance.js";
import { governanceInspectFor, governanceInspectPermission } from "../src/sharing.js";

const TENANT = "workspace-a";
const OTHER_TENANT = "workspace-b";
const alice = { type: "user", id: "alice" } as const;
const bob = { type: "user", id: "bob" } as const;
const carol = { type: "user", id: "carol" } as const;
const dave = { type: "user", id: "dave" } as const;
const PAIR = {
	policyRevision: "policy-1",
	tenantRoleRevision: "roles-1",
	governanceRuleId: "rule-1",
	governanceRuleRevision: "rev-1",
};
const NOW = 1_000;
const TTL = 60_000;
const KEY_A = generateListingCursorKey();
const KEY_B = generateListingCursorKey();
const KEY_C = generateListingCursorKey();

function makeRequest(
	requester: { readonly type: string; readonly id: string },
	resourceId: string,
	tenantId = TENANT,
): GovernanceFoundationRequest {
	const requestId = createGovernanceRequestId({ tenantId, actor: requester });
	const created = createGovernanceFoundationRequest({
		tenantId,
		requestId,
		executionKey: governanceFoundationExecutionKey(tenantId, requestId),
		requester,
		payload: {
			version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
			command: "grantRole",
			tenantId,
			resource: { type: "project", id: resourceId, incarnation: "inc-1" },
			target: { type: "user", id: "target" },
			prior: { kind: "absent" },
			role: "viewer",
			expiresAt: null,
		},
		policyRolePair: PAIR,
		threshold: 2,
		deadline: NOW + TTL,
		restoreEpoch: "epoch-1",
	});
	if (!created.ok) throw new Error("fixture request");
	return created.request;
}

function decided(
	request: GovernanceFoundationRequest,
	approver: { readonly type: string; readonly id: string },
): GovernanceFoundationRequest {
	const recorded = recordGovernanceFoundationDecision(request, {
		expectedRevision: request.revision,
		approver,
		decision: "approve",
		payloadDigest: request.payloadDigest,
		policyRolePair: request.policyRolePair,
		principalClosure: [approver],
		now: readGovernanceFoundationClock(() => NOW + 1),
	});
	if (!recorded.ok) throw new Error(`fixture decision: ${recorded.reason}`);
	return recorded.request;
}

interface Controls {
	epoch: string;
	eligibility: "eligible" | "ineligible" | "unavailable";
	admission: "ok" | "refused";
	inspect: (resourceId: string) => "allowed" | "denied" | "unavailable";
	reads: number;
	scans: number;
	inspections: number;
	commits: number;
}

function harness(
	actor: { readonly type: string; readonly id: string },
	rows: readonly GovernanceFoundationRequest[],
	options: {
		readonly tenantId?: string;
		readonly governanceInspect?: string | undefined;
		readonly key?: string;
		readonly clock?: () => number;
		readonly withoutScan?: boolean;
	} = {},
) {
	const tenantId = options.tenantId ?? TENANT;
	const controls: Controls = {
		epoch: "epoch-1",
		eligibility: "eligible",
		admission: "ok",
		inspect: () => "denied",
		reads: 0,
		scans: 0,
		inspections: 0,
		commits: 0,
	};
	const stored = new Map(rows.map((row) => [row.requestId, row]));
	const attachment: GovernanceAttachment = {
		binding: { executor: {}, identity: {} },
		gate: { beforeMutation: () => "required" },
		requestTtlMs: TTL,
		async run(_context, work) {
			// Hierarchy admission runs when the transaction opens, before the work sees a session.
			if (controls.admission === "refused") throw new Error("hierarchy admission refused");
			const unexpected = async (): Promise<never> => {
				throw new Error("listRequests must not call this");
			};
			const session: GovernanceSession = {
				now: async () => NOW,
				restoreEpoch: async () => controls.epoch,
				governingRule: unexpected,
				callerEligibility: async () => controls.eligibility,
				callerClosure: unexpected,
				ownerTransferGuards: unexpected,
				factSources: unexpected,
				load: async (requestId) => {
					controls.reads += 1;
					const row = stored.get(requestId);
					return row
						? { request: row, ledger: EMPTY_GOVERNANCE_FOUNDATION_LEDGER, createdAt: NOW - 5 }
						: "absent";
				},
				save: unexpected,
				commitEffect: unexpected,
				sealEvidence: unexpected,
				...(options.withoutScan
					? {}
					: {
							scanRequestIds: async (query: {
								readonly after?: string;
								readonly limit: number;
								readonly resource?: { readonly type: string; readonly id: string };
							}) => {
								controls.scans += 1;
								const ids = [...stored.values()]
									.filter(
										(row) =>
											row.tenantId === tenantId &&
											(query.resource === undefined ||
												(row.payload.resource.type === query.resource.type &&
													row.payload.resource.id === query.resource.id)),
									)
									.map((row) => row.requestId)
									.sort()
									.filter((id) => query.after === undefined || id > query.after);
								return {
									requestIds: ids.slice(0, query.limit),
									exhausted: ids.length <= query.limit,
								};
							},
						}),
				governanceInspect: async (resource) => {
					controls.inspections += 1;
					return controls.inspect(resource.id);
				},
			};
			const outcome = await work(session);
			if (outcome.commit) controls.commits += 1;
			return outcome.result;
		},
	};
	const listing: GovernedSharingListing = {
		cursors: createGovernanceRequestCursorSealer(options.key ?? KEY_A),
		governanceInspect: () => options.governanceInspect,
		...(options.clock ? { clock: options.clock } : {}),
	};
	return {
		controls,
		sharing: createGovernedSharing({ tenantId, actor }, attachment, undefined, listing),
	};
}

test("createGovernedSharing refuses construction without a request cursor sealer", () => {
	const attachment = {} as GovernanceAttachment;
	expect(() =>
		createGovernedSharing(
			{ tenantId: TENANT, actor: alice },
			attachment,
			undefined,
			undefined as never,
		),
	).toThrow(TypeError);
	expect(() =>
		createGovernedSharing({ tenantId: TENANT, actor: alice }, attachment, undefined, {
			cursors: {} as never,
			governanceInspect: () => undefined,
		}),
	).toThrow(TypeError);
});

test("restore pending or unavailable answers UNAVAILABLE before any governance row is read", async () => {
	const row = makeRequest(alice, "p1");
	for (const epoch of ["pending", "unavailable"]) {
		const { sharing, controls } = harness(alice, [row]);
		controls.epoch = epoch;
		expect(await sharing.listRequests()).toEqual({ status: "UNAVAILABLE" });
		expect(controls.scans).toBe(0);
		expect(controls.reads).toBe(0);
	}
});

test("failed hierarchy admission answers UNAVAILABLE with zero governance rows read", async () => {
	const { sharing, controls } = harness(alice, [makeRequest(alice, "p1")]);
	controls.admission = "refused";
	expect(await sharing.listRequests()).toEqual({ status: "UNAVAILABLE" });
	expect(controls.scans).toBe(0);
	expect(controls.reads).toBe(0);
});

test("a session without the scan port answers UNAVAILABLE", async () => {
	const { sharing, controls } = harness(alice, [makeRequest(alice, "p1")], { withoutScan: true });
	expect(await sharing.listRequests()).toEqual({ status: "UNAVAILABLE" });
	expect(controls.reads).toBe(0);
});

test("removed or ineligible former requesters and approvers get an empty exhausted page", async () => {
	const mine = decided(makeRequest(alice, "p1"), bob);
	for (const actor of [alice, bob]) {
		const { sharing, controls } = harness(actor, [mine], { governanceInspect: "project:govern" });
		controls.eligibility = "ineligible";
		controls.inspect = () => "allowed";
		expect(await sharing.listRequests()).toEqual({
			status: "OK",
			items: [],
			nextCursor: null,
			exhausted: true,
		});
		expect(controls.reads).toBe(0);
		expect(controls.scans).toBe(0);
	}
	const { sharing, controls } = harness(alice, [mine]);
	controls.eligibility = "unavailable";
	expect(await sharing.listRequests()).toEqual({ status: "UNAVAILABLE" });
});

test("requesters and approvers of record see their requests; prospective approvers see nothing", async () => {
	const first = decided(makeRequest(alice, "p1"), bob);
	const second = makeRequest(carol, "p2");
	const rows = [first, second];

	const asAlice = await harness(alice, rows).sharing.listRequests();
	expect(asAlice.status).toBe("OK");
	if (asAlice.status !== "OK") return;
	expect(asAlice.items.map((item) => item.requestId)).toEqual([first.requestId]);
	expect(asAlice.items[0]).toEqual({
		requestId: first.requestId,
		commandKind: "grantRole",
		resource: { type: "project", id: "p1" },
		status: "PENDING",
		createdAt: NOW - 5,
		expiresAt: NOW + TTL,
		requester: alice,
		approvalCount: 1,
		threshold: 2,
	});
	expect(Object.keys(asAlice.items[0] ?? {}).sort()).toEqual(
		[
			"approvalCount",
			"commandKind",
			"createdAt",
			"expiresAt",
			"requestId",
			"requester",
			"resource",
			"status",
			"threshold",
		].sort(),
	);

	const asBob = await harness(bob, rows).sharing.listRequests();
	expect(asBob.status === "OK" && asBob.items.map((item) => item.requestId)).toEqual([
		first.requestId,
	]);

	// A prospective approver with no governanceInspect permission configured: no existence oracle,
	// and Core is never even asked.
	const dave1 = harness(dave, rows);
	dave1.controls.inspect = () => "allowed";
	expect(await dave1.sharing.listRequests()).toEqual({
		status: "OK",
		items: [],
		nextCursor: null,
		exhausted: true,
	});
	expect(dave1.controls.inspections).toBe(0);

	// Configured but denied by Core (or unavailable): still nothing.
	for (const answer of ["denied", "unavailable"] as const) {
		const dave2 = harness(dave, rows, { governanceInspect: "project:govern" });
		dave2.controls.inspect = () => answer;
		const page = await dave2.sharing.listRequests();
		expect(page.status === "OK" && page.items).toEqual([]);
	}
});

test("an explicit governanceInspect grant reveals exactly the resources Core allows", async () => {
	const p1 = makeRequest(alice, "p1");
	const p1b = makeRequest(carol, "p1");
	const p2 = makeRequest(carol, "p2");
	const { sharing, controls } = harness(dave, [p1, p1b, p2], {
		governanceInspect: "project:govern",
	});
	controls.inspect = (resourceId) => (resourceId === "p1" ? "allowed" : "denied");
	const page = await sharing.listRequests();
	expect(page.status).toBe("OK");
	if (page.status !== "OK") return;
	expect(page.items.map((item) => item.requestId).sort()).toEqual(
		[p1.requestId, p1b.requestId].sort(),
	);
	expect(page.items.every((item) => item.status === "PENDING")).toBe(true);
	// One Core decision per resource in the snapshot.
	expect(controls.inspections).toBe(2);
});

test("the definition's governanceInspect never falls back to management.inspect", () => {
	const resources = {
		project: {
			management: {
				members: "project:manage",
				invitations: "project:manage",
				ownership: "project:own",
				inspect: "project:inspect",
			},
		},
		task: {
			management: {
				members: "task:manage",
				invitations: "task:manage",
				ownership: "task:own",
				inspect: "task:inspect",
				governanceInspect: "task:govern",
			},
		},
	} as never;
	expect(governanceInspectPermission(resources, "project")).toBeUndefined();
	expect(governanceInspectPermission(resources, "task")).toBe("task:govern");
	expect(governanceInspectPermission(resources, "toString")).toBeUndefined();
	expect(governanceInspectPermission(resources, "missing")).toBeUndefined();
	expect(governanceInspectFor(resources)("task")).toBe("task:govern");
});

test("status filter and limit apply after authorization, and pages follow sealed cursors", async () => {
	const rows = Array.from({ length: 7 }, (_, index) => makeRequest(alice, `p${index}`));
	const hidden = Array.from({ length: 5 }, (_, index) => makeRequest(carol, `q${index}`));
	const { sharing } = harness(alice, [...rows, ...hidden]);
	const seen: string[] = [];
	let cursor: string | undefined;
	let pages = 0;
	for (;;) {
		const page = await sharing.listRequests({ limit: 3, ...(cursor ? { cursor } : {}) });
		if (page.status !== "OK") throw new Error("unavailable");
		pages += 1;
		expect(page.items.length).toBeLessThanOrEqual(3);
		seen.push(...page.items.map((item) => item.requestId));
		if (page.nextCursor === null) {
			expect(page.exhausted).toBe(true);
			break;
		}
		expect(page.exhausted).toBe(false);
		cursor = page.nextCursor;
	}
	expect(seen).toEqual(rows.map((row) => row.requestId).sort());
	expect(pages).toBe(3);

	const filtered = await sharing.listRequests({ status: ["APPLIED"], limit: 2 });
	expect(filtered).toEqual({ status: "OK", items: [], nextCursor: null, exhausted: true });
	const pending = await sharing.listRequests({ status: ["PENDING", "PENDING"], limit: 100 });
	expect(pending.status === "OK" && pending.items.length).toBe(7);
});

test("the resource filter narrows the scan and binds the cursor", async () => {
	const rows = [makeRequest(alice, "p1"), makeRequest(alice, "p1"), makeRequest(alice, "p2")];
	const { sharing } = harness(alice, rows);
	const page = await sharing.listRequests({ resource: { type: "project", id: "p1" }, limit: 1 });
	if (page.status !== "OK" || page.nextCursor === null) throw new Error("expected a next page");
	expect(page.items.map((item) => item.resource.id)).toEqual(["p1"]);
	// The same cursor under a different filter is foreign.
	await expect(
		sharing.listRequests({ resource: { type: "project", id: "p2" }, cursor: page.nextCursor }),
	).rejects.toBeInstanceOf(InvalidCursorError);
	await expect(sharing.listRequests({ cursor: page.nextCursor })).rejects.toBeInstanceOf(
		InvalidCursorError,
	);
	const next = await sharing.listRequests({
		resource: { type: "project", id: "p1" },
		limit: 1,
		cursor: page.nextCursor,
	});
	expect(next.status === "OK" && next.items.map((item) => item.resource.id)).toEqual(["p1"]);
});

test("cursor ciphertext leaks no request ID and rejects tampered, cross-tenant, cross-actor and expired use", async () => {
	const rows = [makeRequest(alice, "p1"), makeRequest(alice, "p2"), makeRequest(alice, "p3")];
	let now = 5_000_000;
	const key = KEY_B;
	const first = harness(alice, rows, { key, clock: () => now });
	const page = await first.sharing.listRequests({ limit: 1 });
	if (page.status !== "OK" || page.nextCursor === null) throw new Error("expected a cursor");
	const cursor = page.nextCursor;
	const last = page.items[0]?.requestId ?? "";
	expect(cursor.includes(last)).toBe(false);
	expect(Buffer.from(cursor, "base64url").toString("latin1").includes(last)).toBe(false);
	expect(Buffer.from(cursor, "base64url").toString("utf16le").includes(last)).toBe(false);
	// Fixed length whatever the position.
	const second = await first.sharing.listRequests({ limit: 1, cursor });
	if (second.status !== "OK" || second.nextCursor === null) throw new Error("expected a cursor");
	expect(second.nextCursor.length).toBe(cursor.length);

	// Tampered.
	const bytes = Buffer.from(cursor, "base64url");
	bytes[40] = (bytes[40] ?? 0) ^ 1;
	await expect(
		first.sharing.listRequests({ cursor: bytes.toString("base64url") }),
	).rejects.toBeInstanceOf(InvalidCursorError);
	await expect(first.sharing.listRequests({ cursor: "not-a-cursor" })).rejects.toBeInstanceOf(
		InvalidCursorError,
	);
	// Same key, another actor.
	const asBob = harness(bob, rows, { key, clock: () => now });
	await expect(asBob.sharing.listRequests({ cursor })).rejects.toBeInstanceOf(InvalidCursorError);
	// Same key, another tenant.
	const elsewhere = harness(alice, rows, { key, clock: () => now, tenantId: OTHER_TENANT });
	await expect(elsewhere.sharing.listRequests({ cursor })).rejects.toBeInstanceOf(
		InvalidCursorError,
	);
	// Another filter set.
	await expect(first.sharing.listRequests({ cursor, status: ["PENDING"] })).rejects.toBeInstanceOf(
		InvalidCursorError,
	);
	// Another key.
	const rotated = harness(alice, rows, { key: KEY_C, clock: () => now });
	await expect(rotated.sharing.listRequests({ cursor })).rejects.toBeInstanceOf(InvalidCursorError);
	// Expired: nothing is read.
	now += 15 * 60 * 1_000;
	const reads = first.controls.reads;
	await expect(first.sharing.listRequests({ cursor })).rejects.toBeInstanceOf(InvalidCursorError);
	expect(first.controls.reads).toBe(reads);
});

test("malformed queries throw before any read", async () => {
	const { sharing, controls } = harness(alice, [makeRequest(alice, "p1")]);
	for (const query of [
		null,
		[],
		{ limit: 0 },
		{ limit: 101 },
		{ limit: 1.5 },
		{ status: [] },
		{ status: ["NOPE"] },
		{ resource: { type: "", id: "x" } },
		{ cursor: 3 },
		{ extra: true },
	]) {
		await expect(sharing.listRequests(query as never)).rejects.toBeInstanceOf(TypeError);
	}
	expect(controls.reads + controls.scans).toBe(0);
});

test("listing never commits", async () => {
	const { sharing, controls } = harness(alice, [makeRequest(alice, "p1")]);
	expect((await sharing.listRequests()).status).toBe("OK");
	expect(controls.commits).toBe(0);
});
