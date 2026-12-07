import { describe, expect, test } from "bun:test";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	capturePruneSettledRecordsInput,
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	DEFAULT_IDEMPOTENCY_RETENTION_MS,
	DEFAULT_INVITATION_RETENTION_MS,
	defineSharing,
	generateInvitationTokenKey,
	invitationSettledBefore,
	MAX_PRUNE_BATCH,
	MAX_RETENTION_MS,
	MIN_IDEMPOTENCY_RETENTION_MS,
	MIN_INVITATION_RETENTION_MS,
	RetentionError,
	RetentionSchemaError,
	type SharingClock,
	type SharingInvitation,
	type TenantIdentityAdapter,
} from "../src/index.js";

const tenantA = "workspace-a";
const tenantB = "workspace-b";
const owner = { type: "user", id: "owner" } as const;
const viewer = { type: "user", id: "viewer" } as const;
const invitee = { type: "user", id: "invitee" } as const;
const project = { type: "project", id: "project-a" } as const;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const start = new Date("2025-01-01T00:00:00.000Z");

class Clock implements SharingClock {
	value = new Date(start);

	now(): Date {
		return new Date(this.value);
	}

	advance(ms: number): void {
		this.value = new Date(this.value.getTime() + ms);
	}
}

const identity: TenantIdentityAdapter = {
	async resolvePrincipal(input) {
		return {
			eligible: input.tenantId === tenantA || input.tenantId === tenantB,
			subject: input.subject,
			tenantScope: { type: "workspace", id: input.tenantId },
			assignments: [],
		};
	},
	async matchesInvitationRecipient(input) {
		return (
			input.recipient.type === "subject" &&
			input.recipient.subject.type === input.principal.subject.type &&
			input.recipient.subject.id === input.principal.subject.id
		);
	},
};

const policy = definePolicy({
	resources: { project: { actions: ["read", "manage"] } },
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
	},
});

function setup() {
	const clock = new Clock();
	const memory = createMemorySharingAdapter({ clock });
	for (const tenantId of [tenantA, tenantB]) {
		memory.seed({ tenantId, resourceId: project.id, resource: trustedResource(project), owner });
	}
	const definition = defineSharing({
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
				adapter: memory,
			},
		},
	});
	const sharing = createSharing({
		definition,
		identity,
		invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		clock,
	});
	const as = (tenantId: string, actor: { readonly type: string; readonly id: string }) =>
		sharing.forTenant({ tenantId, actor });
	const issue = async (tenantId: string, key: string, expiresInMs: number) => {
		const result = await as(tenantId, owner).execute({
			kind: "issueInvitation",
			resource: project,
			recipient: { type: "subject", subject: invitee },
			role: "viewer",
			expiresAt: new Date(clock.now().getTime() + expiresInMs),
			idempotencyKey: key,
		});
		if (!result.ok || !result.invitation)
			throw new Error(`issue failed: ${JSON.stringify(result)}`);
		return result.invitation;
	};
	const pendingIds = async (tenantId: string) => {
		const described = await as(tenantId, owner).describeAccess({ resource: project });
		if (!described.ok) throw new Error("describe failed");
		return (described.access.invitations ?? []).map((invitation) => invitation.id).sort();
	};
	/** "missing" once the record is pruned; "conflict" while it exists (the fingerprint is wrong). */
	const idempotencyState = (tenantId: string, idempotencyKey: string) =>
		memory
			.readMutationIdempotency({
				tenantId,
				resourceId: project.id,
				idempotencyKey,
				idempotencyFingerprint: "not-the-fingerprint",
			})
			.then((result) => result.status);
	return { clock, memory, as, issue, pendingIds, idempotencyState };
}

describe("capturePruneSettledRecordsInput", () => {
	const valid = {
		scope: { allTenants: true },
		kinds: ["invitations"],
		invitationRetentionMs: MIN_INVITATION_RETENTION_MS,
		limit: 10,
	} as const;
	const code = (input: unknown) => {
		try {
			capturePruneSettledRecordsInput(input);
		} catch (error) {
			expect(error).toBeInstanceOf(RetentionError);
			expect(error).toBeInstanceOf(RangeError);
			return (error as RetentionError).code;
		}
		return "accepted";
	};

	test("accepts a tenant scope or an explicit all-tenants scope", () => {
		expect(capturePruneSettledRecordsInput(valid)).toEqual({
			tenantId: undefined,
			idempotencyRetentionMs: undefined,
			invitationRetentionMs: MIN_INVITATION_RETENTION_MS,
			limit: 10,
		});
		expect(
			capturePruneSettledRecordsInput({
				scope: { tenantId: tenantA },
				kinds: ["idempotency"],
				idempotencyRetentionMs: MIN_IDEMPOTENCY_RETENTION_MS,
				limit: MAX_PRUNE_BATCH,
			}),
		).toEqual({
			tenantId: tenantA,
			idempotencyRetentionMs: MIN_IDEMPOTENCY_RETENTION_MS,
			invitationRetentionMs: undefined,
			limit: MAX_PRUNE_BATCH,
		});
	});

	test("refuses malformed scopes", () => {
		expect(code(undefined)).toBe("INVALID_INPUT");
		expect(code([valid])).toBe("INVALID_INPUT");
		expect(code({ ...valid, scope: undefined })).toBe("INVALID_SCOPE");
		expect(code({ ...valid, scope: {} })).toBe("INVALID_SCOPE");
		expect(code({ ...valid, scope: { allTenants: false } })).toBe("INVALID_SCOPE");
		expect(code({ ...valid, scope: { tenantId: "" } })).toBe("INVALID_SCOPE");
		expect(code({ ...valid, scope: { tenantId: "x".repeat(129) } })).toBe("INVALID_SCOPE");
		expect(code({ ...valid, scope: { tenantId: tenantA, allTenants: true } })).toBe(
			"INVALID_SCOPE",
		);
		expect(code({ ...valid, scope: { tenantId: tenantA, extra: 1 } })).toBe("INVALID_SCOPE");
		const getter = {
			get tenantId() {
				return tenantA;
			},
		};
		expect(code({ ...valid, scope: getter })).toBe("INVALID_SCOPE");
	});

	test("refuses limits outside 1..MAX_PRUNE_BATCH", () => {
		for (const limit of [0, -1, 1.5, MAX_PRUNE_BATCH + 1, Number.NaN, "10", undefined]) {
			expect(code({ ...valid, limit })).toBe("INVALID_LIMIT");
		}
	});

	test("uses the 30-day defaults only without kinds; named kinds need their retentions", () => {
		const both = { scope: { allTenants: true }, limit: 1 } as const;
		expect(capturePruneSettledRecordsInput(both)).toEqual({
			tenantId: undefined,
			idempotencyRetentionMs: DEFAULT_IDEMPOTENCY_RETENTION_MS,
			invitationRetentionMs: DEFAULT_INVITATION_RETENTION_MS,
			limit: 1,
		});
		expect(DEFAULT_IDEMPOTENCY_RETENTION_MS).toBe(30 * DAY);
		expect(DEFAULT_INVITATION_RETENTION_MS).toBe(30 * DAY);
		expect(
			capturePruneSettledRecordsInput({
				...both,
				kinds: ["idempotency", "invitations"],
				idempotencyRetentionMs: 7 * DAY,
				invitationRetentionMs: 9 * DAY,
			}),
		).toMatchObject({ idempotencyRetentionMs: 7 * DAY, invitationRetentionMs: 9 * DAY });
		expect(
			capturePruneSettledRecordsInput({
				...both,
				kinds: ["idempotency"],
				idempotencyRetentionMs: 7 * DAY,
			}),
		).toMatchObject({ idempotencyRetentionMs: 7 * DAY, invitationRetentionMs: undefined });
		// A named kind without its retention is refused: it would otherwise prune at the default.
		for (const missing of [
			{ kinds: ["idempotency"] },
			{ kinds: ["invitations", "idempotency"] },
			{ kinds: ["idempotency", "invitations"], idempotencyRetentionMs: 7 * DAY },
		]) {
			expect(code({ ...both, ...missing })).toBe("INVALID_INPUT");
		}
	});

	test("refuses an unknown key, so a misspelled option never falls back to a default", () => {
		const both = { scope: { allTenants: true }, limit: 1 } as const;
		for (const typo of [
			{ kind: ["invitations"] },
			{ idempotencyRetentionMS: 180 * DAY },
			{ idempotencyRetention: 180 * DAY },
			{ invitationsRetentionMs: DAY },
		]) {
			expect(code({ ...both, ...typo })).toBe("INVALID_INPUT");
		}
	});

	test("refuses a key that is present but undefined, so a missing config value never defaults", () => {
		const both = { scope: { allTenants: true }, limit: 1 } as const;
		expect(code({ ...both, idempotencyRetentionMs: undefined })).toBe("INVALID_INPUT");
		expect(code({ ...both, kinds: ["idempotency"], idempotencyRetentionMs: undefined })).toBe(
			"INVALID_INPUT",
		);
		expect(code({ ...both, kinds: undefined })).toBe("INVALID_INPUT");
	});

	test("reads kinds from the array's own data elements and refuses any other own key, getter, or subclass", () => {
		const both = { scope: { allTenants: true }, limit: 1 } as const;
		const iterated = ["idempotency"];
		Object.defineProperty(iterated, Symbol.iterator, {
			value: function* () {
				yield "idempotency";
				yield "invitations";
			},
		});
		expect(code({ ...both, kinds: iterated })).toBe("INVALID_INPUT");
		const getter: string[] = [];
		Object.defineProperty(getter, 0, { get: () => "idempotency", enumerable: true });
		expect(code({ ...both, kinds: getter })).toBe("INVALID_INPUT");
		class Kinds extends Array<string> {}
		expect(code({ ...both, kinds: Kinds.from(["idempotency"]) })).toBe("INVALID_INPUT");
		const hostile = new Proxy(["idempotency"], {
			ownKeys() {
				throw new Error("hostile");
			},
		});
		expect(code({ ...both, kinds: hostile })).toBe("INVALID_INPUT");
		const holey = ["idempotency", "invitations"];
		delete holey[1];
		expect(code({ ...both, kinds: holey })).toBe("INVALID_INPUT");
		expect(
			capturePruneSettledRecordsInput({
				...both,
				kinds: ["invitations"],
				invitationRetentionMs: DAY,
			}),
		).toMatchObject({ idempotencyRetentionMs: undefined, invitationRetentionMs: DAY });
	});

	test("refuses malformed kinds and a retention for a kind it will not prune", () => {
		const both = { scope: { allTenants: true }, limit: 1 } as const;
		for (const kinds of [[], ["audit"], ["idempotency", "idempotency"], "idempotency", [1]]) {
			expect(code({ ...both, kinds })).toBe("INVALID_INPUT");
		}
		expect(code({ ...both, kinds: ["idempotency"], invitationRetentionMs: DAY })).toBe(
			"INVALID_RETENTION",
		);
		expect(code({ ...both, kinds: ["invitations"], idempotencyRetentionMs: DAY })).toBe(
			"INVALID_RETENTION",
		);
	});

	test("requires kinds whenever a retention is given", () => {
		const both = { scope: { allTenants: true }, limit: 1 } as const;
		expect(code({ ...both, idempotencyRetentionMs: 180 * DAY })).toBe("INVALID_INPUT");
		expect(code({ ...both, invitationRetentionMs: 180 * DAY })).toBe("INVALID_INPUT");
		// Even the default value: the rule is about naming kinds, not about the number.
		expect(code({ ...both, idempotencyRetentionMs: DEFAULT_IDEMPOTENCY_RETENTION_MS })).toBe(
			"INVALID_INPUT",
		);
		expect(code({ ...both, kinds: ["idempotency"], idempotencyRetentionMs: 180 * DAY })).toBe(
			"accepted",
		);
	});

	test("refuses malformed and too-short retentions", () => {
		const both = {
			scope: { allTenants: true },
			kinds: ["idempotency", "invitations"],
			idempotencyRetentionMs: DAY,
			invitationRetentionMs: DAY,
			limit: 1,
		} as const;
		for (const value of [-1, 1.5, Number.POSITIVE_INFINITY, MAX_RETENTION_MS + 1, "1"]) {
			expect(code({ ...both, invitationRetentionMs: value })).toBe("INVALID_RETENTION");
			expect(code({ ...both, idempotencyRetentionMs: value })).toBe("INVALID_RETENTION");
		}
		expect(code({ ...both, idempotencyRetentionMs: MIN_IDEMPOTENCY_RETENTION_MS - 1 })).toBe(
			"RETENTION_TOO_SHORT",
		);
		expect(code({ ...both, invitationRetentionMs: MIN_INVITATION_RETENTION_MS - 1 })).toBe(
			"RETENTION_TOO_SHORT",
		);
		expect(code({ ...both, invitationRetentionMs: 0 })).toBe("RETENTION_TOO_SHORT");
		expect(code({ ...both, invitationRetentionMs: MAX_RETENTION_MS })).toBe("accepted");
	});
});

describe("invitationSettledBefore", () => {
	const base: SharingInvitation = {
		id: "inv",
		recipient: { type: "subject", subject: invitee },
		role: "viewer",
		tokenDigest: "digest",
		createdAt: start,
		createdBy: owner,
		expiresAt: new Date(start.getTime() + 10 * HOUR),
	};
	const at = (ms: number) => new Date(start.getTime() + ms);

	test("keeps a pending invitation until it has expired before the cutoff", () => {
		expect(invitationSettledBefore(base, at(10 * HOUR))).toBe(false);
		expect(invitationSettledBefore(base, at(10 * HOUR + 1))).toBe(true);
	});

	test("settles at consumption or revocation", () => {
		expect(invitationSettledBefore({ ...base, consumedAt: at(HOUR) }, at(HOUR + 1))).toBe(true);
		expect(invitationSettledBefore({ ...base, consumedAt: at(HOUR) }, at(HOUR))).toBe(false);
		expect(invitationSettledBefore({ ...base, revokedAt: at(HOUR) }, at(HOUR + 1))).toBe(true);
	});
});

describe("memory pruneSettledRecords", () => {
	test("removes settled invitations and old idempotency records, and keeps pending ones", async () => {
		const { clock, memory, as, issue, pendingIds, idempotencyState } = setup();
		const grant = {
			kind: "grantRole",
			resource: project,
			subject: viewer,
			role: "viewer",
			idempotencyKey: "grant-viewer",
		} as const;
		expect(await as(tenantA, owner).execute(grant)).toMatchObject({ code: "APPLIED" });
		const accepted = await issue(tenantA, "issue-accepted", 2 * HOUR);
		const revoked = await issue(tenantA, "issue-revoked", 2 * HOUR);
		const lapsed = await issue(tenantA, "issue-lapsed", 30 * MINUTE);
		const pending = await issue(tenantA, "issue-pending", 5 * DAY);
		clock.advance(MINUTE);
		const accept = {
			kind: "acceptInvitation",
			resource: project,
			token: accepted.token,
			idempotencyKey: "accept-1",
		} as const;
		expect(await as(tenantA, invitee).execute(accept)).toMatchObject({ code: "APPLIED" });
		expect(
			await as(tenantA, owner).execute({
				kind: "revokeInvitation",
				resource: project,
				invitationId: revoked.id,
				idempotencyKey: "revoke-1",
			}),
		).toMatchObject({ code: "APPLIED" });
		// Before pruning, retries replay.
		expect(await as(tenantA, owner).execute(grant)).toMatchObject({ code: "ALREADY_APPLIED" });
		expect(await as(tenantA, invitee).execute(accept)).toMatchObject({ code: "ALREADY_APPLIED" });
		// The other tenant has its own record, which a tenant-scoped prune must not touch.
		expect(await as(tenantB, owner).execute(grant)).toMatchObject({ code: "APPLIED" });
		const lapsedInB = await issue(tenantB, "issue-lapsed", 30 * MINUTE);

		clock.advance(2 * DAY);
		const now = clock.now().getTime();
		const result = await memory.pruneSettledRecords({
			scope: { tenantId: tenantA },
			kinds: ["idempotency", "invitations"],
			idempotencyRetentionMs: DAY,
			invitationRetentionMs: DAY,
			limit: 100,
		});
		// Seven commands ran in tenant A: grant, four issues, accept, revoke.
		expect(result).toEqual({
			deleted: { idempotency: 7, invitations: 3 },
			exhausted: true,
			cutoffs: { idempotency: new Date(now - DAY), invitations: new Date(now - DAY) },
		});
		expect(await pendingIds(tenantA)).toEqual([pending.id]);
		for (const id of [accepted.id, revoked.id, lapsed.id]) {
			expect(
				await memory.readInvitation({
					tenantId: tenantA,
					resourceId: project.id,
					invitationId: id,
				}),
			).toBeUndefined();
		}
		expect(await idempotencyState(tenantA, "grant-viewer")).toBe("missing");
		// Tenant B is untouched.
		expect(await idempotencyState(tenantB, "grant-viewer")).toBe("conflict");
		expect(
			await memory.readInvitation({
				tenantId: tenantB,
				resourceId: project.id,
				invitationId: lapsedInB.id,
			}),
		).toBeDefined();
		// After pruning, a late retry is a new command: the documented behaviour change.
		expect(await as(tenantA, owner).execute(grant)).toMatchObject({
			ok: false,
			code: "MEMBER_ALREADY_EXISTS",
		});
		expect(await as(tenantA, invitee).execute(accept)).toMatchObject({
			ok: false,
			code: "INVITATION_UNAVAILABLE",
		});
		// Access itself never changed.
		expect(
			await as(tenantA, viewer).authorize({ resource: project, action: "read" }),
		).toMatchObject({ allowed: true });
		expect(
			await as(tenantA, invitee).authorize({ resource: project, action: "read" }),
		).toMatchObject({ allowed: true });
	});

	test("applies the 30-day defaults when no retention is given", async () => {
		const { clock, memory, as, issue, idempotencyState } = setup();
		const lapsed = await issue(tenantA, "issue-lapsed", MINUTE);
		await as(tenantA, owner).execute({
			kind: "grantRole",
			resource: project,
			subject: viewer,
			role: "viewer",
			idempotencyKey: "grant-viewer",
		});
		const read = () =>
			memory.readInvitation({ tenantId: tenantA, resourceId: project.id, invitationId: lapsed.id });
		const prune = () => memory.pruneSettledRecords({ scope: { allTenants: true }, limit: 10 });
		// 29 days on, both kinds are still inside their 30-day defaults.
		clock.advance(29 * DAY);
		expect(await prune()).toMatchObject({ deleted: { idempotency: 0, invitations: 0 } });
		expect(await read()).toBeDefined();
		// 31 days on, both go.
		clock.advance(2 * DAY);
		const now = clock.now().getTime();
		expect(await prune()).toEqual({
			deleted: { idempotency: 2, invitations: 1 },
			exhausted: true,
			cutoffs: { idempotency: new Date(now - 30 * DAY), invitations: new Date(now - 30 * DAY) },
		});
		expect(await idempotencyState(tenantA, "grant-viewer")).toBe("missing");
		expect(await read()).toBeUndefined();
	});

	test("an expired invitation answers INVITATION_EXPIRED until pruned, then INVITATION_UNAVAILABLE", async () => {
		const { clock, memory, as, issue } = setup();
		const lapsed = await issue(tenantA, "issue-expiring", MINUTE);
		const accept = (idempotencyKey: string) =>
			as(tenantA, invitee).execute({
				kind: "acceptInvitation",
				resource: project,
				token: lapsed.token,
				idempotencyKey,
			});
		clock.advance(2 * DAY);
		expect((await accept("accept-before-prune")).code).toBe("INVITATION_EXPIRED");
		clock.advance(31 * DAY);
		expect(
			(await memory.pruneSettledRecords({ scope: { allTenants: true }, limit: 10 })).deleted
				.invitations,
		).toBe(1);
		expect((await accept("accept-after-prune")).code).toBe("INVITATION_UNAVAILABLE");
	});

	test("keeps records younger than the retention", async () => {
		const { clock, memory, as, issue, idempotencyState } = setup();
		await issue(tenantA, "issue-lapsed", MINUTE);
		await as(tenantA, owner).execute({
			kind: "grantRole",
			resource: project,
			subject: viewer,
			role: "viewer",
			idempotencyKey: "grant-viewer",
		});
		clock.advance(DAY - 1);
		expect(
			await memory.pruneSettledRecords({
				scope: { allTenants: true },
				kinds: ["idempotency", "invitations"],
				idempotencyRetentionMs: DAY,
				invitationRetentionMs: DAY,
				limit: 10,
			}),
		).toMatchObject({ deleted: { idempotency: 0, invitations: 0 }, exhausted: true });
		expect(await idempotencyState(tenantA, "grant-viewer")).toBe("conflict");
	});

	test("deletes at most limit rows per kind, oldest first, and reports exhaustion", async () => {
		const { clock, memory, issue } = setup();
		const first = await issue(tenantA, "issue-1", MINUTE);
		clock.advance(MINUTE);
		const second = await issue(tenantB, "issue-2", MINUTE);
		clock.advance(MINUTE);
		await issue(tenantA, "issue-3", MINUTE);
		clock.advance(2 * DAY);
		const prune = () =>
			memory.pruneSettledRecords({
				scope: { allTenants: true },
				kinds: ["invitations"],
				invitationRetentionMs: DAY,
				limit: 2,
			});
		expect(await prune()).toMatchObject({
			deleted: { idempotency: 0, invitations: 2 },
			exhausted: false,
			cutoffs: { invitations: new Date(clock.now().getTime() - DAY) },
		});
		const left = async (tenantId: string, invitationId: string) =>
			memory.readInvitation({ tenantId, resourceId: project.id, invitationId });
		expect(await left(tenantA, first.id)).toBeUndefined();
		expect(await left(tenantB, second.id)).toBeUndefined();
		expect(await prune()).toMatchObject({ deleted: { invitations: 1 }, exhausted: true });
		expect(await prune()).toMatchObject({ deleted: { invitations: 0 }, exhausted: true });
		// Only invitations were requested, so the idempotency records all remain.
		expect(
			await memory.pruneSettledRecords({
				scope: { allTenants: true },
				kinds: ["idempotency"],
				idempotencyRetentionMs: DAY,
				limit: 2,
			}),
		).toMatchObject({ deleted: { idempotency: 2, invitations: 0 }, exhausted: false });
	});

	test("deletes nothing for an invalid request or a non-finite clock", async () => {
		const { clock, memory, issue } = setup();
		const lapsed = await issue(tenantA, "issue-lapsed", MINUTE);
		clock.advance(DAY);
		await expect(
			memory.pruneSettledRecords({
				scope: { allTenants: true },
				kinds: ["idempotency", "invitations"],
				idempotencyRetentionMs: HOUR,
				invitationRetentionMs: DAY,
				limit: 10,
			}),
		).rejects.toMatchObject({ code: "RETENTION_TOO_SHORT" });
		clock.value = new Date(Number.NaN);
		await expect(
			memory.pruneSettledRecords({
				scope: { allTenants: true },
				kinds: ["invitations"],
				invitationRetentionMs: DAY,
				limit: 10,
			}),
		).rejects.toThrow(RangeError);
		expect(
			await memory.readInvitation({
				tenantId: tenantA,
				resourceId: project.id,
				invitationId: lapsed.id,
			}),
		).toBeDefined();
	});
});

describe("RetentionSchemaError", () => {
	test("reports a database state, not a bad request", () => {
		const error = new RetentionSchemaError("run the migrations");
		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(RangeError);
		expect(error).toMatchObject({
			name: "RetentionSchemaError",
			code: "SCHEMA_NOT_UPGRADED",
			message: "run the migrations",
		});
	});
});
