import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	type CreateSharingOptions,
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	type SharingAdapter,
	type TenantIdentityAdapter,
} from "../src/index.js";

const tenantId = "workspace-a";
const owner = { type: "user", id: "owner" } as const;
const viewer = { type: "user", id: "viewer" } as const;
const project = { type: "project", id: "project-a" } as const;

const identity: TenantIdentityAdapter = {
	async resolvePrincipal(input) {
		return {
			eligible: input.tenantId === tenantId,
			subject: input.subject,
			tenantScope: { type: "workspace", id: input.tenantId },
			assignments: [],
		};
	},
	async matchesInvitationRecipient() {
		return false;
	},
};

const policy = definePolicy({
	resources: { project: { actions: ["read", "manage"] } },
	roles: {
		project_owner: {
			scope: "project",
			rules: [{ effect: "allow", permission: "project:*" }],
		},
		project_viewer: {
			scope: "project",
			rules: [{ effect: "allow", permission: "project:read" }],
		},
	},
});

type RetryOptions = Pick<
	CreateSharingOptions,
	"mutationRetries" | "mutationBackoffMs" | "mutationWait"
>;

/**
 * A memory-backed grant whose first `conflicts` mutations lose a revision race. Adapter attempts
 * and injected waits share one timeline, so a test can see exactly where each pause falls. Pass
 * `waitOn: "timer"` to leave the wait hook unset and exercise the default timer instead.
 */
function contendedGrant(
	conflicts: number,
	options: RetryOptions = {},
	waitOn: "timeline" | "timer" = "timeline",
) {
	const memory = createMemorySharingAdapter();
	memory.seed({ tenantId, resourceId: project.id, resource: trustedResource(project), owner });
	const timeline: string[] = [];
	let remaining = conflicts;
	const adapter: SharingAdapter = {
		...memory,
		async applyMutation(input) {
			timeline.push("attempt");
			if (remaining > 0) {
				remaining -= 1;
				return { status: "conflict" };
			}
			return memory.applyMutation(input);
		},
	};
	const sharing = createSharing({
		definition: defineSharing({
			policy,
			resources: {
				project: {
					memberRoles: { viewer: "project_viewer" },
					ownershipRole: "project_owner",
					actions: { read: "project:read" },
					management: {
						members: "project:manage",
						invitations: "project:manage",
						ownership: "project:manage",
					},
					adapter,
				},
			},
		}),
		identity,
		invitationTokens: createHmacInvitationTokens(
			"rbk1_hci04X5L0_-88fiwqpuY3PK0PaemQlzyzkJkoAnWodofEUOO4",
		),
		...(waitOn === "timeline"
			? {
					mutationWait: async (milliseconds: number) => {
						timeline.push(`wait ${milliseconds}`);
					},
				}
			: {}),
		...options,
	});
	const grant = () =>
		sharing.forTenant({ tenantId, actor: owner }).execute({
			kind: "grantRole",
			resource: project,
			subject: viewer,
			role: "viewer",
			idempotencyKey: "grant-viewer",
		});
	return { timeline, grant, sharing };
}

function waits(timeline: readonly string[]): number[] {
	return timeline
		.filter((entry) => entry.startsWith("wait "))
		.map((entry) => Number(entry.slice("wait ".length)));
}

afterEach(() => {
	// Undo any Math.random stub, including after a failed assertion.
	mock.restore();
});

describe("mutation retry backoff", () => {
	test("returns CONFLICT without retrying when the key was recorded under another command", async () => {
		const { timeline, grant, sharing } = contendedGrant(0, { mutationRetries: 3 });
		await expect(grant()).resolves.toMatchObject({ ok: true, code: "APPLIED" });
		timeline.length = 0;
		// The adapter reports the reused key as a conflict; it is permanent, not a revision race.
		await expect(
			sharing.forTenant({ tenantId, actor: owner }).execute({
				kind: "revokeMember",
				resource: project,
				subject: viewer,
				idempotencyKey: "grant-viewer",
			}),
		).resolves.toEqual({ ok: false, code: "CONFLICT" });
		expect(timeline).toEqual(["attempt"]);
	});

	test("pauses before every retry and never before the first attempt or after the last", async () => {
		const retries: number[] = [];
		const { timeline, grant } = contendedGrant(Number.POSITIVE_INFINITY, {
			mutationRetries: 3,
			mutationBackoffMs: (retry) => {
				retries.push(retry);
				return retry * 10;
			},
		});
		await expect(grant()).resolves.toEqual({ ok: false, code: "CONFLICT" });
		expect(retries).toEqual([1, 2, 3]);
		expect(timeline).toEqual([
			"attempt",
			"wait 10",
			"attempt",
			"wait 20",
			"attempt",
			"wait 30",
			"attempt",
		]);
	});

	test("stops pausing once a retry wins the race", async () => {
		const { timeline, grant } = contendedGrant(1, { mutationBackoffMs: () => 7 });
		await expect(grant()).resolves.toMatchObject({ ok: true, code: "APPLIED" });
		expect(timeline).toEqual(["attempt", "wait 7", "attempt"]);
	});

	test("does not consult the backoff when retries are disabled or no conflict occurs", async () => {
		let consulted = 0;
		const mutationBackoffMs = () => {
			consulted += 1;
			return 5;
		};
		const disabled = contendedGrant(1, { mutationRetries: 0, mutationBackoffMs });
		await expect(disabled.grant()).resolves.toEqual({ ok: false, code: "CONFLICT" });
		expect(disabled.timeline).toEqual(["attempt"]);
		const uncontended = contendedGrant(0, { mutationBackoffMs });
		await expect(uncontended.grant()).resolves.toMatchObject({ ok: true, code: "APPLIED" });
		expect(uncontended.timeline).toEqual(["attempt"]);
		expect(consulted).toBe(0);
	});

	test("retries immediately when the backoff returns zero", async () => {
		const { timeline, grant } = contendedGrant(Number.POSITIVE_INFINITY, {
			mutationBackoffMs: () => 0,
		});
		await expect(grant()).resolves.toEqual({ ok: false, code: "CONFLICT" });
		expect(timeline).toEqual(["attempt", "attempt", "attempt", "attempt"]);
	});

	test("defaults to exponential backoff capped at 50 ms", async () => {
		spyOn(Math, "random").mockReturnValue(0.999_999);
		const { timeline, grant } = contendedGrant(Number.POSITIVE_INFINITY, {
			mutationRetries: 10,
		});
		await expect(grant()).resolves.toEqual({ ok: false, code: "CONFLICT" });
		// The largest draw reaches each retry's ceiling: 5 ms doubling per retry, capped at 50 ms.
		expect(waits(timeline)).toEqual([5, 10, 20, 40, 50, 50, 50, 50, 50, 50]);
	});

	test("draws each default pause uniformly from zero up to that retry's ceiling", async () => {
		const random = spyOn(Math, "random").mockReturnValue(0.5);
		const midpoint = contendedGrant(Number.POSITIVE_INFINITY, { mutationRetries: 5 });
		await expect(midpoint.grant()).resolves.toEqual({ ok: false, code: "CONFLICT" });
		expect(waits(midpoint.timeline)).toEqual([3, 5, 10, 20, 25]);

		// The smallest draw is no pause at all, so contending writers can also go straight back.
		random.mockReturnValue(0);
		const lowest = contendedGrant(Number.POSITIVE_INFINITY);
		await expect(lowest.grant()).resolves.toEqual({ ok: false, code: "CONFLICT" });
		expect(lowest.timeline).toEqual(["attempt", "attempt", "attempt", "attempt"]);
	});

	test("keeps real default pauses within their ceilings and varies them", async () => {
		const ceilings = [5, 10, 20, 40, 50, 50, 50, 50, 50, 50];
		const observed = new Set<number>();
		for (let run = 0; run < 20; run += 1) {
			const { timeline, grant } = contendedGrant(Number.POSITIVE_INFINITY, {
				mutationRetries: 10,
			});
			await expect(grant()).resolves.toEqual({ ok: false, code: "CONFLICT" });
			let attempts = 0;
			for (const entry of timeline) {
				if (entry === "attempt") {
					attempts += 1;
					continue;
				}
				// A pause after the nth attempt precedes retry n.
				const delay = Number(entry.slice("wait ".length));
				expect(Number.isInteger(delay)).toBe(true);
				expect(delay).toBeGreaterThan(0);
				expect(delay).toBeLessThanOrEqual(ceilings[attempts - 1] ?? 0);
				observed.add(delay);
			}
			expect(attempts).toBe(11);
		}
		// 200 independent draws landing on one value would mean the pauses are not jittered.
		expect(observed.size).toBeGreaterThan(1);
	});

	test("waits on a real timer when no wait hook is supplied", async () => {
		const { grant } = contendedGrant(1, { mutationBackoffMs: () => 25 }, "timer");
		const started = performance.now();
		await expect(grant()).resolves.toMatchObject({ ok: true, code: "APPLIED" });
		expect(performance.now() - started).toBeGreaterThanOrEqual(20);
	});

	test("accepts the largest permitted pause", async () => {
		const { timeline, grant } = contendedGrant(1, { mutationBackoffMs: () => 1_000 });
		await expect(grant()).resolves.toMatchObject({ ok: true, code: "APPLIED" });
		expect(waits(timeline)).toEqual([1_000]);
	});

	test.each([
		["negative", -1],
		["above the bound", 1_001],
		["not a number", Number.NaN],
		["infinite", Number.POSITIVE_INFINITY],
		["a numeric string", "5" as unknown as number],
	])("rejects a backoff delay that is %s without pausing", async (_label, delay) => {
		const { timeline, grant } = contendedGrant(Number.POSITIVE_INFINITY, {
			mutationBackoffMs: () => delay,
		});
		const execution = grant();
		await expect(execution).rejects.toBeInstanceOf(RangeError);
		await expect(execution).rejects.toThrow(
			"mutationBackoffMs must return between 0 and 1000 milliseconds",
		);
		expect(timeline).toEqual(["attempt"]);
	});

	test("rejects non-function retry hooks at construction", () => {
		expect(() => contendedGrant(0, { mutationBackoffMs: 5 as never })).toThrow(TypeError);
		expect(() => contendedGrant(0, { mutationBackoffMs: 5 as never })).toThrow(
			"mutationBackoffMs must be a function",
		);
		expect(() => contendedGrant(0, { mutationWait: "soon" as never })).toThrow(
			"mutationWait must be a function",
		);
	});
});
