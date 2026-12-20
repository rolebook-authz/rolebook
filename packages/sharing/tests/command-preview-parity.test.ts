import { describe, expect, test } from "bun:test";
import { definePolicy, trustedResource } from "@rolebook/core";
import { registerAdapterCapabilities } from "../src/capabilities.js";
import { sealEffectiveState } from "../src/execution.js";
import {
	carryFactExpiryLookup,
	createFactExpiryObservation,
	observedFactExpiries,
	sealPrincipalFactExpiries,
} from "../src/fact-expiry-seal.js";
import { attachInheritedEvidence, inheritedEvidence } from "../src/hierarchy-runtime.js";
import { HierarchyUnavailableError } from "../src/hierarchy-structure.js";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	type ApplyMutationRequest,
	type MemorySharingAdapter,
	type SharingAccessSnapshot,
	type SharingAdapter,
	type SharingClock,
	type TenantIdentityAdapter,
	type TenantPrincipal,
	type TransactionalAuthorizationFact,
} from "../src/index.js";
import { attachGraphSnapshotDecision } from "../src/internal/transaction-runtime.js";

const tenantId = "workspace-a";
const owner = { type: "user", id: "owner" } as const;
const editor = { type: "user", id: "editor" } as const;
const viewer = { type: "user", id: "viewer" } as const;
const invitee = { type: "user", id: "invitee" } as const;
const project = { type: "project", id: "project-a" } as const;
const HOUR = 60 * 60 * 1_000;
const start = new Date("2025-01-01T00:00:00.000Z");

const policy = definePolicy({
	resources: {
		project: { actions: ["read", "comment", "update", "export", "manage_members"] },
	},
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_editor: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:comment" },
				{ effect: "allow", permission: "project:update" },
				{ effect: "allow", permission: "project:manage_members" },
			],
		},
		project_viewer: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:comment" },
			],
		},
		project_blocked: {
			scope: "project",
			rules: [{ effect: "deny", permission: "project:read" }],
		},
	},
});

class Clock implements SharingClock {
	value = new Date(start);
	/** Return the one provider-owned `Date` itself, so a test can mutate it in place. */
	shared = false;
	now(): Date {
		return this.shared ? this.value : new Date(this.value);
	}
}

function setup(
	options: {
		readonly withAdapter?: (memory: MemorySharingAdapter, clock: Clock) => SharingAdapter;
		readonly expiredViewer?: boolean;
		readonly viewerExpiresInHour?: boolean;
		readonly editorExpiresInHour?: boolean;
		readonly viewerRemainderMicros?: number;
		/** Give the memory adapter its own clock, offset from `start` (the sharing clock stays). */
		readonly adapterOffsetMs?: number;
		/** Seed `team1` as editor expiring in an hour and put the invitee in it. */
		readonly teamExpiresInHour?: boolean;
		/** Advance the shared clock two hours on the second resolution of the invitee. */
		readonly advanceOnSecondTargetResolution?: boolean;
		/** The sharing clock returns one mutable provider-owned `Date` on every call. */
		readonly mutableSharedClock?: boolean;
		/** Configure the memory adapter to revalidate (accept) carried authorization facts. */
		readonly acceptFacts?: boolean;
		/**
		 * Per-resolution identity override (1-based count per subject), spread over the
		 * ordinary answer: mutate eligibility, assignments, expiries, groups or facts
		 * between the gate and the closing bracket.
		 */
		readonly identityOverride?: (
			subject: { readonly type: string; readonly id: string },
			count: number,
		) =>
			| Partial<
					Pick<
						TenantPrincipal,
						| "eligible"
						| "subject"
						| "assignments"
						| "assignmentExpiries"
						| "groups"
						| "authorizationFacts"
					>
			  >
			| undefined;
	} = {},
) {
	const clock = new Clock();
	if (options.mutableSharedClock) clock.shared = true;
	const adapterClock = new Clock();
	if (options.adapterOffsetMs !== undefined)
		adapterClock.value = new Date(start.getTime() + options.adapterOffsetMs);
	const eligible = new Set(["owner", "editor", "viewer", "invitee"]);
	const resolutions: string[] = [];
	const identity: TenantIdentityAdapter = {
		async resolvePrincipal(input) {
			if (
				options.advanceOnSecondTargetResolution &&
				input.subject.id === "invitee" &&
				resolutions.includes("invitee")
			)
				clock.value = new Date(start.getTime() + 2 * HOUR);
			const count = resolutions.filter((id) => id === input.subject.id).length + 1;
			resolutions.push(input.subject.id);
			const base = {
				eligible: input.tenantId === tenantId && eligible.has(input.subject.id),
				subject: input.subject,
				tenantScope: { type: "workspace", id: input.tenantId },
				assignments: [],
				...(options.teamExpiresInHour && input.subject.id === "invitee"
					? { groups: [{ type: "team", id: "team1" }] }
					: {}),
				attributes: { email: `${input.subject.id}@example.test` },
				...(input.subject.type === "team" ? { group: true } : {}),
			};
			const override = options.identityOverride?.(input.subject, count);
			return override ? { ...base, ...override } : base;
		},
		async matchesInvitationRecipient(input) {
			if (input.recipient.type === "email")
				return input.principal.attributes?.email === input.recipient.email;
			return input.recipient.subject.id === input.principal.subject.id;
		},
	};
	const memory = createMemorySharingAdapter({
		clock: options.adapterOffsetMs === undefined ? clock : adapterClock,
		...(options.acceptFacts ? { revalidateAuthorizationFacts: () => true } : {}),
	});
	const inHour = { expiresAt: new Date(start.getTime() + HOUR) };
	memory.seed({
		tenantId,
		resourceId: project.id,
		resource: trustedResource(project),
		owner,
		memberships: [
			...(options.teamExpiresInHour
				? [{ subject: { type: "team", id: "team1" } as const, role: "editor", ...inHour }]
				: []),
			{ subject: editor, role: "editor", ...(options.editorExpiresInHour ? inHour : {}) },
			{
				subject: viewer,
				role: "viewer",
				...(options.expiredViewer || options.viewerExpiresInHour ? inHour : {}),
				...(options.viewerRemainderMicros !== undefined
					? { expiryRemainderMicros: options.viewerRemainderMicros }
					: {}),
			},
		],
	});
	if (options.expiredViewer) clock.value = new Date(start.getTime() + 2 * HOUR);
	const adapter = options.withAdapter?.(memory, clock) ?? memory;
	const tokens = createHmacInvitationTokens(generateInvitationTokenKey());
	let issued = 0;
	let ids = 0;
	const sharing = createSharing({
		definition: defineSharing({
			policy,
			resources: {
				project: {
					memberRoles: {
						editor: "project_editor",
						viewer: "project_viewer",
						blocked: "project_blocked",
					},
					ownershipRole: "project_owner",
					actions: {
						read: "project:read",
						comment: "project:comment",
						update: "project:update",
						export: "project:export",
					},
					management: {
						members: "project:manage_members",
						invitations: "project:manage_members",
						ownership: "project:manage_members",
					},
					adapter,
				},
			},
		}),
		identity,
		invitationTokens: {
			issue: () => {
				issued += 1;
				return tokens.issue();
			},
			digest: (secret) => tokens.digest(secret),
		},
		clock,
		ids: {
			next: () => {
				ids += 1;
				return `generated-${ids}`;
			},
		},
	});
	const asOwner = sharing.forTenant({ tenantId, actor: owner });
	return {
		clock,
		adapterClock,
		eligible,
		resolutions,
		memory,
		sharing,
		asOwner,
		allocations: () => ({ issued, ids }),
	};
}

const unavailable = { ok: false, code: "PREVIEW_UNAVAILABLE" } as const;

describe("previewCommand on a legacy adapter without preview facts", () => {
	// A structural wrapper that forwards everything except the new hook.
	const legacy = (memory: MemorySharingAdapter): SharingAdapter => {
		const { readCommandPreviewFacts: _omitted, ...forwarded } = memory;
		return forwarded as SharingAdapter;
	};

	test("keeps live-row and owner answers and refuses only what it cannot distinguish", async () => {
		const { asOwner, sharing } = setup({ withAdapter: legacy });
		const asEditor = sharing.forTenant({ tenantId, actor: editor });
		await expect(
			asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: editor,
				role: "viewer",
			}),
		).resolves.toEqual({ ok: false, code: "MEMBER_ALREADY_EXISTS" });
		await expect(
			asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: invitee,
				role: "viewer",
			}),
		).resolves.toMatchObject({ ok: true, after: { role: "viewer" } });
		await expect(
			asOwner.previewCommand?.({
				kind: "changeRole",
				resource: project,
				subject: editor,
				role: "viewer",
			}),
		).resolves.toMatchObject({ ok: true, after: { role: "viewer" } });
		await expect(
			asOwner.previewCommand?.({
				kind: "changeRole",
				resource: project,
				subject: invitee,
				role: "viewer",
			}),
		).resolves.toEqual(unavailable);
		await expect(
			asOwner.previewCommand?.({ kind: "revokeMember", resource: project, subject: invitee }),
		).resolves.toEqual(unavailable);
		// Owner handling precedes the missing-row answer (a non-owner manager names the owner;
		// the owner naming themselves is the earlier SELF_PROMOTION gate, as in execution).
		await expect(
			asEditor.previewCommand?.({ kind: "revokeMember", resource: project, subject: owner }),
		).resolves.toEqual({ ok: false, code: "OWNER_TRANSFER_REQUIRED" });
		await expect(
			asOwner.previewCommand?.({
				kind: "revokeInvitation",
				resource: project,
				invitationId: "some-invitation",
			}),
		).resolves.toEqual(unavailable);
		await expect(
			asOwner.previewCommand?.({ kind: "transferOwnership", resource: project, to: owner }),
		).resolves.toMatchObject({ ok: true, warnings: ["NO_ACCESS_CHANGE"] });
	});

	test.each(["grantRole", "changeRole", "revokeMember"] as const)(
		"a stale live row cannot decide legacy %s",
		async (kind) => {
			const lab = setup({
				expiredViewer: true,
				withAdapter: (memory, clock) => ({
					...legacy(memory),
					async readAccess(input) {
						// Return an otherwise coherent legacy snapshot captured just before expiry.
						clock.value = new Date(start);
						const state = await memory.readAccess(input);
						clock.value = new Date(start.getTime() + 2 * HOUR);
						return state;
					},
				}),
			});
			const member = { resource: project, subject: viewer, idempotencyKey: "legacy-expiry" };
			const command =
				kind === "revokeMember"
					? { kind, ...member }
					: { kind, ...member, role: "viewer" as const };
			expect(await lab.asOwner.previewCommand?.(command)).toEqual({ ok: false, code: "CONFLICT" });
		},
	);

	test("an expired row and a missing row are the legacy unknown for change and revoke", async () => {
		const { asOwner } = setup({ withAdapter: legacy, expiredViewer: true });
		await expect(
			asOwner.previewCommand?.({
				kind: "changeRole",
				resource: project,
				subject: viewer,
				role: "editor",
			}),
		).resolves.toEqual(unavailable);
		// A grant needs no distinction: expired and missing rows are both grantable.
		await expect(
			asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: viewer,
				role: "editor",
			}),
		).resolves.toMatchObject({ ok: true, before: { role: null }, after: { role: "editor" } });
	});
});

describe("previewCommand cross-read coherence", () => {
	/** Advance the shared clock past every seeded expiry when the second adapter read starts. */
	const lapseOnSecondRead =
		(memory: MemorySharingAdapter, clock: Clock) =>
		(input: Parameters<MemorySharingAdapter["readAccess"]>[0]) => {
			reads.count += 1;
			if (reads.count === 2) clock.value = new Date(start.getTime() + 2 * HOUR);
			return memory.readAccess(input);
		};
	const reads = { count: 0 };

	test("a legacy grant cannot mix an authorized actor with a later-lapsed duplicate", async () => {
		reads.count = 0;
		const lab = setup({
			editorExpiresInHour: true,
			viewerExpiresInHour: true,
			withAdapter: (memory, clock) => {
				const { readCommandPreviewFacts: _omitted, ...forwarded } = memory;
				return { ...forwarded, readAccess: lapseOnSecondRead(memory, clock) } as SharingAdapter;
			},
		});
		const asEditor = lab.sharing.forTenant({ tenantId, actor: editor });
		// At the authorized read the editor may manage members and the viewer already holds a
		// live row (a grant would refuse); once both lapse the editor may not manage at all.
		// No single instant has both an authorized actor and a grantable target.
		await expect(
			asEditor.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: viewer,
				role: "viewer",
				expiresAt: new Date(start.getTime() + HOUR / 2),
			}),
		).resolves.toEqual({ ok: false, code: "CONFLICT" });
		expect(reads.count).toBe(2);
	});

	test("a transfer captures the recipient at authorization; a lapse between reads conflicts", async () => {
		const captured = setup({ viewerExpiresInHour: true });
		await expect(
			captured.asOwner.previewCommand?.({
				kind: "transferOwnership",
				resource: project,
				to: viewer,
			}),
		).resolves.toMatchObject({
			ok: true,
			before: { role: "viewer", allowed: { read: true } },
		});
		reads.count = 0;
		const lab = setup({
			viewerExpiresInHour: true,
			withAdapter: (memory, clock) => ({
				...memory,
				readAccess: lapseOnSecondRead(memory, clock),
			}),
		});
		await expect(
			lab.asOwner.previewCommand?.({
				kind: "transferOwnership",
				resource: project,
				to: viewer,
			}),
		).resolves.toEqual({ ok: false, code: "CONFLICT" });
		expect(reads.count).toBe(2);
	});

	test("a sub-millisecond remainder keeps an otherwise-lapsed row live on every read", async () => {
		const lab = setup({ viewerExpiresInHour: true, viewerRemainderMicros: 500 });
		// Exactly at the millisecond expiry: only the 500µs remainder keeps the row live.
		lab.clock.value = new Date(start.getTime() + HOUR);
		await expect(
			lab.asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: viewer,
				role: "editor",
			}),
		).resolves.toEqual({ ok: false, code: "MEMBER_ALREADY_EXISTS" });
	});
});

describe("previewCommand with independently skewed application and adapter clocks", () => {
	test("adapter ahead: the adapter's expired judgment decides, as its write would", async () => {
		// Application clock at `start` (expiry an hour away); adapter clock two hours ahead
		// (the stored row is expired by the adapter's own write-time semantics).
		const lab = setup({ viewerExpiresInHour: true, adapterOffsetMs: 2 * HOUR });
		await expect(
			lab.asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: viewer,
				role: "editor",
			}),
		).resolves.toMatchObject({ ok: true, before: { role: null }, after: { role: "editor" } });
		const retained = await lab.asOwner.previewCommand?.({
			kind: "changeRole",
			resource: project,
			subject: viewer,
			role: "editor",
		});
		expect(retained).toMatchObject({ ok: true, before: { role: null }, after: { role: null } });
		if (retained?.ok) expect(retained.after.allowed).toEqual(retained.before.allowed);
		const twin = setup({ viewerExpiresInHour: true, adapterOffsetMs: 2 * HOUR });
		await expect(
			twin.asOwner.execute({
				kind: "grantRole",
				resource: project,
				subject: viewer,
				role: "editor",
				idempotencyKey: "skew-ahead-grant",
			}),
		).resolves.toMatchObject({ ok: true, code: "APPLIED" });
	});

	test("adapter behind: the adapter's live judgment decides, as its write would", async () => {
		// Adapter clock at `start` (row live for another hour); application clock two hours on.
		const lab = setup({ viewerExpiresInHour: true, adapterOffsetMs: 0 });
		lab.clock.value = new Date(start.getTime() + 2 * HOUR);
		await expect(
			lab.asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: viewer,
				role: "editor",
			}),
		).resolves.toEqual({ ok: false, code: "MEMBER_ALREADY_EXISTS" });
		await expect(
			lab.asOwner.previewCommand?.({
				kind: "changeRole",
				resource: project,
				subject: viewer,
				role: "editor",
			}),
		).resolves.toMatchObject({
			ok: true,
			before: { role: "viewer" },
			after: { role: "editor" },
		});
		const twin = setup({ viewerExpiresInHour: true, adapterOffsetMs: 0 });
		twin.clock.value = new Date(start.getTime() + 2 * HOUR);
		await expect(
			twin.asOwner.execute({
				kind: "grantRole",
				resource: project,
				subject: viewer,
				role: "editor",
				idempotencyKey: "skew-behind-grant",
			}),
		).resolves.toMatchObject({ ok: false, code: "MEMBER_ALREADY_EXISTS" });
	});
});

test("an eligible group grant and an ineligible user grant agree with fresh execution", async () => {
	for (const subject of [
		{ type: "team", id: invitee.id },
		{ type: "user", id: "absent" },
	]) {
		const previewTenant = setup().asOwner;
		const writeTenant = setup().asOwner;
		const command = { kind: "grantRole", resource: project, subject, role: "viewer" } as const;
		const preview = await previewTenant.previewCommand?.(command);
		const written = await writeTenant.execute({ ...command, idempotencyKey: "parity" });
		expect(preview?.ok).toBe(written.ok);
		if (subject.type === "team") {
			expect(written.ok).toBe(true);
			expect(preview).toMatchObject({ ok: true, after: { role: "viewer" } });
		} else {
			expect(written.ok).toBe(false);
			expect(preview).toMatchObject({ ok: false, code: written.code });
		}
	}
});

describe("previewCommand with a supported custom adapter", () => {
	test("an expiry crossed between preview reads does not mix live and expired snapshots", async () => {
		for (const crossBeforeFacts of [true, false]) {
			const pastExpiry = new Date(start.getTime() + 2 * HOUR);
			const lab = setup({
				expiredViewer: true,
				withAdapter: (memory, clock) => ({
					...memory,
					async readCommandPreviewFacts(input) {
						if (crossBeforeFacts) clock.value = pastExpiry;
						const facts = await memory.readCommandPreviewFacts?.(input);
						clock.value = pastExpiry;
						return facts;
					},
				}),
			});
			lab.clock.value = new Date(start);
			await expect(
				lab.asOwner.previewCommand?.({
					kind: "changeRole",
					resource: project,
					subject: viewer,
					role: "editor",
				}),
			).resolves.toEqual({ ok: false, code: "CONFLICT" });
		}
	});

	test("a forwarding wrapper that keeps the hook previews from stored state", async () => {
		const { asOwner } = setup({
			withAdapter: (memory) => ({ ...memory }) as SharingAdapter,
			expiredViewer: true,
		});
		await expect(
			asOwner.previewCommand?.({
				kind: "changeRole",
				resource: project,
				subject: viewer,
				role: "editor",
			}),
		).resolves.toMatchObject({
			ok: true,
			before: { role: null },
			after: { role: null, allowed: { read: false } },
		});
		await expect(
			asOwner.previewCommand?.({ kind: "revokeMember", resource: project, subject: invitee }),
		).resolves.toEqual({ ok: false, code: "NOT_FOUND_OR_DENIED" });
	});

	test("a confirmed deletion conflicts while unavailable adapter evidence remains unknown", async () => {
		for (const deleted of [true, false]) {
			const lab = setup({
				withAdapter: (memory) => ({
					...memory,
					async readCommandPreviewFacts(input) {
						if (!deleted) return undefined;
						expect(
							await memory.resourceDeleted({
								tenantId,
								resourceId: project.id,
								actor: owner,
								idempotencyKey: "delete",
								occurredAt: start,
							}),
						).toBe("applied");
						return memory.readCommandPreviewFacts?.(input);
					},
				}),
			});
			expect(
				await lab.asOwner.previewCommand?.({
					kind: "changeRole",
					resource: project,
					subject: viewer,
					role: "editor",
				}),
			).toEqual({ ok: false, code: deleted ? "CONFLICT" : "PREVIEW_UNAVAILABLE" });
		}
	});

	test("evidence that changed during the read is a conflict", async () => {
		let sharingRef: ReturnType<typeof setup>["sharing"] | undefined;
		let changed = false;
		const lab = setup({
			withAdapter: (memory) =>
				({
					...memory,
					async readCommandPreviewFacts(input) {
						if (!changed) {
							changed = true;
							// A real write lands between the gate and the evidence read.
							await sharingRef?.forTenant({ tenantId, actor: owner }).execute({
								kind: "grantRole",
								resource: project,
								subject: invitee,
								role: "viewer",
								idempotencyKey: "during-evidence",
							});
						}
						return memory.readCommandPreviewFacts?.(input);
					},
				}) as SharingAdapter,
		});
		sharingRef = lab.sharing;
		await expect(
			lab.asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: invitee,
				role: "editor",
			}),
		).resolves.toEqual({ ok: false, code: "CONFLICT" });
	});
});

describe("previewCommand allocation and identity discipline", () => {
	test("a governed command needs an authoritative route before resolving ordinary identities", async () => {
		const { asOwner, resolutions } = setup({
			withAdapter: (memory) => ({
				...memory,
				governanceGate: {
					beforeMutation() {
						throw new Error("a preview must never enter the writer");
					},
				},
			}),
		});
		await expect(
			asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: invitee,
				role: "viewer",
			}),
		).resolves.toEqual(unavailable);
		expect(resolutions).toEqual([]);
	});

	test("issueInvitation preview validates without calling the token or ID generators", async () => {
		const { asOwner, allocations } = setup();
		const before = allocations();
		await expect(
			asOwner.previewCommand?.({
				kind: "issueInvitation",
				resource: project,
				recipient: { type: "email", email: "invitee@example.test" },
				role: "viewer",
				expiresAt: new Date(start.getTime() + HOUR),
			}),
		).resolves.toMatchObject({ ok: true, subject: null, warnings: ["NO_ACCESS_CHANGE"] });
		// A refused issue preview allocates nothing either (and claims no idempotency key: the
		// same command executed afterwards applies fresh).
		await expect(
			asOwner.previewCommand?.({
				kind: "issueInvitation",
				resource: project,
				recipient: { type: "email", email: "invitee@example.test" },
				role: "viewer",
				expiresAt: new Date(start.getTime() - HOUR),
			}),
		).resolves.toEqual({ ok: false, code: "INVITATION_EXPIRED" });
		expect(allocations()).toEqual(before);
		const issued = await asOwner.execute({
			kind: "issueInvitation",
			resource: project,
			recipient: { type: "email", email: "invitee@example.test" },
			role: "viewer",
			expiresAt: new Date(start.getTime() + HOUR),
			idempotencyKey: "issue-after-preview",
		});
		expect(issued).toMatchObject({ ok: true, code: "APPLIED" });
		expect(allocations().issued).toBe(before.issued + 1);
	});

	test("a missing member's revocation is refused before the target identity is consulted", async () => {
		const { asOwner, resolutions } = setup();
		const before = resolutions.length;
		await expect(
			asOwner.previewCommand?.({ kind: "revokeMember", resource: project, subject: invitee }),
		).resolves.toEqual({ ok: false, code: "NOT_FOUND_OR_DENIED" });
		expect(resolutions.slice(before)).not.toContain("invitee");
	});

	test("revoking an inactive subject's live row previews and executes as cleanup", async () => {
		const lab = setup();
		const asViewer = lab.sharing.forTenant({ tenantId, actor: viewer });
		lab.eligible.delete("viewer");
		// The inactive subject is denied every action before the revocation…
		for (const action of ["read", "comment", "update", "export"] as const) {
			expect((await asViewer.authorize({ resource: project, action })).allowed).toBe(false);
		}
		const preview = await lab.asOwner.previewCommand?.({
			kind: "revokeMember",
			resource: project,
			subject: viewer,
		});
		expect(preview).toEqual({
			ok: true,
			subject: viewer,
			before: {
				role: "viewer",
				allowed: { read: false, comment: false, update: false, export: false },
			},
			after: {
				role: null,
				allowed: { read: false, comment: false, update: false, export: false },
			},
			warnings: [],
		});
		await expect(
			lab.asOwner.execute({
				kind: "revokeMember",
				resource: project,
				subject: viewer,
				idempotencyKey: "revoke-inactive",
			}),
		).resolves.toMatchObject({ ok: true, code: "APPLIED" });
		// …and after it.
		for (const action of ["read", "comment", "update", "export"] as const) {
			expect((await asViewer.authorize({ resource: project, action })).allowed).toBe(false);
		}
	});
});

describe("previewCommand coherence of actor authority and target group grants", () => {
	const legacy = (memory: MemorySharingAdapter): SharingAdapter => {
		const { readCommandPreviewFacts: _omitted, ...forwarded } = memory;
		return forwarded as SharingAdapter;
	};
	const groupedCommand = {
		kind: "grantRole",
		resource: project,
		subject: invitee,
		role: "viewer",
		expiresAt: new Date(start.getTime() + HOUR / 2),
	} as const;

	test("grouped expiry between reads conflicts, with and without the hook", async () => {
		for (const withAdapter of [undefined, legacy]) {
			const lab = setup({
				editorExpiresInHour: true,
				teamExpiresInHour: true,
				advanceOnSecondTargetResolution: true,
				...(withAdapter ? { withAdapter } : {}),
			});
			// At the gate read the editor may manage and the invitee already reads and
			// updates through the team; once both grants lapse together the editor may not
			// manage at all. No single instant supports the mixed preview.
			await expect(
				lab.sharing.forTenant({ tenantId, actor: editor }).previewCommand?.(groupedCommand),
			).resolves.toEqual({ ok: false, code: "CONFLICT" });
		}
		// Without the lapse the same preview is coherent and shows the team access.
		const steady = setup({ editorExpiresInHour: true, teamExpiresInHour: true });
		await expect(
			steady.sharing.forTenant({ tenantId, actor: editor }).previewCommand?.(groupedCommand),
		).resolves.toMatchObject({
			ok: true,
			before: { role: null, allowed: { read: true, update: true } },
			after: { role: "viewer" },
		});
	});

	test("target-only group lapse with a proposed expiry conflicts at the closing facts read", async () => {
		const lab = setup({ teamExpiresInHour: true, advanceOnSecondTargetResolution: true });
		// The owner stays authorized, but the proposed half-hour expiry was live when the
		// facts were read and is past by the closing bracket: no instant supports it.
		await expect(lab.asOwner.previewCommand?.(groupedCommand)).resolves.toEqual({
			ok: false,
			code: "CONFLICT",
		});
	});

	test("target-only group lapse without a proposed expiry matches execution after the lapse", async () => {
		const lab = setup({ teamExpiresInHour: true, advanceOnSecondTargetResolution: true });
		const preview = await lab.asOwner.previewCommand?.({
			kind: "grantRole",
			resource: project,
			subject: invitee,
			role: "viewer",
		});
		expect(preview).toMatchObject({
			ok: true,
			before: { role: null, allowed: { read: false, update: false } },
			after: { role: "viewer", allowed: { read: true, update: false } },
		});
		// The executed twin at the lapsed clock does exactly that.
		const twin = setup({ teamExpiresInHour: true });
		twin.clock.value = new Date(start.getTime() + 2 * HOUR);
		await expect(
			twin.asOwner.execute({
				kind: "grantRole",
				resource: project,
				subject: invitee,
				role: "viewer",
				idempotencyKey: "target-only-lapse",
			}),
		).resolves.toMatchObject({ ok: true, code: "APPLIED" });
		const permissions = await twin.sharing
			.forTenant({ tenantId, actor: invitee })
			.permissions({ resource: project });
		if (!permissions.ok) throw new Error("twin permissions denied");
		expect(permissions.permissions.allowed).toMatchObject({ read: true, update: false });
	});
});

describe("previewCommand proposed absolute expiry under clock skew", () => {
	const proposed = new Date(start.getTime() + HOUR);

	test.each(["grantRole", "changeRole"] as const)(
		"adapter ahead: %s with an adapter-expired proposed expiry is not live, as the twin gets",
		async (kind) => {
			const subject = kind === "grantRole" ? invitee : viewer;
			const command =
				kind === "grantRole"
					? { kind, resource: project, subject, role: "editor" as const, expiresAt: proposed }
					: { kind, resource: project, subject, role: "editor" as const, expiresAt: proposed };
			const lab = setup({ adapterOffsetMs: 2 * HOUR });
			const preview = await lab.asOwner.previewCommand?.(command);
			expect(preview).toMatchObject({ ok: true, after: { role: null } });
			// The grant target gains nothing; the change target's permanent row is replaced
			// by the adapter-expired one and loses what it had. Either way nothing is live.
			if (preview?.ok)
				expect(Object.values(preview.after.allowed).every((allowed) => !allowed)).toBe(true);
			const twin = setup({ adapterOffsetMs: 2 * HOUR });
			await expect(
				twin.asOwner.execute({ ...command, idempotencyKey: `skew-ahead-${kind}` }),
			).resolves.toMatchObject({ ok: true, code: "APPLIED" });
			const description = await twin.asOwner.describeAccess({ resource: project });
			if (!description.ok) throw new Error("twin description denied");
			expect(
				description.access.members.find((entry) => entry.subject.id === subject.id),
			).toBeUndefined();
		},
	);

	test("adapter behind: a proposed expiry live on both clocks previews live", async () => {
		const lab = setup({ adapterOffsetMs: -HOUR });
		await expect(
			lab.asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: invitee,
				role: "editor",
				expiresAt: proposed,
			}),
		).resolves.toMatchObject({
			ok: true,
			after: { role: "editor", allowed: { read: true, update: true } },
		});
	});

	test("clearing an expiry needs no adapter judgment and previews permanent", async () => {
		const lab = setup({ viewerExpiresInHour: true, adapterOffsetMs: 2 * HOUR });
		await expect(
			lab.asOwner.previewCommand?.({
				kind: "changeRole",
				resource: project,
				subject: viewer,
				role: "editor",
				expiresAt: null,
			}),
		).resolves.toMatchObject({ ok: true, before: { role: null }, after: { role: "editor" } });
	});

	test("a hook without the proposed judgment and a legacy adapter answer unavailable", async () => {
		const legacy = (memory: MemorySharingAdapter): SharingAdapter => {
			const { readCommandPreviewFacts: _omitted, ...forwarded } = memory;
			return forwarded as SharingAdapter;
		};
		const command = {
			kind: "grantRole",
			resource: project,
			subject: invitee,
			role: "editor",
			expiresAt: proposed,
		} as const;
		await expect(setup({ withAdapter: legacy }).asOwner.previewCommand?.(command)).resolves.toEqual(
			unavailable,
		);
		const oldHook = setup({
			withAdapter: (memory) => ({
				...memory,
				async readCommandPreviewFacts(input) {
					const facts = await memory.readCommandPreviewFacts?.(input);
					if (!facts) return facts;
					const { proposedExpiryLive: _dropped, ...rest } = facts;
					return rest;
				},
			}),
		});
		await expect(oldHook.asOwner.previewCommand?.(command)).resolves.toEqual(unavailable);
		// Omitting the expiry on either route still previews: nothing needs judging.
		await expect(
			setup({ withAdapter: legacy }).asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: invitee,
				role: "editor",
			}),
		).resolves.toMatchObject({ ok: true, after: { role: "editor" } });
	});
});

describe("previewCommand deferred unavailable for hooks without the proposed judgment", () => {
	const proposed = new Date(start.getTime() + HOUR);
	const dropJudgment = (memory: MemorySharingAdapter): SharingAdapter => ({
		...memory,
		async readCommandPreviewFacts(input) {
			const facts = await memory.readCommandPreviewFacts?.(input);
			if (!facts) return facts;
			const { proposedExpiryLive: _dropped, ...rest } = facts;
			return rest;
		},
	});

	test("refusals established without the judgment precede the unavailable answer", async () => {
		const { asOwner } = setup({ withAdapter: dropJudgment });
		await expect(
			asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: editor,
				role: "viewer",
				expiresAt: proposed,
			}),
		).resolves.toEqual({ ok: false, code: "MEMBER_ALREADY_EXISTS" });
		await expect(
			asOwner.previewCommand?.({
				kind: "changeRole",
				resource: project,
				subject: invitee,
				role: "viewer",
				expiresAt: proposed,
			}),
		).resolves.toEqual({ ok: false, code: "NOT_FOUND_OR_DENIED" });
		// Only a preview that actually needs the judgment answers unavailable.
		await expect(
			asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: invitee,
				role: "viewer",
				expiresAt: proposed,
			}),
		).resolves.toEqual(unavailable);
	});

	test("a conflict established without the judgment also precedes it", async () => {
		const { asOwner } = setup({
			withAdapter: (memory) => ({
				...dropJudgment(memory),
				async readCommandPreviewFacts(input) {
					const facts = await dropJudgment(memory).readCommandPreviewFacts?.(input);
					return facts ? { ...facts, sharingRevision: "999" } : facts;
				},
			}),
		});
		await expect(
			asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: invitee,
				role: "viewer",
				expiresAt: proposed,
			}),
		).resolves.toEqual({ ok: false, code: "CONFLICT" });
	});

	test("an own undefined judgment is malformed at once, on identical otherwise-refusable input", async () => {
		// The identical grant to a live member: an ABSENT judgment defers unavailable and
		// yields MEMBER_ALREADY_EXISTS (first test above), while an own `undefined` has the
		// hook answering malformedly, so it is unavailable immediately and never deferred.
		const { asOwner } = setup({
			withAdapter: (memory) => ({
				...memory,
				async readCommandPreviewFacts(input) {
					const facts = await memory.readCommandPreviewFacts?.(input);
					return facts ? { ...facts, proposedExpiryLive: undefined as unknown as boolean } : facts;
				},
			}),
		});
		const otherwiseRefusable = {
			kind: "grantRole",
			resource: project,
			subject: editor,
			role: "viewer",
			expiresAt: proposed,
		} as const;
		await expect(asOwner.previewCommand?.(otherwiseRefusable)).resolves.toEqual(unavailable);
		const absent = setup({ withAdapter: dropJudgment });
		await expect(absent.asOwner.previewCommand?.(otherwiseRefusable)).resolves.toEqual({
			ok: false,
			code: "MEMBER_ALREADY_EXISTS",
		});
	});

	test("a present non-boolean judgment is malformed, never deferred", async () => {
		const { asOwner } = setup({
			withAdapter: (memory) => ({
				...memory,
				async readCommandPreviewFacts(input) {
					const facts = await memory.readCommandPreviewFacts?.(input);
					return facts ? { ...facts, proposedExpiryLive: "yes" as unknown as boolean } : facts;
				},
			}),
		});
		await expect(
			asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: editor,
				role: "viewer",
				expiresAt: proposed,
			}),
		).resolves.toEqual(unavailable);
	});
});

describe("previewCommand revoke cleanup and eligibility lost after preparation", () => {
	test("cleanup confirms the target is still ineligible at closing time", async () => {
		const lab = setup({
			identityOverride: (subject, count) =>
				subject.id === "viewer" ? { eligible: count > 1 } : undefined,
		});
		await expect(
			lab.asOwner.previewCommand?.({ kind: "revokeMember", resource: project, subject: viewer }),
		).resolves.toEqual({ ok: false, code: "CONFLICT" });
	});

	test("cleanup completes the closing facts check before succeeding", async () => {
		let calls = 0;
		const lab = setup({
			withAdapter: (memory) => ({
				...memory,
				async readCommandPreviewFacts(input) {
					calls += 1;
					const facts = await memory.readCommandPreviewFacts?.(input);
					return facts && calls > 1
						? { ...facts, membership: { stored: null, live: false } }
						: facts;
				},
			}),
		});
		lab.eligible.delete("viewer");
		await expect(
			lab.asOwner.previewCommand?.({ kind: "revokeMember", resource: project, subject: viewer }),
		).resolves.toEqual({ ok: false, code: "CONFLICT" });
	});

	test("eligibility lost after preparation conflicts; initial ineligibility is preserved", async () => {
		const lost = setup({
			identityOverride: (subject, count) =>
				subject.id === "invitee" && count > 1 ? { eligible: false } : undefined,
		});
		await expect(
			lost.asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: invitee,
				role: "viewer",
			}),
		).resolves.toEqual({ ok: false, code: "CONFLICT" });

		const initial = setup();
		initial.eligible.delete("invitee");
		await expect(
			initial.asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: invitee,
				role: "viewer",
			}),
		).resolves.toEqual({ ok: false, code: "NOT_TENANT_MEMBER" });
	});

	test("eligibility lost at the closing bracket conflicts", async () => {
		const lab = setup({
			identityOverride: (subject, count) =>
				subject.id === "invitee" && count > 2 ? { eligible: false } : undefined,
		});
		await expect(
			lab.asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: invitee,
				role: "viewer",
			}),
		).resolves.toEqual({ ok: false, code: "CONFLICT" });
	});
});

describe("previewCommand closing revalidation of identity-based authorization", () => {
	const newcomer = { type: "user", id: "newcomer" } as const;
	const editorAssignment = {
		subject: invitee,
		role: "project_editor",
		scope: { resource: project, appliesTo: "self" as const },
	};

	test("an actor who loses eligibility by closing time conflicts, with no new refusal code", async () => {
		const lab = setup({
			identityOverride: (subject, count) =>
				subject.id === "editor" && count > 1 ? { eligible: false } : undefined,
		});
		await expect(
			lab.sharing.forTenant({ tenantId, actor: editor }).previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: invitee,
				role: "viewer",
			}),
		).resolves.toEqual({ ok: false, code: "CONFLICT" });
	});

	test("a dropped actor assignment removes the authorization the gate used", async () => {
		const steady = setup({
			identityOverride: (subject) =>
				subject.id === "invitee" ? { assignments: [editorAssignment] } : undefined,
		});
		steady.eligible.add("newcomer");
		await expect(
			steady.sharing.forTenant({ tenantId, actor: invitee }).previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: newcomer,
				role: "viewer",
			}),
		).resolves.toMatchObject({ ok: true, after: { role: "viewer" } });

		const dropped = setup({
			identityOverride: (subject, count) =>
				subject.id === "invitee"
					? { assignments: count === 1 ? [editorAssignment] : [] }
					: undefined,
		});
		dropped.eligible.add("newcomer");
		await expect(
			dropped.sharing.forTenant({ tenantId, actor: invitee }).previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: newcomer,
				role: "viewer",
			}),
		).resolves.toEqual({ ok: false, code: "CONFLICT" });
	});

	test("an actor who joins the target group by closing time conflicts", async () => {
		const team = { type: "team", id: "team1" } as const;
		const joined = setup({
			identityOverride: (subject, count) =>
				subject.id === "editor" && count > 1 ? { groups: [team] } : undefined,
		});
		joined.eligible.add("team1");
		await expect(
			joined.sharing.forTenant({ tenantId, actor: editor }).previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: team,
				role: "viewer",
			}),
		).resolves.toEqual({ ok: false, code: "CONFLICT" });
	});

	test("target group ordering never conflicts; dropping a sole dead assignment does", async () => {
		const teamA = { type: "team", id: "team-a" } as const;
		const teamB = { type: "team", id: "team-b" } as const;
		const reordered = setup({
			identityOverride: (subject, count) =>
				subject.id === "invitee"
					? { groups: count <= 2 ? [teamA, teamB] : [teamB, teamA] }
					: undefined,
		});
		await expect(
			reordered.asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: invitee,
				role: "viewer",
			}),
		).resolves.toMatchObject({ ok: true, after: { role: "viewer" } });

		const deadAssignment = {
			subject: invitee,
			role: "project_viewer",
			scope: { resource: project, appliesTo: "self" as const },
		};
		// Core fails the WHOLE binding closed while the dead assignment is attested, so
		// dropping it changes what Core consumes (unusable -> usable): a conflict, exactly
		// as adding it would be. (Supersedes the earlier filtered-comparison expectation.)
		const droppedDead = setup({
			identityOverride: (subject, count) =>
				subject.id !== "invitee"
					? undefined
					: count <= 2
						? { assignments: [deadAssignment], assignmentExpiries: [start.getTime() - HOUR] }
						: { assignments: [] },
		});
		await expect(
			droppedDead.asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: invitee,
				role: "editor",
			}),
		).resolves.toEqual({ ok: false, code: "CONFLICT" });
	});

	test("a live target assignment added by closing time conflicts", async () => {
		const lab = setup({
			identityOverride: (subject, count) =>
				subject.id === "invitee" && count > 2 ? { assignments: [editorAssignment] } : undefined,
		});
		await expect(
			lab.asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: invitee,
				role: "viewer",
			}),
		).resolves.toEqual({ ok: false, code: "CONFLICT" });
	});
});

describe("previewCommand evidence as Core consumes it", () => {
	const conflict = { ok: false, code: "CONFLICT" } as const;
	const denied = { read: false, comment: false, update: false, export: false } as const;
	const viewerAllowed = { read: true, comment: true, update: false, export: false } as const;
	const grantInvitee = { kind: "grantRole", resource: project, subject: invitee } as const;
	const scope = { resource: project, appliesTo: "self" as const };
	const viewerAssignment = { subject: invitee, role: "project_viewer", scope };
	const editorAssignment = { subject: invitee, role: "project_editor", scope };
	const past = start.getTime() - HOUR;
	const future = start.getTime() + HOUR;
	const fact = (
		values: Readonly<Record<string, string>>,
		expiresAt?: number,
	): TransactionalAuthorizationFact =>
		Object.freeze({
			type: "test.fact",
			tenantId,
			subject: invitee,
			values,
			...(expiresAt === undefined ? {} : { expiresAt }),
		});

	test("a subject attribute flip at closing time conflicts; steady nested attributes do not", async () => {
		const attributed = (tier: string) => ({
			...invitee,
			attributes: { tier, flags: ["beta", "early"], meta: { level: 2 } },
		});
		const steady = setup({
			identityOverride: (subject) =>
				subject.id === "invitee" ? { subject: attributed("gold") } : undefined,
		});
		await expect(
			steady.asOwner.previewCommand?.({ ...grantInvitee, role: "viewer" }),
		).resolves.toMatchObject({
			ok: true,
			before: { role: null, allowed: denied },
			after: { role: "viewer", allowed: viewerAllowed },
		});
		const flipped = setup({
			identityOverride: (subject, count) =>
				subject.id === "invitee"
					? { subject: attributed(count > 2 ? "silver" : "gold") }
					: undefined,
		});
		await expect(
			flipped.asOwner.previewCommand?.({ ...grantInvitee, role: "viewer" }),
		).resolves.toEqual(conflict);
	});

	test("reordered assignments, facts and groups are effectively identical evidence", async () => {
		const teamA = { type: "team", id: "team-a" } as const;
		const teamB = { type: "team", id: "team-b" } as const;
		const live = [
			{ assignments: [editorAssignment, viewerAssignment], assignmentExpiries: [future, null] },
			{ assignments: [viewerAssignment, editorAssignment], assignmentExpiries: [null, future] },
		] as const;
		const lab = setup({
			identityOverride: (subject, count) =>
				subject.id !== "invitee"
					? undefined
					: {
							...live[count > 2 ? 1 : 0],
							groups: count > 2 ? [teamB, teamA] : [teamA, teamB],
							authorizationFacts:
								count > 2
									? [fact({ k: "b" }, future), fact({ k: "a" })]
									: [fact({ k: "a" }), fact({ k: "b" }, future)],
						},
		});
		// The editor assignment already allows read/comment/update before the grant.
		await expect(
			lab.asOwner.previewCommand?.({ ...grantInvitee, role: "viewer" }),
		).resolves.toMatchObject({
			ok: true,
			before: { role: null, allowed: { read: true, comment: true, update: true, export: false } },
			after: {
				role: "viewer",
				allowed: { read: true, comment: true, update: true, export: false },
			},
		});
	});

	test("adding a sole dead assignment conflicts; a steadily dead assignment stays unusable on both sides", async () => {
		const added = setup({
			identityOverride: (subject, count) =>
				subject.id === "invitee" && count > 2
					? { assignments: [viewerAssignment], assignmentExpiries: [past] }
					: undefined,
		});
		await expect(
			added.asOwner.previewCommand?.({ ...grantInvitee, role: "viewer" }),
		).resolves.toEqual(conflict);
		// Two already-unusable bindings: the preview succeeds from the opening binding,
		// whose Core decisions are all-denied before AND after, while the direct role
		// still shows the granted row.
		const steadyDead = setup({
			identityOverride: (subject) =>
				subject.id === "invitee"
					? { assignments: [viewerAssignment], assignmentExpiries: [past] }
					: undefined,
		});
		await expect(
			steadyDead.asOwner.previewCommand?.({ ...grantInvitee, role: "editor" }),
		).resolves.toMatchObject({
			ok: true,
			before: { role: null, allowed: denied },
			after: { role: "editor", allowed: denied },
		});
	});

	test("target authorizationFacts: live, mutated, and dead added or dropped", async () => {
		const withFacts = (
			opening: readonly TransactionalAuthorizationFact[],
			closing: readonly TransactionalAuthorizationFact[],
		) =>
			setup({
				identityOverride: (subject, count) =>
					subject.id === "invitee"
						? { authorizationFacts: count > 2 ? closing : opening }
						: undefined,
			});
		await expect(
			withFacts([fact({ k: "a" }, future)], [fact({ k: "a" }, future)]).asOwner.previewCommand?.({
				...grantInvitee,
				role: "viewer",
			}),
		).resolves.toMatchObject({
			ok: true,
			after: { role: "viewer", allowed: viewerAllowed },
		});
		await expect(
			withFacts([fact({ k: "a" }, future)], [fact({ k: "b" }, future)]).asOwner.previewCommand?.({
				...grantInvitee,
				role: "viewer",
			}),
		).resolves.toEqual(conflict);
		await expect(
			withFacts([], [fact({ k: "a" }, past)]).asOwner.previewCommand?.({
				...grantInvitee,
				role: "viewer",
			}),
		).resolves.toEqual(conflict);
		await expect(
			withFacts([fact({ k: "a" }, past)], []).asOwner.previewCommand?.({
				...grantInvitee,
				role: "viewer",
			}),
		).resolves.toEqual(conflict);
		// A steadily expired fact: unusable on both sides, all-denied, role still shown.
		await expect(
			withFacts([fact({ k: "a" }, past)], [fact({ k: "a" }, past)]).asOwner.previewCommand?.({
				...grantInvitee,
				role: "viewer",
			}),
		).resolves.toMatchObject({
			ok: true,
			before: { role: null, allowed: denied },
			after: { role: "viewer", allowed: denied },
		});
	});

	// A graph adapter dresses the memory adapter: each invitee-projected read attaches
	// the next scripted graph decision, so opening and closing snapshots can carry
	// different graph-derived groups/facts while raw identity answers never change.
	const graphAdapter =
		(
			decisions: readonly {
				readonly groups: readonly { readonly type: string; readonly id: string }[];
				readonly facts: readonly TransactionalAuthorizationFact[];
			}[],
		) =>
		(memory: MemorySharingAdapter): SharingAdapter => {
			let reads = 0;
			return {
				...memory,
				readAccess: async (input) => {
					const state = await memory.readAccess(input);
					if (state && input.requiredEligibleSubjects[0]?.id === "invitee") {
						const decision = decisions[Math.min(reads, decisions.length - 1)];
						reads += 1;
						if (decision) attachGraphSnapshotDecision(state, { teamType: "team", ...decision });
					}
					return state;
				},
			};
		};

	test("a graph-derived group change between snapshots conflicts; a steady graph does not", async () => {
		const teamA = { type: "team", id: "team-a" } as const;
		const teamB = { type: "team", id: "team-b" } as const;
		const changed = setup({
			withAdapter: graphAdapter([
				{ groups: [teamA], facts: [] },
				{ groups: [teamB], facts: [] },
			]),
		});
		await expect(
			changed.asOwner.previewCommand?.({ ...grantInvitee, role: "viewer" }),
		).resolves.toEqual(conflict);
		const steady = setup({
			withAdapter: graphAdapter([{ groups: [teamA], facts: [] }]),
		});
		await expect(
			steady.asOwner.previewCommand?.({ ...grantInvitee, role: "viewer" }),
		).resolves.toMatchObject({ ok: true, after: { role: "viewer", allowed: viewerAllowed } });
	});

	test("invalid graph fact expiries: added or dropped conflicts; invalid on both sides is pinned unusable", async () => {
		const invalid = (expiresAt: number): TransactionalAuthorizationFact => ({
			type: "test.fact",
			tenantId,
			subject: invitee,
			values: { k: "a" },
			expiresAt,
		});
		const added = setup({
			withAdapter: graphAdapter([
				{ groups: [], facts: [] },
				{ groups: [], facts: [invalid(Number.NaN)] },
			]),
		});
		await expect(
			added.asOwner.previewCommand?.({ ...grantInvitee, role: "viewer" }),
		).resolves.toEqual(conflict);
		const dropped = setup({
			withAdapter: graphAdapter([
				{ groups: [], facts: [invalid(Number.NaN)] },
				{ groups: [], facts: [] },
			]),
		});
		await expect(
			dropped.asOwner.previewCommand?.({ ...grantInvitee, role: "viewer" }),
		).resolves.toEqual(conflict);
		// Two already-invalid bindings (different invalid ends): equal as Core consumes
		// them — the preview succeeds, all-denied on both sides, role still shown.
		const bothInvalid = setup({
			withAdapter: graphAdapter([
				{ groups: [], facts: [invalid(Number.NaN)] },
				{ groups: [], facts: [invalid(1.5)] },
			]),
		});
		await expect(
			bothInvalid.asOwner.previewCommand?.({ ...grantInvitee, role: "viewer" }),
		).resolves.toMatchObject({
			ok: true,
			before: { role: null, allowed: denied },
			after: { role: "viewer", allowed: denied },
		});
	});
});

describe("previewCommand final synchronous expiry check on every success path", () => {
	const conflict = { ok: false, code: "CONFLICT" } as const;
	const future = start.getTime() + HOUR;
	// Advance the shared clock past every +1h end during the SECOND (closing) facts
	// read — after the evidence comparisons and gate re-evaluation have already run —
	// so only the final synchronous check after the last awaited read can catch it.
	const advanceOnClosingFacts =
		(dropJudgment = false) =>
		(memory: MemorySharingAdapter, clock: Clock): SharingAdapter => {
			let calls = 0;
			return {
				...memory,
				async readCommandPreviewFacts(input) {
					calls += 1;
					if (calls > 1) clock.value = new Date(start.getTime() + 2 * HOUR);
					const facts = await memory.readCommandPreviewFacts?.(input);
					if (!facts || !dropJudgment) return facts;
					const { proposedExpiryLive: _dropped, ...rest } = facts;
					return rest;
				},
			};
		};
	const expiringFact = (subject: {
		readonly type: string;
		readonly id: string;
	}): TransactionalAuthorizationFact => ({
		type: "test.fact",
		tenantId,
		subject,
		values: { k: "a" },
		expiresAt: future,
	});

	test("main path: a target fact expiring during the closing reads conflicts, before deferred unavailable", async () => {
		const lab = setup({
			withAdapter: advanceOnClosingFacts(),
			identityOverride: (subject) =>
				subject.id === "invitee" ? { authorizationFacts: [expiringFact(invitee)] } : undefined,
		});
		await expect(
			lab.asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: invitee,
				role: "viewer",
			}),
		).resolves.toEqual(conflict);
		// The same crossing with a judgment-less hook and a proposed expiry: the
		// conflict is establishable without the judgment and precedes unavailable.
		const deferred = setup({
			withAdapter: advanceOnClosingFacts(true),
			identityOverride: (subject) =>
				subject.id === "invitee" ? { authorizationFacts: [expiringFact(invitee)] } : undefined,
		});
		await expect(
			deferred.asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: invitee,
				role: "viewer",
				expiresAt: new Date(start.getTime() + 3 * HOUR),
			}),
		).resolves.toEqual(conflict);
	});

	test("main path: an actor fact expiring during the closing reads conflicts", async () => {
		const lab = setup({
			withAdapter: advanceOnClosingFacts(),
			identityOverride: (subject) =>
				subject.id === "editor" ? { authorizationFacts: [expiringFact(editor)] } : undefined,
		});
		await expect(
			lab.sharing.forTenant({ tenantId, actor: editor }).previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: invitee,
				role: "viewer",
				expiresAt: new Date(start.getTime() + HOUR / 2),
			}),
		).resolves.toEqual(conflict);
	});

	test("invitation path: an actor fact expiring during the closing reads conflicts", async () => {
		const lab = setup({
			withAdapter: advanceOnClosingFacts(),
			identityOverride: (subject) =>
				subject.id === "owner" ? { authorizationFacts: [expiringFact(owner)] } : undefined,
		});
		await expect(
			lab.asOwner.previewCommand?.({
				kind: "issueInvitation",
				resource: project,
				recipient: { type: "email", email: "invitee@example.test" },
				role: "viewer",
				expiresAt: new Date(start.getTime() + HOUR / 2),
			}),
		).resolves.toEqual(conflict);
	});

	test("revoke cleanup path: an actor fact expiring during the closing reads conflicts", async () => {
		const lab = setup({
			withAdapter: advanceOnClosingFacts(),
			identityOverride: (subject) =>
				subject.id === "owner" ? { authorizationFacts: [expiringFact(owner)] } : undefined,
		});
		lab.eligible.delete("viewer");
		await expect(
			lab.asOwner.previewCommand?.({ kind: "revokeMember", resource: project, subject: viewer }),
		).resolves.toEqual(conflict);
	});

	test("an already-dead target end never counts as a crossing", async () => {
		// The target's sole assignment end was already dead at the gate, so its binding
		// is unusable on both sides; advancing the clock during the closing reads adds
		// no crossing, and the preview still succeeds all-denied with the granted role.
		const lab = setup({
			withAdapter: advanceOnClosingFacts(),
			identityOverride: (subject) =>
				subject.id === "invitee"
					? {
							assignments: [
								{
									subject: invitee,
									role: "project_viewer",
									scope: { resource: project, appliesTo: "self" as const },
								},
							],
							assignmentExpiries: [start.getTime() - HOUR],
						}
					: undefined,
		});
		await expect(
			lab.asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: invitee,
				role: "editor",
			}),
		).resolves.toMatchObject({
			ok: true,
			before: { role: null, allowed: { read: false } },
			after: { role: "editor", allowed: { read: false } },
		});
	});
});

describe("previewCommand final check uses opening and closing live ends", () => {
	const conflict = { ok: false, code: "CONFLICT" } as const;
	const near = start.getTime() + HOUR;
	const far = start.getTime() + 3 * HOUR;
	const factAt = (
		subject: { readonly type: string; readonly id: string },
		expiresAt: number,
	): TransactionalAuthorizationFact => ({
		type: "test.fact",
		tenantId,
		subject,
		values: { k: "a" },
		expiresAt,
	});
	// Advance past every +1h end (not +3h) during the SECOND facts read — the final
	// awaited closing read on invitation and main paths — so only the synchronous
	// final check, judging the right observation's ends, can catch a crossing.
	const advanceOnClosingFacts = (memory: MemorySharingAdapter, clock: Clock): SharingAdapter => {
		let calls = 0;
		return {
			...memory,
			async readCommandPreviewFacts(input) {
				calls += 1;
				if (calls > 1) clock.value = new Date(start.getTime() + 2 * HOUR);
				return memory.readCommandPreviewFacts?.(input);
			},
		};
	};

	test("main path: only-actor crossing with NO proposed expiry is unmasked", async () => {
		const lab = setup({
			withAdapter: advanceOnClosingFacts,
			identityOverride: (subject) =>
				subject.id === "owner" ? { authorizationFacts: [factAt(owner, near)] } : undefined,
		});
		await expect(
			lab.asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: invitee,
				role: "viewer",
			}),
		).resolves.toEqual(conflict);
	});

	test("main path: a shortened CLOSING actor end crossing in the final awaited read conflicts", async () => {
		// Opening actor end is +3h (never crosses at +2h); the closing actor
		// resolution shortens it to +1h, still live when revalidated.
		const lab = setup({
			withAdapter: advanceOnClosingFacts,
			identityOverride: (subject, count) =>
				subject.id === "owner"
					? { authorizationFacts: [factAt(owner, count > 1 ? near : far)] }
					: undefined,
		});
		await expect(
			lab.asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: invitee,
				role: "viewer",
			}),
		).resolves.toEqual(conflict);
	});

	test("main path: a shortened CLOSING target end crossing in the final awaited read conflicts", async () => {
		const lab = setup({
			withAdapter: advanceOnClosingFacts,
			identityOverride: (subject, count) =>
				subject.id === "invitee"
					? { authorizationFacts: [factAt(invitee, count > 2 ? near : far)] }
					: undefined,
		});
		await expect(
			lab.asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: invitee,
				role: "viewer",
			}),
		).resolves.toEqual(conflict);
	});

	function accountsAdapter(adapter: SharingAdapter) {
		registerAdapterCapabilities(adapter, {
			checkedQueryExecutor: false,
			pageIdentitySource: undefined,
			readEligibleSubjectsCallable: false,
			invitationRecipientFence: true,
			requiresEligibleUserInvitation: true,
			policyFence: false,
			listingKeyColumns: false,
			matchesPolicyStoreExecutor: () => false,
		});
		return adapter;
	}
	const invitation = {
		kind: "issueInvitation",
		resource: project,
		recipient: { type: "subject", subject: invitee },
		role: "viewer",
		expiresAt: new Date(start.getTime() + 4 * HOUR),
	} as const;
	for (const observation of [1, 2])
		test(`invitation recipient observation ${observation} expires during closing facts`, async () => {
			const lab = setup({
				withAdapter: (memory, clock) => accountsAdapter(advanceOnClosingFacts(memory, clock)),
				identityOverride: (subject, count) =>
					subject.id === invitee.id
						? { authorizationFacts: [factAt(invitee, count === observation ? near : far)] }
						: undefined,
			});
			expect(await lab.asOwner.previewCommand?.(invitation)).toEqual(conflict);
		});
	test("only an authorized issuer can replay after the recipient leaves", async () => {
		const lab = setup({ withAdapter: (memory) => accountsAdapter({ ...memory }) });
		const command = { ...invitation, idempotencyKey: "invite" };
		expect((await lab.asOwner.execute(command)).code).toBe("APPLIED");
		lab.eligible.delete(invitee.id);
		const retry = await lab.asOwner.execute(command);
		expect(retry.code).toBe("ALREADY_APPLIED");
		expect(retry).not.toHaveProperty("invitation");
		expect((await lab.asOwner.execute({ ...command, idempotencyKey: "new" })).code).toBe(
			"FORBIDDEN",
		);
		lab.eligible.delete(owner.id);
		expect((await lab.asOwner.execute(command)).ok).toBe(false);
	});
	test("invitation path: a shortened closing actor end conflicts", async () => {
		const lab = setup({
			withAdapter: advanceOnClosingFacts,
			identityOverride: (subject, count) =>
				subject.id === "owner"
					? { authorizationFacts: [factAt(owner, count > 1 ? near : far)] }
					: undefined,
		});
		await expect(
			lab.asOwner.previewCommand?.({
				kind: "issueInvitation",
				resource: project,
				recipient: { type: "email", email: "invitee@example.test" },
				role: "viewer",
				expiresAt: new Date(start.getTime() + HOUR / 2),
			}),
		).resolves.toEqual(conflict);
	});

	test("revoke cleanup path: a shortened closing actor end conflicts", async () => {
		const lab = setup({
			withAdapter: advanceOnClosingFacts,
			identityOverride: (subject, count) =>
				subject.id === "owner"
					? { authorizationFacts: [factAt(owner, count > 1 ? near : far)] }
					: undefined,
		});
		lab.eligible.delete("viewer");
		await expect(
			lab.asOwner.previewCommand?.({ kind: "revokeMember", resource: project, subject: viewer }),
		).resolves.toEqual(conflict);
	});
});

describe("previewCommand Core binding usability before and after", () => {
	const conflict = { ok: false, code: "CONFLICT" } as const;
	const denied = { read: false, comment: false, update: false, export: false } as const;
	const viewerAllowed = { read: true, comment: true, update: false, export: false } as const;
	const grantInvitee = { kind: "grantRole", resource: project, subject: invitee } as const;
	const scope = { resource: project, appliesTo: "self" as const };
	const viewerAssignment = { subject: invitee, role: "project_viewer", scope };
	const editorAssignment = { subject: invitee, role: "project_editor", scope };
	const dup = (count: number, assignment = viewerAssignment) =>
		Array.from({ length: count }, () => assignment);
	const withAssignments = (
		opening: TenantPrincipal["assignments"],
		closing: TenantPrincipal["assignments"],
	) =>
		setup({
			identityOverride: (subject, count) =>
				subject.id === "invitee" ? { assignments: count > 2 ? closing : opening } : undefined,
		});

	test("raw duplicate assignments crossing Core's 256 bound conflict in both directions", async () => {
		// 257 raw duplicates deduplicate to one canonical assignment, but Core
		// snapshots the RAW collection and rejects it: unusable, not equivalent.
		await expect(
			withAssignments(dup(257), dup(8)).asOwner.previewCommand?.({
				...grantInvitee,
				role: "viewer",
			}),
		).resolves.toEqual(conflict);
		await expect(
			withAssignments(dup(8), dup(257)).asOwner.previewCommand?.({
				...grantInvitee,
				role: "viewer",
			}),
		).resolves.toEqual(conflict);
		// Accepted duplicates within the bound are effectively identical evidence.
		await expect(
			withAssignments(dup(10), dup(3)).asOwner.previewCommand?.({
				...grantInvitee,
				role: "viewer",
			}),
		).resolves.toMatchObject({
			ok: true,
			before: { role: null, allowed: viewerAllowed },
			after: { role: "viewer", allowed: viewerAllowed },
		});
		// Differently oversized bindings are both rejected: one unusable token,
		// all-denied on both sides, the granted role still shown.
		await expect(
			withAssignments(dup(257), dup(300, editorAssignment)).asOwner.previewCommand?.({
				...grantInvitee,
				role: "viewer",
			}),
		).resolves.toMatchObject({
			ok: true,
			before: { role: null, allowed: denied },
			after: { role: "viewer", allowed: denied },
		});
	});

	test("a grant adding the assignment that crosses 256 flips only the after side, in both directions", async () => {
		// 255 identity assignments bind before (255) and after the grant adds its
		// membership assignment (256); 256 binds before (256) but not after (257).
		await expect(
			withAssignments(dup(255), dup(256)).asOwner.previewCommand?.({
				...grantInvitee,
				role: "viewer",
			}),
		).resolves.toEqual(conflict);
		await expect(
			withAssignments(dup(256), dup(255)).asOwner.previewCommand?.({
				...grantInvitee,
				role: "viewer",
			}),
		).resolves.toEqual(conflict);
		// Steadily at the bound: the before side decides, the after side Core rejects
		// keeps denied decisions while the direct role still shows the grant.
		await expect(
			withAssignments(dup(256), dup(256)).asOwner.previewCommand?.({
				...grantInvitee,
				role: "viewer",
			}),
		).resolves.toMatchObject({
			ok: true,
			before: { role: null, allowed: viewerAllowed },
			after: { role: "viewer", allowed: denied },
		});
	});

	test("lazy and accessor assignment errors Core rejects are unusable in both directions", async () => {
		const unknownRole = { subject: invitee, role: "project_unknown", scope };
		const mismatchedScope = {
			subject: invitee,
			role: "project_viewer",
			scope: { resource: { type: "workspace", id: tenantId }, appliesTo: "self" as const },
		};
		// An unknown role and a scope mismatch are settled only by a real check.
		// Both rejected, differently: equal, all-denied, role still shown.
		await expect(
			withAssignments([unknownRole], [mismatchedScope]).asOwner.previewCommand?.({
				...grantInvitee,
				role: "viewer",
			}),
		).resolves.toMatchObject({
			ok: true,
			before: { role: null, allowed: denied },
			after: { role: "viewer", allowed: denied },
		});
		await expect(
			withAssignments([unknownRole], [viewerAssignment]).asOwner.previewCommand?.({
				...grantInvitee,
				role: "viewer",
			}),
		).resolves.toEqual(conflict);
		await expect(
			withAssignments([viewerAssignment], [unknownRole]).asOwner.previewCommand?.({
				...grantInvitee,
				role: "viewer",
			}),
		).resolves.toEqual(conflict);
		// An own accessor `role` reads as the viewer role but is no data property:
		// Core's snapshot rejects it, so it is unusable, not equivalent to viewer.
		const accessorAssignment = Object.defineProperty({ subject: invitee, scope }, "role", {
			enumerable: true,
			get: () => "project_viewer",
		}) as typeof viewerAssignment;
		await expect(
			withAssignments([accessorAssignment], [viewerAssignment]).asOwner.previewCommand?.({
				...grantInvitee,
				role: "viewer",
			}),
		).resolves.toEqual(conflict);
		await expect(
			withAssignments([accessorAssignment], [unknownRole]).asOwner.previewCommand?.({
				...grantInvitee,
				role: "viewer",
			}),
		).resolves.toMatchObject({
			ok: true,
			before: { role: null, allowed: denied },
			after: { role: "viewer", allowed: denied },
		});
		// An accessor element whose getter throws faults the binding closed.
		const throwingAssignments: (typeof viewerAssignment)[] = [];
		Object.defineProperty(throwingAssignments, "0", {
			enumerable: true,
			get: () => {
				throw new Error("provider fault");
			},
		});
		await expect(
			withAssignments(throwingAssignments, throwingAssignments).asOwner.previewCommand?.({
				...grantInvitee,
				role: "viewer",
			}),
		).resolves.toMatchObject({
			ok: true,
			before: { role: null, allowed: denied },
			after: { role: "viewer", allowed: denied },
		});
	});
});

describe("previewCommand opening observation cannot be rewritten in place", () => {
	const viewerAllowed = { read: true, comment: true, update: false, export: false } as const;
	const editorAllowed = { read: true, comment: true, update: true, export: false } as const;
	const scope = { resource: project, appliesTo: "self" as const };
	const viewerAssignment = { subject: invitee, role: "project_viewer", scope };
	const editorAssignment = { subject: invitee, role: "project_editor", scope };

	test("in-place mutation of provider-owned assignments and subject attributes during closing reads", async () => {
		const sharedSubject = {
			type: "user",
			id: "invitee",
			attributes: { tier: "gold" },
		};
		const sharedAssignments: (typeof viewerAssignment)[] = [viewerAssignment];
		const lab = setup({
			identityOverride: (subject, count) => {
				if (subject.id !== "invitee") return undefined;
				if (count <= 2) return { subject: sharedSubject, assignments: sharedAssignments };
				// Rewrite the OPENING objects in place, then answer with evidence
				// equal to what the opening observation actually was.
				sharedSubject.attributes.tier = "silver";
				sharedAssignments.push(editorAssignment);
				return {
					subject: { type: "user", id: "invitee", attributes: { tier: "gold" } },
					assignments: [viewerAssignment],
				};
			},
		});
		await expect(
			lab.asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: invitee,
				role: "viewer",
			}),
		).resolves.toMatchObject({
			ok: true,
			before: { role: null, allowed: viewerAllowed },
			after: { role: "viewer", allowed: viewerAllowed },
		});
		expect(sharedAssignments).toHaveLength(3);
	});

	test("in-place mutation of adapter snapshot data during closing reads", async () => {
		interface MutableSnapshot {
			resourceVersion: string;
			ownership: { subject: { type: string; id: string } };
			memberships: { role: string; subject: { type: string; id: string } }[];
		}
		const lab = setup({
			withAdapter: (memory): SharingAdapter => {
				let targetReads = 0;
				let opening: MutableSnapshot | undefined;
				const ownerCopies: MutableSnapshot[] = [];
				return {
					...memory,
					async readAccess(input) {
						const state = await memory.readAccess(input);
						if (!state) return state;
						const copy = {
							...state,
							ownership: {
								...state.ownership,
								subject: { ...state.ownership.subject },
							},
							memberships: state.memberships.map((entry) => ({
								...entry,
								subject: { ...entry.subject },
								createdBy: { ...entry.createdBy },
								createdAt: new Date(entry.createdAt),
								...(entry.expiresAt ? { expiresAt: new Date(entry.expiresAt) } : {}),
							})),
						};
						const required = input.requiredEligibleSubjects[0]?.id;
						if (required === "owner") ownerCopies.push(copy);
						if (required === "viewer") {
							targetReads += 1;
							if (targetReads === 1) {
								opening = copy;
								// Rewrite every gate snapshot returned so far.
								for (const gateCopy of ownerCopies) gateCopy.resourceVersion = "mutated";
							} else if (opening) {
								opening.resourceVersion = "mutated";
								const row = opening.memberships[0];
								if (row) {
									row.role = "editor";
									row.subject.id = "mutated";
								}
								opening.ownership.subject.id = "mutated";
							}
						}
						return copy;
					},
				};
			},
		});
		await expect(
			lab.asOwner.previewCommand?.({
				kind: "changeRole",
				resource: project,
				subject: viewer,
				role: "editor",
			}),
		).resolves.toMatchObject({
			ok: true,
			before: { role: "viewer", allowed: viewerAllowed },
			after: { role: "editor", allowed: editorAllowed },
		});
	});
});

describe("previewCommand evidence decoding edges", () => {
	test("a supplied idempotency key is accepted and unchanged", async () => {
		const { asOwner, allocations } = setup();
		await expect(
			asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: invitee,
				role: "viewer",
				idempotencyKey: "caller-key-1",
			}),
		).resolves.toMatchObject({ ok: true, after: { role: "viewer" } });
		expect(allocations()).toEqual({ issued: 0, ids: 0 });
	});

	test("stored evidence whose dates do not decode is unavailable, never guessed", async () => {
		const { asOwner } = setup({
			withAdapter: (memory) => ({
				...memory,
				async readCommandPreviewFacts(input) {
					const facts = await memory.readCommandPreviewFacts?.(input);
					if (!facts?.membership?.stored) return facts;
					return {
						...facts,
						membership: {
							...facts.membership,
							stored: {
								...facts.membership.stored,
								createdAt: {} as unknown as Date,
							},
						},
					};
				},
			}),
		});
		await expect(
			asOwner.previewCommand?.({
				kind: "changeRole",
				resource: project,
				subject: editor,
				role: "viewer",
			}),
		).resolves.toEqual({ ok: false, code: "PREVIEW_UNAVAILABLE" });
	});
});

describe("previewCommand gate captures are taken when authorization observes them", () => {
	const conflict = { ok: false, code: "CONFLICT" } as const;
	const denied = { read: false, comment: false, update: false, export: false } as const;
	const near = start.getTime() + HOUR;
	const far = start.getTime() + 3 * HOUR;
	const factAt = (
		subject: { readonly type: string; readonly id: string },
		expiresAt: number,
	): TransactionalAuthorizationFact => ({
		type: "test.fact",
		tenantId,
		subject,
		values: { k: "a" },
		expiresAt,
	});
	const grantInvitee = {
		kind: "grantRole",
		resource: project,
		subject: invitee,
		role: "viewer",
	} as const;
	// Advance past every +1h end during the second (closing) facts read.
	const advanceOnClosingFacts = (memory: MemorySharingAdapter, clock: Clock): SharingAdapter => {
		let calls = 0;
		return {
			...memory,
			async readCommandPreviewFacts(input) {
				calls += 1;
				if (calls > 1) clock.value = new Date(start.getTime() + 2 * HOUR);
				return memory.readCommandPreviewFacts?.(input);
			},
		};
	};

	test("opening actor fact array mutation during preparation cannot erase the captured end", async () => {
		// The identity returns the SAME fact array for the actor on every
		// resolution; the opening preparation (first invitee resolution) empties
		// it in place. The opening gate captured the end when authorization
		// observed it, before preparation, so its crossing still conflicts.
		const sharedFacts: TransactionalAuthorizationFact[] = [factAt(owner, near)];
		const lab = setup({
			withAdapter: advanceOnClosingFacts,
			identityOverride: (subject, count) => {
				if (subject.id === "invitee" && count === 1) sharedFacts.splice(0);
				return subject.id === "owner" ? { authorizationFacts: sharedFacts } : undefined;
			},
		});
		await expect(lab.asOwner.previewCommand?.(grantInvitee)).resolves.toEqual(conflict);
		expect(sharedFacts).toHaveLength(0);
	});

	test("a gate-captured actor assignment end crossing during the closing reads conflicts", async () => {
		// The capture copies assignment expiries as well as fact ends: the
		// permanent (null) entry contributes nothing, the +1h entry does.
		const ownerAssignment = {
			subject: owner,
			role: "project_editor",
			scope: { resource: project, appliesTo: "self" as const },
		};
		const lab = setup({
			withAdapter: advanceOnClosingFacts,
			identityOverride: (subject) =>
				subject.id === "owner"
					? { assignments: [ownerAssignment, ownerAssignment], assignmentExpiries: [null, near] }
					: undefined,
		});
		await expect(lab.asOwner.previewCommand?.(grantInvitee)).resolves.toEqual(conflict);
	});

	test("a shortened closing actor end crossed inside closing preparation conflicts", async () => {
		// The closing actor resolution shortens the end to +1h, still live when
		// the closing authorization observes it; the clock then crosses it
		// during the closing gate's own preparation (fourth invitee resolution:
		// opening preparation, opening target, closing target, closing
		// preparation). The closing gate captured it live at its basis.
		const lab = setup({
			identityOverride: (subject, count) => {
				if (subject.id === "invitee" && count === 4)
					labClock.value = new Date(start.getTime() + 2 * HOUR);
				return subject.id === "owner"
					? { authorizationFacts: [factAt(owner, count > 1 ? near : far)] }
					: undefined;
			},
		});
		const labClock = lab.clock;
		await expect(lab.asOwner.previewCommand?.(grantInvitee)).resolves.toEqual(conflict);
	});

	test("closing actor fact array mutation during closing preparation cannot erase the captured end", async () => {
		const closingFacts: TransactionalAuthorizationFact[] = [factAt(owner, near)];
		const lab = setup({
			withAdapter: advanceOnClosingFacts,
			identityOverride: (subject, count) => {
				if (subject.id === "invitee" && count === 4) closingFacts.splice(0);
				return subject.id === "owner"
					? { authorizationFacts: count > 1 ? closingFacts : [factAt(owner, far)] }
					: undefined;
			},
		});
		await expect(lab.asOwner.previewCommand?.(grantInvitee)).resolves.toEqual(conflict);
		expect(closingFacts).toHaveLength(0);
	});

	interface MutableSnapshot {
		resourceVersion: string;
		ownership: { subject: { type: string; id: string } };
		memberships: { role: string; subject: { type: string; id: string } }[];
	}
	// A legacy adapter returning ONE shared snapshot object for every read, so
	// an in-place drift during the opening preparation persists into every
	// later read while the sharing revision never moves.
	const legacyShared =
		(holder: { state?: MutableSnapshot }) =>
		(memory: MemorySharingAdapter): SharingAdapter => {
			const { readCommandPreviewFacts: _omitted, ...forwarded } = memory;
			let shared: Awaited<ReturnType<MemorySharingAdapter["readAccess"]>>;
			return {
				...forwarded,
				async readAccess(input) {
					if (!shared) {
						const state = await memory.readAccess(input);
						if (!state) return state;
						shared = {
							...state,
							ownership: { ...state.ownership, subject: { ...state.ownership.subject } },
							memberships: state.memberships.map((entry) => ({
								...entry,
								subject: { ...entry.subject },
								createdBy: { ...entry.createdBy },
								createdAt: new Date(entry.createdAt),
								...(entry.expiresAt ? { expiresAt: new Date(entry.expiresAt) } : {}),
							})),
						};
						holder.state = shared as unknown as MutableSnapshot;
					}
					return shared;
				},
			} as SharingAdapter;
		};

	test("resource version drift on the shared gate snapshot during opening preparation conflicts", async () => {
		const holder: { state?: MutableSnapshot } = {};
		const lab = setup({
			withAdapter: legacyShared(holder),
			identityOverride: (subject, count) => {
				if (subject.id === "viewer" && count === 1 && holder.state)
					holder.state.resourceVersion = "drifted";
				return undefined;
			},
		});
		await expect(
			lab.asOwner.previewCommand?.({
				kind: "changeRole",
				resource: project,
				subject: viewer,
				role: "editor",
			}),
		).resolves.toEqual(conflict);
	});

	test("projected row drift on the shared gate snapshot during opening preparation conflicts", async () => {
		const holder: { state?: MutableSnapshot } = {};
		const lab = setup({
			withAdapter: legacyShared(holder),
			identityOverride: (subject, count) => {
				if (subject.id === "viewer" && count === 1 && holder.state) {
					const row = holder.state.memberships.find((entry) => entry.subject.id === "viewer");
					if (row) row.role = "editor";
				}
				return undefined;
			},
		});
		await expect(
			lab.asOwner.previewCommand?.({
				kind: "changeRole",
				resource: project,
				subject: viewer,
				role: "editor",
			}),
		).resolves.toEqual(conflict);
	});

	test("ownership drift on the shared gate snapshot during opening preparation conflicts", async () => {
		const holder: { state?: MutableSnapshot } = {};
		const lab = setup({
			withAdapter: legacyShared(holder),
			identityOverride: (subject, count) => {
				if (subject.id === "invitee" && count === 1 && holder.state)
					holder.state.ownership.subject = { type: "user", id: "viewer" };
				return undefined;
			},
		});
		await expect(
			lab.sharing.forTenant({ tenantId, actor: editor }).previewCommand?.(grantInvitee),
		).resolves.toEqual(conflict);
	});

	test("a closing-only expired binding equals an opening both-rejected observation", async () => {
		// Opening: 257 raw duplicates, Core rejects before and after. Closing:
		// one assignment whose end has expired by the closing observation time
		// (the clock advances as the closing target snapshot is read), so Core
		// rejects it then too. Judged all at the closing time, the two
		// both-rejected observations are equal: all-denied, role still shown.
		const scope = { resource: project, appliesTo: "self" as const };
		const viewerAssignment = { subject: invitee, role: "project_viewer", scope };
		const dup = Array.from({ length: 257 }, () => viewerAssignment);
		const lab = setup({
			withAdapter: (memory, clock): SharingAdapter => {
				let targetReads = 0;
				return {
					...memory,
					async readAccess(input) {
						const state = await memory.readAccess(input);
						if (input.requiredEligibleSubjects[0]?.id === "invitee") {
							targetReads += 1;
							if (targetReads > 1) clock.value = new Date(start.getTime() + 2 * HOUR);
						}
						return state;
					},
				};
			},
			identityOverride: (subject, count) =>
				subject.id === "invitee"
					? count > 2
						? { assignments: [viewerAssignment], assignmentExpiries: [near] }
						: { assignments: dup }
					: undefined,
		});
		await expect(lab.asOwner.previewCommand?.(grantInvitee)).resolves.toMatchObject({
			ok: true,
			before: { role: null, allowed: denied },
			after: { role: "viewer", allowed: denied },
		});
	});
});

describe("previewCommand usable but unencodable target evidence", () => {
	const conflict = { ok: false, code: "CONFLICT" } as const;
	const denied = { read: false, comment: false, update: false, export: false } as const;
	const viewerAllowed = { read: true, comment: true, update: false, export: false } as const;
	const grantInvitee = {
		kind: "grantRole",
		resource: project,
		subject: invitee,
		role: "viewer",
	} as const;
	const scope = { resource: project, appliesTo: "self" as const };
	const viewerAssignment = { subject: invitee, role: "project_viewer", scope };
	const team = { type: "team", id: "team1" } as const;
	const baseFact = (
		subject: { readonly type: string; readonly id: string } = invitee,
	): TransactionalAuthorizationFact => ({
		type: "test.fact",
		tenantId,
		subject,
		values: { k: "a" },
	});
	const withExtra = (
		fact: TransactionalAuthorizationFact,
		extra: Record<string, unknown>,
	): TransactionalAuthorizationFact =>
		Object.assign({}, fact, extra) as TransactionalAuthorizationFact;
	// A fact Core's binding never reads beyond `expiresAt`, carrying a value
	// the canonical encoder cannot represent: usable, but incomparable.
	const unencodableFact = (
		subject: { readonly type: string; readonly id: string } = invitee,
	): TransactionalAuthorizationFact => withExtra(baseFact(subject), { note: undefined });
	const withFacts = (
		opening: readonly TransactionalAuthorizationFact[],
		closing: readonly TransactionalAuthorizationFact[],
		options: { readonly dropJudgment?: boolean } = {},
	) =>
		setup({
			...(options.dropJudgment
				? {
						withAdapter: (memory: MemorySharingAdapter): SharingAdapter => ({
							...memory,
							async readCommandPreviewFacts(input) {
								const facts = await memory.readCommandPreviewFacts?.(input);
								if (!facts) return facts;
								const { proposedExpiryLive: _dropped, ...rest } = facts;
								return rest;
							},
						}),
					}
				: {}),
			identityOverride: (subject, count) =>
				subject.id === "invitee"
					? { authorizationFacts: count > 2 ? closing : opening }
					: undefined,
		});

	test("an own group:undefined fact equals an omitted group in both directions", async () => {
		const omitted = baseFact();
		const undefinedGroup = withExtra(baseFact(), { group: undefined });
		expect(Object.hasOwn(undefinedGroup, "group")).toBe(true);
		await expect(
			withFacts([omitted], [undefinedGroup]).asOwner.previewCommand?.(grantInvitee),
		).resolves.toMatchObject({
			ok: true,
			before: { role: null, allowed: denied },
			after: { role: "viewer", allowed: viewerAllowed },
		});
		await expect(
			withFacts([undefinedGroup], [omitted]).asOwner.previewCommand?.(grantInvitee),
		).resolves.toMatchObject({
			ok: true,
			before: { role: null, allowed: denied },
			after: { role: "viewer", allowed: viewerAllowed },
		});
	});

	test("a defined or null group is preserved evidence, never an omitted group", async () => {
		const omitted = baseFact();
		const defined = withExtra(baseFact(), { group: team });
		const nullGroup = withExtra(baseFact(), { group: null });
		// Equal permissions throughout: only the canonical evidence differs.
		await expect(
			withFacts([omitted], [defined]).asOwner.previewCommand?.(grantInvitee),
		).resolves.toEqual(conflict);
		await expect(
			withFacts([defined], [omitted]).asOwner.previewCommand?.(grantInvitee),
		).resolves.toEqual(conflict);
		await expect(
			withFacts([omitted], [nullGroup]).asOwner.previewCommand?.(grantInvitee),
		).resolves.toEqual(conflict);
		await expect(
			withFacts([nullGroup], [withExtra(baseFact(), { group: null })]).asOwner.previewCommand?.(
				grantInvitee,
			),
		).resolves.toMatchObject({ ok: true, after: { role: "viewer", allowed: viewerAllowed } });
	});

	test("unencodable evidence conflicts at opening only, closing only, and steadily on both", async () => {
		const openingOnly = withFacts([unencodableFact()], [baseFact()]);
		await expect(openingOnly.asOwner.previewCommand?.(grantInvitee)).resolves.toEqual(conflict);
		// Refused at the opening observation, before any closing read: the
		// invitee was resolved only for preparation and the opening target.
		expect(openingOnly.resolutions.filter((id) => id === "invitee")).toHaveLength(2);
		await expect(
			withFacts([baseFact()], [unencodableFact()]).asOwner.previewCommand?.(grantInvitee),
		).resolves.toEqual(conflict);
		// Two incomparable observations are never equal, even identical ones.
		await expect(
			withFacts([unencodableFact()], [unencodableFact()]).asOwner.previewCommand?.(grantInvitee),
		).resolves.toEqual(conflict);
	});

	test("unencodable evidence conflicts when only one side of the binding is usable", async () => {
		// Before-only usable: 256 identity assignments bind before; the grant
		// adds the 257th, so Core rejects the after side.
		const dup256 = Array.from({ length: 256 }, () => viewerAssignment);
		const beforeOnly = setup({
			identityOverride: (subject) =>
				subject.id === "invitee"
					? { assignments: dup256, authorizationFacts: [unencodableFact()] }
					: undefined,
		});
		await expect(beforeOnly.asOwner.previewCommand?.(grantInvitee)).resolves.toEqual(conflict);
		// After-only usable: viewer is a member, so 256 identity assignments
		// plus the membership cross the bound before; the revoke removes it.
		const viewerDup = Array.from({ length: 256 }, () => ({
			subject: viewer,
			role: "project_viewer",
			scope,
		}));
		const afterOnly = setup({
			identityOverride: (subject) =>
				subject.id === "viewer"
					? { assignments: viewerDup, authorizationFacts: [unencodableFact(viewer)] }
					: undefined,
		});
		await expect(
			afterOnly.asOwner.previewCommand?.({
				kind: "revokeMember",
				resource: project,
				subject: viewer,
			}),
		).resolves.toEqual(conflict);
	});

	test("a both-rejected binding stays the unusable token even with unencodable evidence", async () => {
		const dup257 = Array.from({ length: 257 }, () => viewerAssignment);
		const lab = setup({
			identityOverride: (subject) =>
				subject.id === "invitee"
					? { assignments: dup257, authorizationFacts: [unencodableFact()] }
					: undefined,
		});
		await expect(lab.asOwner.previewCommand?.(grantInvitee)).resolves.toMatchObject({
			ok: true,
			before: { role: null, allowed: denied },
			after: { role: "viewer", allowed: denied },
		});
	});

	test("opening incomparable evidence precedes a deferred unavailable, after earlier refusals", async () => {
		const deferred = withFacts([unencodableFact()], [unencodableFact()], { dropJudgment: true });
		await expect(
			deferred.asOwner.previewCommand?.({
				...grantInvitee,
				expiresAt: new Date(start.getTime() + 3 * HOUR),
			}),
		).resolves.toEqual(conflict);
		// An independent earlier refusal (the grant transition on a live
		// member) still wins over the incomparable-evidence conflict.
		const liveMember = setup({
			identityOverride: (subject) =>
				subject.id === "editor" ? { authorizationFacts: [unencodableFact(editor)] } : undefined,
		});
		await expect(
			liveMember.asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: editor,
				role: "viewer",
			}),
		).resolves.toEqual({ ok: false, code: "MEMBER_ALREADY_EXISTS" });
	});

	test("normalizing group:undefined reads a provider getter at most once per fact", async () => {
		const reads: { count: number }[] = [];
		const lab = setup({
			identityOverride: (subject) => {
				if (subject.id !== "invitee") return undefined;
				const record = { count: 0 };
				reads.push(record);
				const fact = { type: "test.fact", tenantId, subject: invitee, values: { k: "a" } };
				Object.defineProperty(fact, "group", {
					enumerable: true,
					get: () => {
						record.count += 1;
						return undefined;
					},
				});
				return { authorizationFacts: [fact as TransactionalAuthorizationFact] };
			},
		});
		await expect(lab.asOwner.previewCommand?.(grantInvitee)).resolves.toMatchObject({
			ok: true,
			after: { role: "viewer", allowed: viewerAllowed },
		});
		expect(reads.length).toBeGreaterThanOrEqual(2);
		expect(reads.every((record) => record.count <= 1)).toBe(true);
		expect(reads.reduce((sum, record) => sum + record.count, 0)).toBeGreaterThanOrEqual(2);
	});

	// A fact whose observable group arrives by inheritance or as a
	// non-enumerable own value: shapes a plain spread would silently drop.
	const inheritedGroupFact = (group: unknown): TransactionalAuthorizationFact =>
		Object.assign(Object.create({ group }), baseFact()) as TransactionalAuthorizationFact;
	const hiddenGroupFact = (group: unknown): TransactionalAuthorizationFact => {
		const fact = { ...baseFact() };
		Object.defineProperty(fact, "group", { value: group, enumerable: false });
		return fact as TransactionalAuthorizationFact;
	};

	test("an observable group compares by value in every shape, and any change conflicts", async () => {
		const ownTeam = withExtra(baseFact(), { group: { type: "team", id: "team1" } });
		const okViewer = { ok: true, after: { role: "viewer", allowed: viewerAllowed } };
		// Equal references under a different spelling are the same evidence.
		await expect(
			withFacts([inheritedGroupFact(team)], [ownTeam]).asOwner.previewCommand?.(grantInvitee),
		).resolves.toMatchObject(okViewer);
		await expect(
			withFacts([hiddenGroupFact(team)], [ownTeam]).asOwner.previewCommand?.(grantInvitee),
		).resolves.toMatchObject(okViewer);
		await expect(
			withFacts(
				[ownTeam],
				[hiddenGroupFact({ type: "team", id: "team1" })],
			).asOwner.previewCommand?.(grantInvitee),
		).resolves.toMatchObject(okViewer);
		// A group visible only through inheritance or a hidden own value is
		// still evidence: changing or dropping it conflicts.
		await expect(
			withFacts(
				[inheritedGroupFact(team)],
				[inheritedGroupFact({ type: "team", id: "team2" })],
			).asOwner.previewCommand?.(grantInvitee),
		).resolves.toEqual(conflict);
		await expect(
			withFacts([hiddenGroupFact(team)], [baseFact()]).asOwner.previewCommand?.(grantInvitee),
		).resolves.toEqual(conflict);
		await expect(
			withFacts([baseFact()], [inheritedGroupFact(null)]).asOwner.previewCommand?.(grantInvitee),
		).resolves.toEqual(conflict);
	});

	test("fact subject and group encode by type/id alone: ref extras ignored, hidden/inherited equal, changes conflict", async () => {
		const okViewer = { ok: true, after: { role: "viewer", allowed: viewerAllowed } };
		const factWith = (patch: Record<string, unknown>): TransactionalAuthorizationFact =>
			withExtra(baseFact(), patch);
		// Extra keys on a REFERENCE (even unencodable ones) are not evidence.
		const subjectExtra = factWith({
			subject: { type: "user", id: "invitee", label: "Ann", note: undefined },
		});
		await expect(
			withFacts([subjectExtra], [baseFact()]).asOwner.previewCommand?.(grantInvitee),
		).resolves.toMatchObject(okViewer);
		const groupExtra = factWith({
			group: { type: "team", id: "team1", label: "Crew", rank: 3 },
		});
		await expect(
			withFacts([groupExtra], [factWith({ group: team })]).asOwner.previewCommand?.(grantInvitee),
		).resolves.toMatchObject(okViewer);
		// Non-enumerable and inherited type/id components are the same evidence.
		const hiddenSubject: Record<string, unknown> = {};
		Object.defineProperties(hiddenSubject, {
			type: { value: "user" },
			id: { value: "invitee" },
		});
		await expect(
			withFacts([factWith({ subject: hiddenSubject })], [baseFact()]).asOwner.previewCommand?.(
				grantInvitee,
			),
		).resolves.toMatchObject(okViewer);
		const inheritedGroupRef = Object.create({ type: "team", id: "team1" }) as object;
		await expect(
			withFacts(
				[factWith({ group: inheritedGroupRef })],
				[factWith({ group: team })],
			).asOwner.previewCommand?.(grantInvitee),
		).resolves.toMatchObject(okViewer);
		// A changed subject or group component is still detected evidence.
		await expect(
			withFacts([factWith({ subject: viewer })], [baseFact()]).asOwner.previewCommand?.(
				grantInvitee,
			),
		).resolves.toEqual(conflict);
		await expect(
			withFacts(
				[factWith({ group: { type: "team", id: "team2", label: "Crew" } })],
				[groupExtra],
			).asOwner.previewCommand?.(grantInvitee),
		).resolves.toEqual(conflict);
		// Fact-level extensions stay evidence even though reference extras do not.
		await expect(
			withFacts(
				[factWith({ extension: "a" })],
				[factWith({ extension: "b" })],
			).asOwner.previewCommand?.(grantInvitee),
		).resolves.toEqual(conflict);
	});

	test("malformed or unreadable fact references on usable evidence answer CONFLICT", async () => {
		const factWith = (patch: Record<string, unknown>): TransactionalAuthorizationFact =>
			withExtra(baseFact(), patch);
		const { subject: _dropped, ...subjectless } = baseFact();
		const malformed: readonly TransactionalAuthorizationFact[] = [
			subjectless as TransactionalAuthorizationFact,
			factWith({ subject: null }),
			factWith({ subject: "invitee" }),
			factWith({ subject: { type: "user" } }),
			factWith({ subject: { type: 1, id: "invitee" } }),
			factWith({ subject: { type: "user", id: 42 } }),
			factWith({ group: "team1" }),
			factWith({ group: true }),
			factWith({ group: { type: "team" } }),
			factWith({ group: { type: "team", id: 42 } }),
		];
		for (const fact of malformed) {
			await expect(
				withFacts([fact], [baseFact()]).asOwner.previewCommand?.(grantInvitee),
			).resolves.toEqual(conflict);
		}
		// Closing-only malformation conflicts too.
		await expect(
			withFacts([baseFact()], [factWith({ subject: null })]).asOwner.previewCommand?.(grantInvitee),
		).resolves.toEqual(conflict);
		// A throwing component getter is unreadable, hence the same typed refusal.
		const throwingSubject: Record<string, unknown> = { id: "invitee" };
		Object.defineProperty(throwingSubject, "type", {
			enumerable: true,
			get: () => {
				throw new Error("subject type unreadable");
			},
		});
		await expect(
			withFacts([factWith({ subject: throwingSubject })], [baseFact()]).asOwner.previewCommand?.(
				grantInvitee,
			),
		).resolves.toEqual(conflict);
		// Both-rejected short-circuit: malformed references are never encoded.
		const dup257 = Array.from({ length: 257 }, () => viewerAssignment);
		const rejected = setup({
			identityOverride: (subject) =>
				subject.id === "invitee"
					? { assignments: dup257, authorizationFacts: [factWith({ subject: null })] }
					: undefined,
		});
		await expect(rejected.asOwner.previewCommand?.(grantInvitee)).resolves.toMatchObject({
			ok: true,
			before: { role: null, allowed: denied },
			after: { role: "viewer", allowed: denied },
		});
		// An independent earlier refusal keeps its own code.
		const liveMember = setup({
			identityOverride: (subject) =>
				subject.id === "editor"
					? {
							authorizationFacts: [withExtra(baseFact(editor), { subject: null })],
						}
					: undefined,
		});
		await expect(
			liveMember.asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: editor,
				role: "viewer",
			}),
		).resolves.toEqual({ ok: false, code: "MEMBER_ALREADY_EXISTS" });
	});

	test("the same malformed fact subject on both usable preview observations answers CONFLICT", async () => {
		// Identical malformed required references are incomparable on both
		// sides: two such observations never compare equal (the opening
		// side may short-circuit before any closing read).
		const malformed = withExtra(baseFact(), { subject: null });
		const lab = withFacts([malformed], [withExtra(baseFact(), { subject: null })]);
		await expect(lab.asOwner.previewCommand?.(grantInvitee)).resolves.toEqual(conflict);
	});

	test("fact reference components run once per compared fact and extra reference getters never run", async () => {
		interface RefReads {
			type: number;
			id: number;
			extra: number;
		}
		const subjectReads: RefReads[] = [];
		const groupReads: RefReads[] = [];
		const countingRef = (type: string, id: string, sink: RefReads[]) => {
			const record: RefReads = { type: 0, id: 0, extra: 0 };
			sink.push(record);
			const ref: Record<string, unknown> = {};
			Object.defineProperties(ref, {
				type: {
					enumerable: true,
					get: () => {
						record.type += 1;
						return type;
					},
				},
				id: {
					enumerable: true,
					get: () => {
						record.id += 1;
						return id;
					},
				},
				label: {
					enumerable: true,
					get: () => {
						record.extra += 1;
						throw new Error("unused reference extra must not be read");
					},
				},
			});
			return ref;
		};
		const lab = setup({
			identityOverride: (subject) => {
				if (subject.id !== "invitee") return undefined;
				const fact = {
					type: "test.fact",
					tenantId,
					subject: countingRef("user", "invitee", subjectReads),
					values: { k: "a" },
					group: countingRef("team", "team1", groupReads),
				};
				return { authorizationFacts: [fact as unknown as TransactionalAuthorizationFact] };
			},
		});
		await expect(lab.asOwner.previewCommand?.(grantInvitee)).resolves.toMatchObject({
			ok: true,
			after: { role: "viewer", allowed: viewerAllowed },
		});
		for (const records of [subjectReads, groupReads]) {
			expect(records.every((record) => record.type <= 1 && record.id <= 1)).toBe(true);
			expect(records.every((record) => record.extra === 0)).toBe(true);
			expect(records.reduce((sum, record) => sum + record.type, 0)).toBe(2);
			expect(records.reduce((sum, record) => sum + record.id, 0)).toBe(2);
		}
	});

	test("a group getter returning a reference runs exactly once per compared fact", async () => {
		const reads: { count: number }[] = [];
		const lab = setup({
			identityOverride: (subject) => {
				if (subject.id !== "invitee") return undefined;
				const record = { count: 0 };
				reads.push(record);
				const fact = { type: "test.fact", tenantId, subject: invitee, values: { k: "a" } };
				Object.defineProperty(fact, "group", {
					enumerable: true,
					get: () => {
						record.count += 1;
						return team;
					},
				});
				return { authorizationFacts: [fact as TransactionalAuthorizationFact] };
			},
		});
		await expect(lab.asOwner.previewCommand?.(grantInvitee)).resolves.toMatchObject({
			ok: true,
			after: { role: "viewer", allowed: viewerAllowed },
		});
		expect(reads.every((record) => record.count <= 1)).toBe(true);
		expect(reads.reduce((sum, record) => sum + record.count, 0)).toBe(2);
	});

	test("a throwing group getter on a usable binding answers CONFLICT at the opening", async () => {
		let thrown = 0;
		const lab = setup({
			identityOverride: (subject) => {
				if (subject.id !== "invitee") return undefined;
				const fact = { type: "test.fact", tenantId, subject: invitee, values: { k: "a" } };
				Object.defineProperty(fact, "group", {
					enumerable: true,
					get: () => {
						thrown += 1;
						throw new Error("group unreadable");
					},
				});
				return { authorizationFacts: [fact as TransactionalAuthorizationFact] };
			},
		});
		// Typed refusal, never a propagated throw — and refused at the opening
		// observation, before any closing read ran the getter again.
		await expect(lab.asOwner.previewCommand?.(grantInvitee)).resolves.toEqual(conflict);
		expect(lab.resolutions.filter((id) => id === "invitee")).toHaveLength(2);
		expect(thrown).toBe(1);
	});

	test("a throwing group getter is never read for a both-rejected binding or an earlier refusal", async () => {
		let thrown = 0;
		const throwingFact = (subject: { readonly type: string; readonly id: string }) => {
			const fact = { type: "test.fact", tenantId, subject, values: { k: "a" } };
			Object.defineProperty(fact, "group", {
				enumerable: true,
				get: () => {
					thrown += 1;
					throw new Error("group unreadable");
				},
			});
			return fact as TransactionalAuthorizationFact;
		};
		// Both sides Core-rejected (257 raw assignments): the evidence encoder
		// short-circuits, so the getter never runs and the answer is the
		// ordinary all-denied preview.
		const dup257 = Array.from({ length: 257 }, () => viewerAssignment);
		const rejected = setup({
			identityOverride: (subject) =>
				subject.id === "invitee"
					? { assignments: dup257, authorizationFacts: [throwingFact(invitee)] }
					: undefined,
		});
		await expect(rejected.asOwner.previewCommand?.(grantInvitee)).resolves.toMatchObject({
			ok: true,
			before: { role: null, allowed: denied },
			after: { role: "viewer", allowed: denied },
		});
		// An independent earlier refusal keeps its own code.
		const liveMember = setup({
			identityOverride: (subject) =>
				subject.id === "editor" ? { authorizationFacts: [throwingFact(editor)] } : undefined,
		});
		await expect(
			liveMember.asOwner.previewCommand?.({
				kind: "grantRole",
				resource: project,
				subject: editor,
				role: "viewer",
			}),
		).resolves.toEqual({ ok: false, code: "MEMBER_ALREADY_EXISTS" });
		expect(thrown).toBe(0);
	});
});

describe("pinned authorization clocks and execute coherence across preparation", () => {
	const viewerAllowed = { read: true, comment: true, update: false, export: false } as const;
	const grantInvitee = {
		kind: "grantRole",
		resource: project,
		subject: invitee,
		role: "viewer",
	} as const;
	const factAt = (
		subject: { readonly type: string; readonly id: string },
		expiresAt: number,
	): TransactionalAuthorizationFact => ({
		type: "test.fact",
		tenantId,
		subject,
		values: { k: "a" },
		expiresAt,
	});
	/** One write the adapter was asked to apply: its actor, audit instant and expected revision. */
	interface AppliedRequest {
		readonly actor: { readonly type: string; readonly id: string };
		readonly occurredAt: number;
		readonly expectedSharingRevision: string;
	}
	const recordingAdapter =
		(applied: AppliedRequest[]) =>
		(memory: MemorySharingAdapter): SharingAdapter => ({
			...memory,
			async applyMutation(request) {
				applied.push({
					actor: request.actor,
					occurredAt: request.audit.occurredAt.getTime(),
					expectedSharingRevision: request.expectedSharingRevision,
				});
				return memory.applyMutation(request);
			},
		});

	test("preview decisions stay at the authorization instant under a mutable shared clock Date", async () => {
		// The clock hands out ONE provider-owned Date. Preparation mutates it
		// two hours forward in place (then back before the closing bracket, so
		// no expiry genuinely crosses): the gate pinned its instant to epoch
		// milliseconds when authorization observed it, so the target's +1h
		// fact is still live for every opening decision.
		const lab = setup({
			mutableSharedClock: true,
			adapterOffsetMs: 0,
			identityOverride: (subject, count) => {
				if (subject.id === "invitee" && count === 1)
					labClock.value.setTime(start.getTime() + 2 * HOUR);
				if (subject.id === "invitee" && count === 3) labClock.value.setTime(start.getTime());
				return subject.id === "invitee"
					? { authorizationFacts: [factAt(invitee, start.getTime() + HOUR)] }
					: undefined;
			},
		});
		const labClock = lab.clock;
		await expect(lab.asOwner.previewCommand?.(grantInvitee)).resolves.toMatchObject({
			ok: true,
			before: { role: null },
			after: { role: "viewer", allowed: viewerAllowed },
		});
	});

	test("execute writes at the authorization instant with the authorized actor, despite in-place mutation during preparation", async () => {
		const applied: AppliedRequest[] = [];
		const mutableActor = { type: "user", id: "owner" };
		const lab = setup({
			mutableSharedClock: true,
			adapterOffsetMs: 0,
			withAdapter: recordingAdapter(applied),
			identityOverride: (subject, count) => {
				if (subject.id === "invitee" && count === 1) {
					// During target resolution: move the clock's shared Date and
					// rewrite the actor reference the identity adapter returned.
					labClock.value.setTime(start.getTime() + 2 * HOUR);
					mutableActor.id = "viewer";
				}
				return subject.id === "owner" ? { subject: mutableActor } : undefined;
			},
		});
		const labClock = lab.clock;
		await expect(
			lab.asOwner.execute({
				...grantInvitee,
				expiresAt: new Date(start.getTime() + HOUR),
				idempotencyKey: "pinned-clock-grant",
			}),
		).resolves.toMatchObject({ ok: true, code: "APPLIED" });
		expect(applied).toHaveLength(1);
		expect(applied[0]?.occurredAt).toBe(start.getTime());
		expect(applied[0]?.actor).toEqual(owner);
	});

	interface MutableSnapshot {
		resourceVersion: string;
		sharingRevision: string;
		ownership: { subject: { type: string; id: string } };
	}
	// An adapter returning ONE shared snapshot object for every read, while
	// writes still land on the real memory store underneath it.
	const sharedSnapshotAdapter =
		(holder: { state?: MutableSnapshot; revision?: string }, applied?: AppliedRequest[]) =>
		(memory: MemorySharingAdapter): SharingAdapter => {
			let shared: Awaited<ReturnType<MemorySharingAdapter["readAccess"]>>;
			return {
				...memory,
				async readAccess(input) {
					if (!shared) {
						const state = await memory.readAccess(input);
						if (!state) return state;
						shared = {
							...state,
							ownership: { ...state.ownership, subject: { ...state.ownership.subject } },
							memberships: state.memberships.map((entry) => ({
								...entry,
								subject: { ...entry.subject },
								createdBy: { ...entry.createdBy },
								createdAt: new Date(entry.createdAt),
								...(entry.expiresAt ? { expiresAt: new Date(entry.expiresAt) } : {}),
							})),
						};
						holder.state = shared as unknown as MutableSnapshot;
						holder.revision = state.sharingRevision;
					}
					return shared;
				},
				...(applied
					? {
							async applyMutation(request: Parameters<MemorySharingAdapter["applyMutation"]>[0]) {
								applied.push({
									actor: request.actor,
									occurredAt: request.audit.occurredAt.getTime(),
									expectedSharingRevision: request.expectedSharingRevision,
								});
								return memory.applyMutation(request);
							},
						}
					: {}),
			} as SharingAdapter;
		};

	test("execute commits under the revision authorization observed, despite snapshot drift during preparation", async () => {
		const holder: { state?: MutableSnapshot; revision?: string } = {};
		const applied: AppliedRequest[] = [];
		const lab = setup({
			withAdapter: sharedSnapshotAdapter(holder, applied),
			identityOverride: (subject, count) => {
				if (subject.id === "invitee" && count === 1 && holder.state) {
					holder.state.sharingRevision = "drifted";
					holder.state.resourceVersion = "drifted";
					holder.state.ownership.subject = { type: "user", id: "viewer" };
				}
				return undefined;
			},
		});
		await expect(
			lab.asOwner.execute({ ...grantInvitee, idempotencyKey: "drifted-snapshot-grant" }),
		).resolves.toMatchObject({ ok: true, code: "APPLIED" });
		expect(applied).toHaveLength(1);
		expect(applied[0]?.expectedSharingRevision).toBe(holder.revision);
		expect(applied[0]?.actor).toEqual(owner);
	});

	test("a deny-bearing group grant is refused from the captured owner, with no write, in preview and execute", async () => {
		const team = { type: "team", id: "team1" } as const;
		const grantBlockedToTeam = {
			kind: "grantRole",
			resource: project,
			subject: team,
			role: "blocked",
		} as const;
		const makeLab = (applied?: AppliedRequest[]) => {
			const holder: { state?: MutableSnapshot; revision?: string } = {};
			const lab = setup({
				withAdapter: sharedSnapshotAdapter(holder, applied),
				identityOverride: (subject, count) => {
					// During preparation the shared snapshot suddenly names the
					// (non-owner) editor as owner: judged from it, the deny rule
					// would be waived. Authorization captured the real owner.
					if (subject.id === "team1" && count === 1 && holder.state)
						holder.state.ownership.subject = { type: "user", id: "editor" };
					return undefined;
				},
			});
			lab.eligible.add("team1");
			return lab.sharing.forTenant({ tenantId, actor: editor });
		};
		await expect(makeLab().previewCommand?.(grantBlockedToTeam)).resolves.toEqual({
			ok: false,
			code: "FORBIDDEN",
		});
		const applied: AppliedRequest[] = [];
		await expect(
			makeLab(applied).execute({ ...grantBlockedToTeam, idempotencyKey: "blocked-team-grant" }),
		).resolves.toEqual({ ok: false, code: "FORBIDDEN" });
		expect(applied).toHaveLength(0);
	});

	test("a former owner's transfer retry still replays, in order, after the synchronous authorization", async () => {
		const applied: AppliedRequest[] = [];
		const lab = setup({ withAdapter: recordingAdapter(applied) });
		const transfer = {
			kind: "transferOwnership",
			resource: project,
			to: editor,
			idempotencyKey: "transfer-replay",
		} as const;
		await expect(lab.asOwner.execute(transfer)).resolves.toMatchObject({
			ok: true,
			code: "APPLIED",
		});
		// The former owner may no longer make this transfer fresh; the
		// actor-bound idempotency record still answers its original success,
		// ahead of every fresh denial, and writes nothing again.
		await expect(lab.asOwner.execute(transfer)).resolves.toMatchObject({
			ok: true,
			code: "ALREADY_APPLIED",
		});
		expect(applied).toHaveLength(1);
		// A preview has no key to replay: the same actor is simply denied.
		await expect(lab.asOwner.previewCommand?.(transfer)).resolves.toEqual({
			ok: false,
			code: "NOT_FOUND_OR_DENIED",
		});
	});
});

describe("execute authorization-time fact expiry captures", () => {
	const grantInvitee = {
		kind: "grantRole",
		resource: project,
		subject: invitee,
		role: "viewer",
	} as const;
	/** A provider-owned fact object whose expiry a test rewrites in place. */
	const mutableFact = (
		subject: { readonly type: string; readonly id: string },
		expiresAt?: number,
		group?: { readonly type: string; readonly id: string },
	) =>
		({
			type: "test.fact",
			tenantId,
			subject,
			values: { k: "a" },
			...(expiresAt === undefined ? {} : { expiresAt }),
			...(group === undefined ? {} : { group }),
		}) as TransactionalAuthorizationFact;
	const setEnd = (fact: TransactionalAuthorizationFact, end: number | undefined) => {
		const writable = fact as { expiresAt?: number };
		if (end === undefined) delete writable.expiresAt;
		else writable.expiresAt = end;
	};
	const recording =
		(applied: ApplyMutationRequest[], sealAt?: (request: ApplyMutationRequest) => void) =>
		(memory: MemorySharingAdapter): SharingAdapter => ({
			...memory,
			async applyMutation(request) {
				applied.push(request);
				sealAt?.(request);
				return memory.applyMutation(request);
			},
		});

	test("removing a fact expiry during preparation cannot relax the captured end, and the original fact object reaches the adapter", async () => {
		const end = start.getTime() + HOUR;
		const fact = mutableFact(owner, end);
		const applied: ApplyMutationRequest[] = [];
		const lab = setup({
			acceptFacts: true,
			withAdapter: recording(applied),
			identityOverride: (subject, count) => {
				// Target resolution is the preparation await: erase the end there.
				if (subject.id === "invitee" && count === 1) setEnd(fact, undefined);
				return subject.id === "owner" ? { authorizationFacts: [fact] } : undefined;
			},
		});
		await expect(
			lab.asOwner.execute({ ...grantInvitee, idempotencyKey: "captured-end-removal" }),
		).resolves.toMatchObject({ ok: true, code: "APPLIED" });
		expect(applied).toHaveLength(1);
		expect(new Set(applied[0]?.reliedAuthorityExpiries)).toEqual(new Set([end]));
		// Identity, not a copy: the adapter revalidates the original object.
		expect(applied[0]?.requiredAuthorizationFacts?.[0]).toBe(fact);
	});

	test("the captured end is exclusive at the adapter seal even after an in-place extension", async () => {
		const end = start.getTime() + HOUR;
		const fact = mutableFact(owner, end);
		const applied: ApplyMutationRequest[] = [];
		const lab = setup({
			acceptFacts: true,
			adapterOffsetMs: 0,
			withAdapter: recording(applied, () => {
				// Seal at exactly the original exclusive deadline, and report
				// the original end again so each retry meets the same seal.
				labAdapterClock.value = new Date(end);
				setEnd(fact, end);
			}),
			identityOverride: (subject, count) => {
				if (subject.id === "invitee" && count === 1) setEnd(fact, end + 2 * HOUR);
				return subject.id === "owner" ? { authorizationFacts: [fact] } : undefined;
			},
		});
		const labAdapterClock = lab.adapterClock;
		await expect(
			lab.asOwner.execute({ ...grantInvitee, idempotencyKey: "captured-end-exclusive" }),
		).resolves.toEqual({ ok: false, code: "CONFLICT" });
		expect(applied.length).toBeGreaterThanOrEqual(1);
		expect(applied[0]?.reliedAuthorityExpiries).toContain(end);
		expect(applied[0]?.requiredAuthorizationFacts?.[0]).toBe(fact);
	});

	test("a subsequently shortened fact end still binds at commit alongside the captured end", async () => {
		const captured = start.getTime() + 3 * HOUR;
		const shortened = start.getTime() + HOUR;
		const fact = mutableFact(owner, captured);
		const applied: ApplyMutationRequest[] = [];
		const lab = setup({
			acceptFacts: true,
			adapterOffsetMs: 0,
			withAdapter: recording(applied, () => {
				labAdapterClock.value = new Date(shortened);
			}),
			identityOverride: (subject, count) => {
				if (subject.id === "invitee" && count === 1) setEnd(fact, shortened);
				return subject.id === "owner" ? { authorizationFacts: [fact] } : undefined;
			},
		});
		const labAdapterClock = lab.adapterClock;
		await expect(
			lab.asOwner.execute({ ...grantInvitee, idempotencyKey: "shortened-end-binds" }),
		).resolves.toEqual({ ok: false, code: "CONFLICT" });
		expect(applied.length).toBeGreaterThanOrEqual(1);
		expect(new Set(applied[0]?.reliedAuthorityExpiries)).toEqual(new Set([captured, shortened]));
	});

	test("an unrelated group fact is excluded and a present no-expiry subject fact adds no limit", async () => {
		const otherTeam = { type: "team", id: "other-team" } as const;
		const unrelatedEnd = start.getTime() + HOUR;
		const subjectFact = mutableFact(owner);
		const unrelatedFact = mutableFact(owner, unrelatedEnd, otherTeam);
		const applied: ApplyMutationRequest[] = [];
		const lab = setup({
			acceptFacts: true,
			adapterOffsetMs: 0,
			withAdapter: recording(applied, () => {
				// Past the unrelated end at the seal: only a wrongly fenced
				// unrelated expiry could refuse this write.
				labAdapterClock.value = new Date(start.getTime() + 2 * HOUR);
			}),
			identityOverride: (subject) =>
				subject.id === "owner"
					? { groups: [otherTeam], authorizationFacts: [subjectFact, unrelatedFact] }
					: undefined,
		});
		const labAdapterClock = lab.adapterClock;
		await expect(
			lab.asOwner.execute({ ...grantInvitee, idempotencyKey: "unrelated-group-excluded" }),
		).resolves.toMatchObject({ ok: true, code: "APPLIED" });
		expect(applied).toHaveLength(1);
		expect(applied[0]?.reliedAuthorityExpiries ?? []).not.toContain(unrelatedEnd);
		expect(applied[0]?.requiredAuthorizationFacts).toContain(subjectFact);
		expect(applied[0]?.requiredAuthorizationFacts).not.toContain(unrelatedFact);
	});

	test("the sealed fact list defines the required fact: a shifting element getter contributes its one sealed object", async () => {
		// Every read of element 0 answers a NEW fact object with its own end.
		// Sealing snapshots the list at the authorization observation, so
		// selection, fence, and adapter all rest on that one object — never
		// on a later element read — unlike a present observation of no
		// expiry on a stable object (above), which adds no limit at all.
		const created: TransactionalAuthorizationFact[] = [];
		const shifting: TransactionalAuthorizationFact[] = [];
		Object.defineProperty(shifting, "0", {
			enumerable: true,
			get: (): TransactionalAuthorizationFact => {
				const fact: TransactionalAuthorizationFact = {
					type: "test.fact",
					tenantId,
					subject: owner,
					values: { k: "a" },
					expiresAt: start.getTime() + (created.length + 1) * HOUR,
				};
				created.push(fact);
				return fact;
			},
		});
		const applied: ApplyMutationRequest[] = [];
		const lab = setup({
			acceptFacts: true,
			withAdapter: recording(applied),
			identityOverride: (subject) =>
				subject.id === "owner" ? { authorizationFacts: shifting } : undefined,
		});
		await expect(
			lab.asOwner.execute({ ...grantInvitee, idempotencyKey: "sealed-list-shifting-element" }),
		).resolves.toMatchObject({ ok: true, code: "APPLIED" });
		expect(applied).toHaveLength(1);
		const sent = applied[0]?.requiredAuthorizationFacts?.[0];
		expect(created).toContain(sent as TransactionalAuthorizationFact);
		// The fenced end is exactly the sent object's own end: the sealed
		// observation and the adapter object are one and the same instance.
		expect(new Set(applied[0]?.reliedAuthorityExpiries)).toEqual(
			new Set([sent?.expiresAt as number]),
		);
	});

	test("invitation acceptance retains both parties' observations when actor and creator share one fact object", async () => {
		const actorEnd = start.getTime() + HOUR;
		const creatorEnd = start.getTime() + 3 * HOUR;
		// One provider-cached fact object handed to both principals. Its
		// observable subject and end are rewritten per resolution (the editor
		// issuing and later rechecked as creator, the invitee accepting), so
		// each party's authorization observes the same object with its own end.
		let subjectId = "editor";
		let end = start.getTime() + 5 * HOUR;
		let flipToActor = false;
		const shared: Record<string, unknown> = {
			type: "test.fact",
			tenantId,
			values: { k: "a" },
		};
		Object.defineProperties(shared, {
			subject: {
				enumerable: true,
				get: () => {
					const ref = { type: "user", id: subjectId };
					// The creator fence selection is the creator phase's one
					// subject read; after it, the object reports the actor again
					// for the commit-time actor selection.
					if (flipToActor) {
						flipToActor = false;
						subjectId = "invitee";
					}
					return ref;
				},
			},
			expiresAt: {
				enumerable: true,
				get: () => end,
			},
		});
		const fact = shared as unknown as TransactionalAuthorizationFact;
		let accepting = false;
		const applied: ApplyMutationRequest[] = [];
		const lab = setup({
			acceptFacts: true,
			withAdapter: recording(applied),
			identityOverride: (subject) => {
				if (!accepting) {
					return subject.id === "editor" ? { authorizationFacts: [fact] } : undefined;
				}
				if (subject.id === "invitee") {
					subjectId = "invitee";
					end = actorEnd;
					return { authorizationFacts: [fact] };
				}
				if (subject.id === "editor") {
					subjectId = "editor";
					end = creatorEnd;
					flipToActor = true;
					return { authorizationFacts: [fact] };
				}
				return undefined;
			},
		});
		const asEditor = lab.sharing.forTenant({ tenantId, actor: editor });
		const issued = await asEditor.execute({
			kind: "issueInvitation",
			resource: project,
			recipient: { type: "subject", subject: invitee },
			role: "viewer",
			expiresAt: new Date(start.getTime() + HOUR / 2),
			membershipExpiresAt: new Date(start.getTime() + (3 * HOUR) / 4),
			idempotencyKey: "shared-fact-issue",
		});
		if (!issued.ok || !issued.invitation) throw new Error("expected an issued invitation");
		applied.length = 0;
		accepting = true;
		const asInvitee = lab.sharing.forTenant({ tenantId, actor: invitee });
		await expect(
			asInvitee.execute({
				kind: "acceptInvitation",
				resource: project,
				token: issued.invitation.token,
				idempotencyKey: "shared-fact-accept",
			}),
		).resolves.toMatchObject({ ok: true, code: "APPLIED" });
		const accept = applied.find((request) => request.mutation.kind === "consumeInvitation");
		expect(accept).toBeDefined();
		// Neither party's observation overwrote the other's: both ends fence
		// the one shared object, which reaches the adapter by identity.
		expect(new Set(accept?.reliedAuthorityExpiries)).toEqual(new Set([actorEnd, creatorEnd]));
		expect(accept?.requiredAuthorizationFacts).toContain(fact);
	});

	/** A fact whose observable end steps from `early` to `later` after its second read. */
	const countingFact = (
		subject: { readonly type: string; readonly id: string },
		early: number,
		later: number,
		reads: { count: number },
	): TransactionalAuthorizationFact => {
		const fact: Record<string, unknown> = {
			type: "test.fact",
			tenantId,
			subject,
			values: { k: "a" },
		};
		Object.defineProperty(fact, "expiresAt", {
			enumerable: true,
			get: () => {
				reads.count += 1;
				// Read 1 is identity capture's validation; read 2 is the
				// authorization seal. Every later read reports the later end.
				return reads.count <= 2 ? early : later;
			},
		});
		return fact as unknown as TransactionalAuthorizationFact;
	};

	test("actor counting getter: the earlier deadline binding observed is the one storage fences", async () => {
		const early = start.getTime() + HOUR;
		const later = start.getTime() + 3 * HOUR;
		const reads = { count: 0 };
		const fact = countingFact(editor, early, later, reads);
		const applied: ApplyMutationRequest[] = [];
		const readsAtApply: number[] = [];
		const lab = setup({
			acceptFacts: true,
			withAdapter: recording(applied, () => readsAtApply.push(reads.count)),
			identityOverride: (subject) =>
				subject.id === "editor" ? { authorizationFacts: [fact] } : undefined,
		});
		const asEditor = lab.sharing.forTenant({ tenantId, actor: editor });
		await expect(
			asEditor.execute({
				...grantInvitee,
				expiresAt: new Date(start.getTime() + HOUR / 2),
				idempotencyKey: "actor-counting-deadline",
			}),
		).resolves.toMatchObject({ ok: true, code: "APPLIED" });
		expect(applied).toHaveLength(1);
		// The sealed (binding) end fences storage alongside the separate
		// commit-time read's later end; the original object is sent.
		expect(new Set(applied[0]?.reliedAuthorityExpiries)).toEqual(new Set([early, later]));
		expect(applied[0]?.requiredAuthorizationFacts).toContain(fact);
		// Identity validation, the seal, and the commit-time check are the
		// only reads of the original getter before the write.
		expect(readsAtApply).toEqual([3]);
	});

	test("creator-only fact extended after creator authorization contributes its original deadline and identical object to consumeInvitation", async () => {
		const originalEnd = start.getTime() + HOUR;
		const extendedEnd = start.getTime() + 4 * HOUR;
		// Creator-only fact: its observable group, first read while the
		// creator's authority is being judged (after the seal), extends
		// the original object's end in place.
		const fact = mutableFact(editor, originalEnd) as unknown as Record<string, unknown>;
		Object.defineProperty(fact, "group", {
			enumerable: true,
			get: () => {
				setEnd(fact as unknown as TransactionalAuthorizationFact, extendedEnd);
				return undefined;
			},
		});
		const creatorFact = fact as unknown as TransactionalAuthorizationFact;
		let accepting = false;
		const applied: ApplyMutationRequest[] = [];
		const lab = setup({
			acceptFacts: true,
			withAdapter: recording(applied),
			identityOverride: (subject) =>
				accepting && subject.id === "editor" ? { authorizationFacts: [creatorFact] } : undefined,
		});
		const asEditor = lab.sharing.forTenant({ tenantId, actor: editor });
		const issued = await asEditor.execute({
			kind: "issueInvitation",
			resource: project,
			recipient: { type: "subject", subject: invitee },
			role: "viewer",
			expiresAt: new Date(start.getTime() + HOUR / 2),
			membershipExpiresAt: new Date(start.getTime() + (3 * HOUR) / 4),
			idempotencyKey: "creator-extended-issue",
		});
		if (!issued.ok || !issued.invitation) throw new Error("expected an issued invitation");
		applied.length = 0;
		accepting = true;
		const asInvitee = lab.sharing.forTenant({ tenantId, actor: invitee });
		await expect(
			asInvitee.execute({
				kind: "acceptInvitation",
				resource: project,
				token: issued.invitation.token,
				idempotencyKey: "creator-extended-accept",
			}),
		).resolves.toMatchObject({ ok: true, code: "APPLIED" });
		const accept = applied.find((request) => request.mutation.kind === "consumeInvitation");
		expect(accept).toBeDefined();
		expect(accept?.reliedAuthorityExpiries).toContain(originalEnd);
		expect(accept?.requiredAuthorizationFacts).toContain(creatorFact);
	});

	test("creator counting getter: the creator's sealed deadline fences the acceptance, distinct from the actor's", async () => {
		const early = start.getTime() + HOUR;
		const later = start.getTime() + 3 * HOUR;
		const reads = { count: 0 };
		const fact = countingFact(editor, early, later, reads);
		let accepting = false;
		const applied: ApplyMutationRequest[] = [];
		const readsAtApply: number[] = [];
		const lab = setup({
			acceptFacts: true,
			withAdapter: recording(applied, (request) => {
				if (request.mutation.kind === "consumeInvitation") readsAtApply.push(reads.count);
			}),
			identityOverride: (subject) =>
				accepting && subject.id === "editor" ? { authorizationFacts: [fact] } : undefined,
		});
		const asEditor = lab.sharing.forTenant({ tenantId, actor: editor });
		const issued = await asEditor.execute({
			kind: "issueInvitation",
			resource: project,
			recipient: { type: "subject", subject: invitee },
			role: "viewer",
			expiresAt: new Date(start.getTime() + HOUR / 2),
			membershipExpiresAt: new Date(start.getTime() + (3 * HOUR) / 4),
			idempotencyKey: "creator-counting-issue",
		});
		if (!issued.ok || !issued.invitation) throw new Error("expected an issued invitation");
		applied.length = 0;
		accepting = true;
		const asInvitee = lab.sharing.forTenant({ tenantId, actor: invitee });
		await expect(
			asInvitee.execute({
				kind: "acceptInvitation",
				resource: project,
				token: issued.invitation.token,
				idempotencyKey: "creator-counting-accept",
			}),
		).resolves.toMatchObject({ ok: true, code: "APPLIED" });
		const accept = applied.find((request) => request.mutation.kind === "consumeInvitation");
		expect(accept).toBeDefined();
		expect(accept?.reliedAuthorityExpiries).toContain(early);
		expect(accept?.requiredAuthorizationFacts).toContain(fact);
		// The creator party's own reads only: identity validation, its
		// seal, and the separate commit-time check.
		expect(readsAtApply).toEqual([3]);
	});

	test("a fact end lapsed at the seal stays refused even when later reads report no expiry, with no write", async () => {
		const reads = { count: 0 };
		const fact: Record<string, unknown> = {
			type: "test.fact",
			tenantId,
			subject: owner,
			values: { k: "a" },
		};
		Object.defineProperty(fact, "expiresAt", {
			enumerable: true,
			get: () => {
				reads.count += 1;
				// Live reads up to the seal report the authorization
				// instant itself (exclusive: already lapsed); later reads
				// would report no expiry at all.
				return reads.count <= 2 ? start.getTime() : undefined;
			},
		});
		const applied: ApplyMutationRequest[] = [];
		const lab = setup({
			acceptFacts: true,
			withAdapter: recording(applied),
			identityOverride: (subject) =>
				subject.id === "owner"
					? { authorizationFacts: [fact as unknown as TransactionalAuthorizationFact] }
					: undefined,
		});
		await expect(
			lab.asOwner.execute({ ...grantInvitee, idempotencyKey: "lapsed-then-absent" }),
		).resolves.toEqual({ ok: false, code: "FORBIDDEN" });
		expect(applied).toHaveLength(0);
	});

	test("mutating the actor's fact array during preparation cannot change the sealed selection or its deadline", async () => {
		const end = start.getTime() + HOUR;
		const fact = mutableFact(owner, end);
		const replacement = mutableFact(owner);
		const pushed = mutableFact(owner, start.getTime() - HOUR);
		const facts: TransactionalAuthorizationFact[] = [fact];
		const applied: ApplyMutationRequest[] = [];
		const lab = setup({
			acceptFacts: true,
			withAdapter: recording(applied),
			identityOverride: (subject, count) => {
				if (subject.id === "invitee" && count === 1) {
					// Preparation's target resolution rewrites the array:
					// the sealed fact swapped out and a lapsed one pushed.
					facts[0] = replacement;
					facts.push(pushed);
				}
				return subject.id === "owner" ? { authorizationFacts: facts } : undefined;
			},
		});
		await expect(
			lab.asOwner.execute({ ...grantInvitee, idempotencyKey: "sealed-array-mutation" }),
		).resolves.toMatchObject({ ok: true, code: "APPLIED" });
		expect(applied).toHaveLength(1);
		expect(new Set(applied[0]?.reliedAuthorityExpiries)).toEqual(new Set([end]));
		expect(applied[0]?.requiredAuthorizationFacts).toContain(fact);
		expect(applied[0]?.requiredAuthorizationFacts).not.toContain(replacement);
		expect(applied[0]?.requiredAuthorizationFacts).not.toContain(pushed);
	});
});

describe("original fact instances and subjects reach every decision", () => {
	const grantInvitee = {
		kind: "grantRole",
		resource: project,
		subject: invitee,
		role: "viewer",
	} as const;
	const recording =
		(applied: ApplyMutationRequest[], atApply?: (request: ApplyMutationRequest) => void) =>
		(memory: MemorySharingAdapter): SharingAdapter => ({
			...memory,
			async applyMutation(request) {
				applied.push(request);
				atApply?.(request);
				return memory.applyMutation(request);
			},
		});
	/**
	 * A fact carried by a class instance: its `expiresAt` and `group` are
	 * prototype getters backed by private fields, so they answer only on
	 * the original instance — any clone re-created from the fact's
	 * descriptors (which omits the private fields) throws instead.
	 */
	class PrivateFact {
		readonly type = "test.fact";
		readonly tenantId = tenantId;
		readonly values = { k: "a" };
		#end: number | undefined;
		#group: { readonly type: string; readonly id: string } | undefined;
		// The counters live in private state too: an own enumerable
		// counter would itself be changing fact evidence.
		#reads: { end: number; group: number };
		constructor(
			readonly subject: { readonly type: string; readonly id: string },
			end: number | undefined,
			reads: { end: number; group: number },
			group?: { readonly type: string; readonly id: string },
		) {
			this.#end = end;
			this.#group = group;
			this.#reads = reads;
		}
		get expiresAt(): number | undefined {
			this.#reads.end += 1;
			return this.#end;
		}
		get group(): { readonly type: string; readonly id: string } | undefined {
			this.#reads.group += 1;
			return this.#group;
		}
	}
	const asFact = (fact: PrivateFact): TransactionalAuthorizationFact =>
		fact as unknown as TransactionalAuthorizationFact;

	test("actor execute: a class-instance fact's private-field getters keep their original receiver", async () => {
		const end = start.getTime() + HOUR;
		const reads = { end: 0, group: 0 };
		const fact = new PrivateFact(owner, end, reads);
		const applied: ApplyMutationRequest[] = [];
		const endReadsAtApply: number[] = [];
		const lab = setup({
			acceptFacts: true,
			withAdapter: recording(applied, () => endReadsAtApply.push(reads.end)),
			identityOverride: (subject) =>
				subject.id === "owner" ? { authorizationFacts: [asFact(fact)] } : undefined,
		});
		await expect(
			lab.asOwner.execute({ ...grantInvitee, idempotencyKey: "private-fact-actor" }),
		).resolves.toMatchObject({ ok: true, code: "APPLIED" });
		expect(applied).toHaveLength(1);
		// The instance itself reached the adapter, its group getter ran on
		// it during selection, and its end fences the write.
		expect(applied[0]?.requiredAuthorizationFacts?.[0]).toBe(asFact(fact));
		expect(new Set(applied[0]?.reliedAuthorityExpiries)).toEqual(new Set([end]));
		expect(reads.group).toBeGreaterThan(0);
		// Identity validation, the seal, and the commit-time check are the
		// only reads of the expiry getter before the write.
		expect(endReadsAtApply).toEqual([3]);
	});

	test("target preview: a class-instance fact's private-field getters keep their original receiver", async () => {
		const reads = { end: 0, group: 0 };
		const fact = new PrivateFact(invitee, start.getTime() + HOUR, reads);
		const lab = setup({
			identityOverride: (subject) =>
				subject.id === "invitee" ? { authorizationFacts: [asFact(fact)] } : undefined,
		});
		await expect(lab.asOwner.previewCommand?.(grantInvitee)).resolves.toMatchObject({
			ok: true,
			before: { role: null },
			after: { role: "viewer", allowed: { read: true, comment: true } },
		});
		// One identity validation per resolution (gate preparation, the
		// opening and closing target resolutions, the closing gate's
		// preparation) plus each observation's one seal read: the binding
		// checks, the decisions, the gate-live ends and the evidence
		// encoder never invoke the expiry getter again, and the group
		// getter ran exactly once per compared observation, on the
		// original instance.
		expect(reads.end).toBe(6);
		expect(reads.group).toBe(2);
	});

	/** A subject whose `attributes` carry one accessor, counting its reads. */
	const accessorSubject = (reads: { count: number }): TenantPrincipal["subject"] => {
		const attributes: Record<string, unknown> = {};
		Object.defineProperty(attributes, "email", {
			enumerable: true,
			get: () => {
				reads.count += 1;
				return "owner@example.test";
			},
		});
		return { type: "user", id: "owner", attributes } as TenantPrincipal["subject"];
	};

	test("accessor-bearing subject attributes get Core's ordinary refusal in execute and preview, unread by Sharing", async () => {
		const executeReads = { count: 0 };
		const applied: ApplyMutationRequest[] = [];
		const executeLab = setup({
			withAdapter: recording(applied),
			identityOverride: (subject) =>
				subject.id === "owner" ? { subject: accessorSubject(executeReads) } : undefined,
		});
		await expect(
			executeLab.asOwner.execute({ ...grantInvitee, idempotencyKey: "accessor-attributes" }),
		).resolves.toEqual({ ok: false, code: "FORBIDDEN" });
		expect(applied).toHaveLength(0);
		// The original subject reached Core: its snapshot refuses an
		// accessor without invoking it, and no Sharing capture flattened
		// or read the attributes ahead of that refusal.
		expect(executeReads.count).toBe(0);

		const previewReads = { count: 0 };
		const previewLab = setup({
			identityOverride: (subject) =>
				subject.id === "owner" ? { subject: accessorSubject(previewReads) } : undefined,
		});
		await expect(previewLab.asOwner.previewCommand?.(grantInvitee)).resolves.toEqual({
			ok: false,
			code: "FORBIDDEN",
		});
		expect(previewReads.count).toBe(0);
	});

	test("an accessor-attributes retry keeps replay precedence over Core's refusal", async () => {
		const reads = { count: 0 };
		let accessor = false;
		const applied: ApplyMutationRequest[] = [];
		const lab = setup({
			withAdapter: recording(applied),
			identityOverride: (subject) =>
				accessor && subject.id === "owner" ? { subject: accessorSubject(reads) } : undefined,
		});
		const transfer = {
			kind: "transferOwnership",
			resource: project,
			to: editor,
			idempotencyKey: "accessor-replay-transfer",
		} as const;
		await expect(lab.asOwner.execute(transfer)).resolves.toMatchObject({
			ok: true,
			code: "APPLIED",
		});
		// The former owner's retry now presents a subject Core refuses
		// fresh; the actor-bound record still answers first, and the
		// accessor is never read on the way to it.
		accessor = true;
		await expect(lab.asOwner.execute(transfer)).resolves.toMatchObject({
			ok: true,
			code: "ALREADY_APPLIED",
		});
		expect(applied).toHaveLength(1);
		expect(reads.count).toBe(0);
	});

	/**
	 * A fact whose `expiresAt` getter deletes its own descriptor as it
	 * answers read `deleteOn` (the authorization seal's read in each lab
	 * below) and returns `end`; every later live read finds no property
	 * and answers `undefined` without invoking the getter again.
	 */
	const deletingDeadlineFact = (
		subject: { readonly type: string; readonly id: string },
		end: number,
		reads: { count: number },
		deleteOn: number,
	): TransactionalAuthorizationFact => {
		const fact: Record<string, unknown> = {
			type: "test.fact",
			tenantId,
			subject,
			values: { k: "a" },
		};
		Object.defineProperty(fact, "expiresAt", {
			enumerable: true,
			configurable: true,
			get: () => {
				reads.count += 1;
				if (reads.count === deleteOn) delete fact.expiresAt;
				return end;
			},
		});
		return fact as unknown as TransactionalAuthorizationFact;
	};

	test("a deadline whose getter deletes its descriptor still fences the write", async () => {
		const end = start.getTime() + HOUR;
		const reads = { count: 0 };
		// Read 1 is identity validation; read 2, the seal, deletes the
		// descriptor as it answers. The numeric observation survives in
		// the seal lookup — honoured independent of any descriptor.
		const fact = deletingDeadlineFact(owner, end, reads, 2);
		const applied: ApplyMutationRequest[] = [];
		const readsAtApply: number[] = [];
		const lab = setup({
			acceptFacts: true,
			withAdapter: recording(applied, () => readsAtApply.push(reads.count)),
			identityOverride: (subject) =>
				subject.id === "owner" ? { authorizationFacts: [fact] } : undefined,
		});
		await expect(
			lab.asOwner.execute({ ...grantInvitee, idempotencyKey: "deleting-deadline-fence" }),
		).resolves.toMatchObject({ ok: true, code: "APPLIED" });
		expect(applied).toHaveLength(1);
		expect(new Set(applied[0]?.reliedAuthorityExpiries)).toEqual(new Set([end]));
		expect(applied[0]?.requiredAuthorizationFacts?.[0]).toBe(fact);
		// The commit-time check finds no descriptor to read; the sealed
		// numeric end is what fences, and the getter ran only twice.
		expect(readsAtApply).toEqual([2]);
	});

	test("a descriptor-deleting deadline still bounds the delegation ceiling", async () => {
		const end = start.getTime() + HOUR;
		const reads = { count: 0 };
		const fact = deletingDeadlineFact(editor, end, reads, 2);
		const applied: ApplyMutationRequest[] = [];
		const lab = setup({
			acceptFacts: true,
			withAdapter: recording(applied),
			identityOverride: (subject) =>
				subject.id === "editor" ? { authorizationFacts: [fact] } : undefined,
		});
		const asEditor = lab.sharing.forTenant({ tenantId, actor: editor });
		// A two-hour hand-out from an actor whose sealed fact ends in one:
		// judged from the later live `undefined` the ceiling would pass.
		await expect(
			asEditor.execute({
				...grantInvitee,
				expiresAt: new Date(start.getTime() + 2 * HOUR),
				idempotencyKey: "deleting-deadline-delegation",
			}),
		).resolves.toEqual({ ok: false, code: "FORBIDDEN" });
		expect(applied).toHaveLength(0);
	});

	test("a descriptor-deleting lapsed deadline still refuses the binding, with no write", async () => {
		const reads = { count: 0 };
		// The seal observes the authorization instant itself (exclusive:
		// already lapsed) and the descriptor vanishes with the answer.
		const fact = deletingDeadlineFact(owner, start.getTime(), reads, 2);
		const applied: ApplyMutationRequest[] = [];
		const lab = setup({
			withAdapter: recording(applied),
			identityOverride: (subject) =>
				subject.id === "owner" ? { authorizationFacts: [fact] } : undefined,
		});
		await expect(
			lab.asOwner.execute({ ...grantInvitee, idempotencyKey: "deleting-deadline-lapsed" }),
		).resolves.toEqual({ ok: false, code: "FORBIDDEN" });
		expect(applied).toHaveLength(0);
	});

	test("a descriptor-deleting deadline still governs final preview liveness", async () => {
		const reads = { count: 0 };
		// Resolutions of the target: gate preparation (validation, read
		// 1), the opening resolution (validation, read 2 — which also
		// advances the shared clock two hours), then the opening seal
		// (read 3) deletes the descriptor. The opening gate-live end is
		// the sealed numeric value alone; crossed by the final check,
		// the preview conflicts.
		const fact = deletingDeadlineFact(invitee, start.getTime() + HOUR, reads, 3);
		const lab = setup({
			advanceOnSecondTargetResolution: true,
			identityOverride: (subject) =>
				subject.id === "invitee" ? { authorizationFacts: [fact] } : undefined,
		});
		await expect(lab.asOwner.previewCommand?.(grantInvitee)).resolves.toEqual({
			ok: false,
			code: "CONFLICT",
		});
		expect(reads.count).toBe(3);
	});

	test("duplicate listings of one fact object share its one seal observation", async () => {
		const end = start.getTime() + HOUR;
		const reads = { count: 0 };
		const fact: Record<string, unknown> = {
			type: "test.fact",
			tenantId,
			subject: owner,
			values: { k: "a" },
		};
		Object.defineProperty(fact, "expiresAt", {
			enumerable: true,
			get: () => {
				reads.count += 1;
				return end;
			},
		});
		const listed = fact as unknown as TransactionalAuthorizationFact;
		const applied: ApplyMutationRequest[] = [];
		const readsAtApply: number[] = [];
		const lab = setup({
			acceptFacts: true,
			withAdapter: recording(applied, () => readsAtApply.push(reads.count)),
			identityOverride: (subject) =>
				subject.id === "owner" ? { authorizationFacts: [listed, listed] } : undefined,
		});
		await expect(
			lab.asOwner.execute({ ...grantInvitee, idempotencyKey: "duplicate-fact-object" }),
		).resolves.toMatchObject({ ok: true, code: "APPLIED" });
		expect(new Set(applied[0]?.reliedAuthorityExpiries)).toEqual(new Set([end]));
		// Identity validation still walks the list as presented (one read
		// per listing), the seal observes the shared object once, and the
		// commit-time check reads it once: no decision or selection read
		// falls between them.
		expect(readsAtApply).toEqual([4]);
	});

	test("preview wrappers carry the seal without re-reading: actor getter counts across both gates", async () => {
		const end = start.getTime() + HOUR;
		const reads = { count: 0 };
		const fact: Record<string, unknown> = {
			type: "test.fact",
			tenantId,
			subject: editor,
			values: { k: "a" },
		};
		Object.defineProperty(fact, "expiresAt", {
			enumerable: true,
			get: () => {
				reads.count += 1;
				return end;
			},
		});
		const lab = setup({
			identityOverride: (subject) =>
				subject.id === "editor"
					? { authorizationFacts: [fact as unknown as TransactionalAuthorizationFact] }
					: undefined,
		});
		const asEditor = lab.sharing.forTenant({ tenantId, actor: editor });
		await expect(
			asEditor.previewCommand?.({
				...grantInvitee,
				expiresAt: new Date(start.getTime() + HOUR / 2),
			}),
		).resolves.toMatchObject({ ok: true, after: { role: "viewer" } });
		// Each gate: one identity validation and one seal. The decision
		// and capture wrappers each gate derives carry the lookup, so the
		// bindings, the delegation ceiling and both gates' captured live
		// ends never invoke the getter again — and a preview has no
		// commit-time read.
		expect(reads.count).toBe(4);
	});
});

describe("reconciled seal, creator, preview-subject and extension corrections", () => {
	const grantInvitee = {
		kind: "grantRole",
		resource: project,
		subject: invitee,
		role: "viewer",
	} as const;
	const conflict = { ok: false, code: "CONFLICT" } as const;
	const viewerAllowed = { read: true, comment: true, update: false, export: false } as const;
	const end = start.getTime() + HOUR;
	/** A fact whose `expiresAt` getter counts its own reads. */
	const countingFact = (
		subject: { readonly type: string; readonly id: string },
		reads: { count: number },
		value = "a",
	): TransactionalAuthorizationFact => {
		const fact: Record<string, unknown> = {
			type: "test.fact",
			tenantId,
			subject,
			values: { k: value },
		};
		Object.defineProperty(fact, "expiresAt", {
			enumerable: true,
			get: () => {
				reads.count += 1;
				return end;
			},
		});
		return fact as unknown as TransactionalAuthorizationFact;
	};
	const principalWith = (
		authorizationFacts?: readonly TransactionalAuthorizationFact[],
	): TenantPrincipal =>
		({
			eligible: true,
			subject: invitee,
			tenantScope: { type: "workspace", id: tenantId },
			assignments: [],
			...(authorizationFacts === undefined ? {} : { authorizationFacts }),
		}) as TenantPrincipal;

	test("helper: an empty seal is a detached wrapper, never registered on the provider principal", () => {
		const reads = { count: 0 };
		const fact = countingFact(invitee, reads);
		// No fact list at all: the seal is still its own wrapper with its
		// own frozen empty list.
		const provider = principalWith();
		const opening = sealPrincipalFactExpiries(provider, createFactExpiryObservation());
		expect(opening.principal).not.toBe(provider);
		expect(opening.principal.authorizationFacts).toEqual([]);
		expect(Object.isFrozen(opening.principal.authorizationFacts)).toBe(true);
		expect(opening.lookup.size).toBe(0);
		// The provider later adds a fact to its own principal: the opening
		// seal stays empty and unread, and the NEXT observation of the
		// provider principal sees the fact (no stale seal was cached on it).
		(provider as { authorizationFacts?: unknown }).authorizationFacts = [fact];
		expect(opening.principal.authorizationFacts).toEqual([]);
		expect(observedFactExpiries(opening.principal)).toEqual([]);
		expect(reads.count).toBe(0);
		const next = sealPrincipalFactExpiries(provider, createFactExpiryObservation());
		expect(next.principal.authorizationFacts).toEqual([fact]);
		expect(observedFactExpiries(next.principal)).toEqual([end]);
		expect(reads.count).toBe(1);
		// The same for a present but empty provider-owned list mutated later.
		const list: TransactionalAuthorizationFact[] = [];
		const withList = principalWith(list);
		const emptyListSeal = sealPrincipalFactExpiries(withList, createFactExpiryObservation());
		list.push(fact);
		expect(emptyListSeal.principal.authorizationFacts).toEqual([]);
		expect(
			sealPrincipalFactExpiries(withList, createFactExpiryObservation()).principal
				.authorizationFacts,
		).toEqual([fact]);
		expect(reads.count).toBe(2);
	});

	test("helper: one explicit observation reads a shared fact once across presented, effective, qualified and carried wrappers; a second party reads independently", () => {
		const sharedReads = { count: 0 };
		const aReads = { count: 0 };
		const bReads = { count: 0 };
		const shared = countingFact(invitee, sharedReads);
		const uniqueA = countingFact(invitee, aReads);
		const uniqueB = countingFact(invitee, bReads);
		const presented = principalWith([shared, uniqueA]);
		const effective = principalWith([shared, uniqueB]);
		const observation = createFactExpiryObservation();
		const presentedSeal = sealPrincipalFactExpiries(presented, observation);
		const effectiveSeal = sealPrincipalFactExpiries(effective, observation);
		// A qualified wrapper (a new object re-listing the presented facts)
		// and a carried wrapper derived from the presented seal, both
		// sealed for the same party and observation.
		const qualifiedSeal = sealPrincipalFactExpiries(principalWith([shared, uniqueA]), observation);
		const carried = carryFactExpiryLookup(
			presentedSeal.principal,
			Object.freeze({
				...presentedSeal.principal,
				authorizationFacts: Object.freeze([shared, uniqueA]),
			}),
		);
		const carriedSeal = sealPrincipalFactExpiries(carried);
		// One read per fact identity for this party and observation:
		// shared once across every wrapper, unique facts once each.
		expect(sharedReads.count).toBe(1);
		expect(aReads.count).toBe(1);
		expect(bReads.count).toBe(1);
		// Each wrapper still retains its OWN frozen fact list.
		const lists = [
			presentedSeal.principal.authorizationFacts,
			effectiveSeal.principal.authorizationFacts,
			qualifiedSeal.principal.authorizationFacts,
			carriedSeal.principal.authorizationFacts,
		];
		expect(lists.map((list) => list?.length)).toEqual([2, 2, 2, 2]);
		expect(lists.every((list) => Object.isFrozen(list))).toBe(true);
		expect(new Set(lists).size).toBe(4);
		expect(effectiveSeal.principal.authorizationFacts).toEqual([shared, uniqueB]);
		expect(observedFactExpiries(effectiveSeal.principal)).toEqual([end, end]);
		// A second party (or a closing turn) takes its own observation and
		// reads the same objects again, independently — and re-sealing any
		// of its wrappers for that same observation reads nothing more.
		const secondParty = createFactExpiryObservation();
		sealPrincipalFactExpiries(presented, secondParty);
		expect(sharedReads.count).toBe(2);
		expect(aReads.count).toBe(2);
		expect(bReads.count).toBe(1);
		sealPrincipalFactExpiries(effective, secondParty);
		expect(sharedReads.count).toBe(2);
		expect(bReads.count).toBe(2);
	});

	test("production wiring: sealEffectiveState seals a distinct effective principal under the presented seal's one observation", () => {
		// The helper test above passes one explicit observation to the
		// standalone seal helper by hand; it would not catch the
		// production wiring in `sealEffectiveState` regressing to a fresh
		// observation for the effective principal. This internal fixture
		// drives that production function instead — the same entry point
		// execute and both preview observations call — with presented and
		// effective principals carrying DIFFERENT fact lists that share
		// one fact object by identity. It adds no public support for the
		// synthetic snapshot: the state is a plain internal fixture cast
		// to the snapshot shape, with evidence attached the internal way.
		const sharedReads = { count: 0 };
		const aReads = { count: 0 };
		const bReads = { count: 0 };
		const shared = countingFact(invitee, sharedReads);
		const uniqueA = countingFact(invitee, aReads);
		const uniqueB = countingFact(invitee, bReads);
		const presented = principalWith([shared, uniqueA]);
		const effective = principalWith([shared, uniqueB]);
		const state = {
			tenantId,
			resourceId: project.id,
			resource: trustedResource(project),
			resourceVersion: "v1",
			sharingRevision: "1",
			ownership: { subject: owner, createdAt: new Date(start), createdBy: owner },
			memberships: [],
		} as unknown as SharingAccessSnapshot;
		attachInheritedEvidence(state, {
			readPoint: {
				evaluatedAt: new Date(start).toISOString(),
				inheritingTypes: new Set(["project"]),
			},
			principal: effective,
			snapshot: { chain: [{ ref: project, linkRevision: "1" }], owner, memberships: [] },
			runtime: { configurations: () => undefined },
		} as never);
		const presentedSeal = sealPrincipalFactExpiries(presented, createFactExpiryObservation());
		const sealed = sealEffectiveState(state, presented, presentedSeal);
		// One read per fact identity across the presented and effective
		// wrappers: the shared object was observed when the presented
		// side sealed, so sealing the effective side read only its
		// unique fact. A fresh observation inside `sealEffectiveState`
		// would read the shared object a second time here.
		expect(sharedReads.count).toBe(1);
		expect(aReads.count).toBe(1);
		expect(bReads.count).toBe(1);
		// Each wrapper keeps its OWN frozen list and lookup, over the
		// original fact objects.
		expect(sealed.effectiveSeal).toBeDefined();
		expect(sealed.effectiveSeal?.observation).toBe(presentedSeal.observation);
		expect(presentedSeal.principal.authorizationFacts).toEqual([shared, uniqueA]);
		expect(sealed.effectiveSeal?.principal.authorizationFacts).toEqual([shared, uniqueB]);
		expect(sealed.effectiveSeal?.principal.authorizationFacts).not.toBe(
			presentedSeal.principal.authorizationFacts,
		);
		expect(Object.isFrozen(sealed.effectiveSeal?.principal.authorizationFacts)).toBe(true);
		expect(observedFactExpiries(presentedSeal.principal)).toEqual([end, end]);
		expect(sealed.effectiveSeal && observedFactExpiries(sealed.effectiveSeal.principal)).toEqual([
			end,
			end,
		]);
		// Judging either wrapper from its lookup reads nothing more.
		expect(sharedReads.count).toBe(1);
		expect(aReads.count).toBe(1);
		expect(bReads.count).toBe(1);
		// The sealed effective principal rides a detached snapshot copy;
		// the adapter's original snapshot keeps its unsealed principal.
		expect(sealed.state).not.toBe(state);
		expect(inheritedEvidence(sealed.state)?.principal).toBe(sealed.effectiveSeal?.principal);
		expect(inheritedEvidence(state)?.principal).toBe(effective);
	});

	test("invitation acceptance: accessor-bearing creator attributes are INVITATION_UNAVAILABLE unread, with no consume write; a plain creator succeeds", async () => {
		const recording =
			(applied: ApplyMutationRequest[]) =>
			(memory: MemorySharingAdapter): SharingAdapter => ({
				...memory,
				async applyMutation(request) {
					applied.push(request);
					return memory.applyMutation(request);
				},
			});
		const issueAndAccept = async (
			creatorSubject: (reads: { count: number }) => TenantPrincipal["subject"],
		) => {
			const reads = { count: 0 };
			let accepting = false;
			const applied: ApplyMutationRequest[] = [];
			const lab = setup({
				withAdapter: recording(applied),
				identityOverride: (subject) =>
					accepting && subject.id === "editor" ? { subject: creatorSubject(reads) } : undefined,
			});
			const asEditor = lab.sharing.forTenant({ tenantId, actor: editor });
			const issued = await asEditor.execute({
				kind: "issueInvitation",
				resource: project,
				recipient: { type: "subject", subject: invitee },
				role: "viewer",
				expiresAt: new Date(start.getTime() + HOUR / 2),
				membershipExpiresAt: new Date(start.getTime() + (3 * HOUR) / 4),
				idempotencyKey: "creator-attributes-issue",
			});
			if (!issued.ok || !issued.invitation) throw new Error("expected an issued invitation");
			applied.length = 0;
			accepting = true;
			const asInvitee = lab.sharing.forTenant({ tenantId, actor: invitee });
			const result = await asInvitee.execute({
				kind: "acceptInvitation",
				resource: project,
				token: issued.invitation.token,
				idempotencyKey: "creator-attributes-accept",
			});
			return { result, reads, applied };
		};
		// The creator recheck presents the original creator subject to
		// Core before any flattening capture: Core refuses the accessor
		// without invoking it, and the acceptance answers the uniform
		// unavailable code with nothing written.
		const accessor = await issueAndAccept((reads) => {
			const attributes: Record<string, unknown> = {};
			Object.defineProperty(attributes, "email", {
				enumerable: true,
				get: () => {
					reads.count += 1;
					return "editor@example.test";
				},
			});
			return { type: "user", id: "editor", attributes } as TenantPrincipal["subject"];
		});
		expect(accessor.result).toEqual({ ok: false, code: "INVITATION_UNAVAILABLE" });
		expect(accessor.reads.count).toBe(0);
		expect(
			accessor.applied.filter((request) => request.mutation.kind === "consumeInvitation"),
		).toEqual([]);
		expect(accessor.applied).toHaveLength(0);
		// The plain-attributes control accepts on the same path.
		const plain = await issueAndAccept(
			() =>
				({
					type: "user",
					id: "editor",
					attributes: { email: "editor@example.test" },
				}) as TenantPrincipal["subject"],
		);
		expect(plain.result).toMatchObject({ ok: true, code: "APPLIED" });
		expect(
			plain.applied.filter((request) => request.mutation.kind === "consumeInvitation"),
		).toHaveLength(1);
	});

	test("invitation acceptance: a creator revision mismatch is retried before the creator is qualified, sealed or bound, even with accessor-bearing creator attributes", async () => {
		// Simultaneously arrange BOTH failure inputs on the first
		// acceptance attempt: the creator state reads at another
		// revision AND the creator subject bears accessor attributes
		// Core would refuse at the permission binding. Which check runs
		// first is observable: revision-first answers the first attempt
		// as a conflict and retries the whole acceptance (a second
		// creator state read), reaching the binding only on the retry,
		// whose revision matches; binding-first would settle
		// `INVITATION_UNAVAILABLE` on the first attempt with exactly one
		// creator state read and no retry.
		//
		// The gate must also precede creator qualification and sealing,
		// not only the binding: every creator resolution during the
		// acceptance carries its own fresh counting fact, and each
		// creator state read snapshots that resolution's read count
		// (identity validation has already run by then). The stale
		// attempt's fact must keep exactly that count — a gate moved
		// after the creator seal would read it once — while the retry's
		// fact is read by its seal, proving the probe is live.
		const run = async (accessor: boolean) => {
			const reads = { count: 0 };
			let accepting = false;
			let creatorStateReads = 0;
			let currentFactReads = { count: 0 };
			const creatorObservations: { reads: { count: number }; atRead: number }[] = [];
			const applied: ApplyMutationRequest[] = [];
			const creatorSubject = (): TenantPrincipal["subject"] => {
				if (!accessor)
					return {
						type: "user",
						id: "editor",
						attributes: { email: "editor@example.test" },
					} as TenantPrincipal["subject"];
				const attributes: Record<string, unknown> = {};
				Object.defineProperty(attributes, "email", {
					enumerable: true,
					get: () => {
						reads.count += 1;
						return "editor@example.test";
					},
				});
				return { type: "user", id: "editor", attributes } as TenantPrincipal["subject"];
			};
			const lab = setup({
				// The creator's counting fact is carried to the adapter on
				// success; accept it there so the plain control can commit.
				acceptFacts: true,
				identityOverride: (subject) => {
					if (!accepting || subject.id !== "editor") return undefined;
					const factReads = { count: 0 };
					currentFactReads = factReads;
					return {
						subject: creatorSubject(),
						authorizationFacts: [countingFact(editor, factReads)],
					};
				},
				withAdapter: (memory: MemorySharingAdapter): SharingAdapter => ({
					...memory,
					async applyMutation(request) {
						applied.push(request);
						return memory.applyMutation(request);
					},
					async readAccess(input) {
						const state = await memory.readAccess(input);
						if (
							!state ||
							!accepting ||
							!input.requiredEligibleSubjects?.some((subject) => subject.id === "editor")
						)
							return state;
						creatorStateReads += 1;
						creatorObservations.push({
							reads: currentFactReads,
							atRead: currentFactReads.count,
						});
						// Only the first creator read of the acceptance is
						// stale; the retry reads the matching revision.
						return creatorStateReads === 1
							? { ...state, sharingRevision: `${state.sharingRevision}-stale` }
							: state;
					},
				}),
			});
			const asEditor = lab.sharing.forTenant({ tenantId, actor: editor });
			const issued = await asEditor.execute({
				kind: "issueInvitation",
				resource: project,
				recipient: { type: "subject", subject: invitee },
				role: "viewer",
				expiresAt: new Date(start.getTime() + HOUR / 2),
				membershipExpiresAt: new Date(start.getTime() + (3 * HOUR) / 4),
				idempotencyKey: "creator-revision-order-issue",
			});
			if (!issued.ok || !issued.invitation) throw new Error("expected an issued invitation");
			applied.length = 0;
			accepting = true;
			const asInvitee = lab.sharing.forTenant({ tenantId, actor: invitee });
			const result = await asInvitee.execute({
				kind: "acceptInvitation",
				resource: project,
				token: issued.invitation.token,
				idempotencyKey: "creator-revision-order-accept",
			});
			return {
				result,
				reads,
				applied,
				creatorStateReads: () => creatorStateReads,
				creatorObservations,
			};
		};
		const expectGateBeforeSeal = (observations: { reads: { count: number }; atRead: number }[]) => {
			expect(observations).toHaveLength(2);
			const [stale, retry] = observations;
			// Distinct resolutions: the retry resolved the creator afresh.
			expect(retry?.reads).not.toBe(stale?.reads);
			// Stale attempt: no creator fact read after its state was read.
			expect(stale?.reads.count).toBe(stale?.atRead);
			// Retry: the creator seal did read its fact.
			expect(retry?.reads.count).toBeGreaterThan(retry?.atRead ?? 0);
		};
		// Accessor case: the final answer is the binding's uniform
		// unavailable — but only after the revision conflict retried the
		// acceptance, so the creator state was read twice (the stale
		// first read never reached the binding), the accessor was never
		// invoked, and nothing was written.
		const accessorRun = await run(true);
		expect(accessorRun.result).toEqual({ ok: false, code: "INVITATION_UNAVAILABLE" });
		expect(accessorRun.creatorStateReads()).toBe(2);
		expect(accessorRun.reads.count).toBe(0);
		expect(accessorRun.applied).toHaveLength(0);
		expectGateBeforeSeal(accessorRun.creatorObservations);
		// Ordinary retry/success control: the same transient mismatch
		// with a plain creator attributes subject retries once and then
		// accepts, proving the second read above is a genuinely matching
		// retry — the accessor run's final refusal is the retry's
		// binding/Core refusal, not a broken fixture.
		const plainRun = await run(false);
		expect(plainRun.result).toMatchObject({ ok: true, code: "APPLIED" });
		expect(plainRun.creatorStateReads()).toBe(2);
		expect(
			plainRun.applied.filter((request) => request.mutation.kind === "consumeInvitation"),
		).toHaveLength(1);
		expectGateBeforeSeal(plainRun.creatorObservations);
	});

	test("invitation acceptance: a stale creator read is retried before its graph decision qualifies the creator; a matching read's decision is applied", async () => {
		// Qualification-specific probe. A flat creator snapshot leaves
		// qualification an identity (it reads nothing), so the expiry
		// probe above cannot tell where qualification runs. Here the
		// probed creator state read carries an internally attached graph
		// decision whose every field read counts: creator qualification
		// is the only consumer of that decision. The stale read's decision
		// must never be read — the revision gate answers it as a conflict
		// first — while the control's matching read proves the decision is
		// live by being read and applied before acceptance commits.
		const run = async (probe: "stale" | "matching") => {
			let accepting = false;
			let creatorStateReads = 0;
			const decisionReads = { count: 0 };
			const counted = <T>(value: T) => ({
				enumerable: true,
				get: () => {
					decisionReads.count += 1;
					return value;
				},
			});
			const countingDecision = Object.defineProperties(
				{},
				{
					teamType: counted("team"),
					groups: counted(Object.freeze([])),
					facts: counted(Object.freeze([])),
				},
			) as Parameters<typeof attachGraphSnapshotDecision>[1];
			const lab = setup({
				withAdapter: (memory: MemorySharingAdapter): SharingAdapter => ({
					...memory,
					async readAccess(input) {
						const state = await memory.readAccess(input);
						if (
							!state ||
							!accepting ||
							!input.requiredEligibleSubjects?.some((subject) => subject.id === "editor")
						)
							return state;
						creatorStateReads += 1;
						const stale = creatorStateReads === 1;
						const read = stale
							? { ...state, sharingRevision: `${state.sharingRevision}-stale` }
							: state;
						if (stale === (probe === "stale")) attachGraphSnapshotDecision(read, countingDecision);
						return read;
					},
				}),
			});
			const asEditor = lab.sharing.forTenant({ tenantId, actor: editor });
			const issued = await asEditor.execute({
				kind: "issueInvitation",
				resource: project,
				recipient: { type: "subject", subject: invitee },
				role: "viewer",
				expiresAt: new Date(start.getTime() + HOUR / 2),
				membershipExpiresAt: new Date(start.getTime() + (3 * HOUR) / 4),
				idempotencyKey: `creator-qualification-order-issue-${probe}`,
			});
			if (!issued.ok || !issued.invitation) throw new Error("expected an issued invitation");
			accepting = true;
			const asInvitee = lab.sharing.forTenant({ tenantId, actor: invitee });
			const result = await asInvitee.execute({
				kind: "acceptInvitation",
				resource: project,
				token: issued.invitation.token,
				idempotencyKey: `creator-qualification-order-accept-${probe}`,
			});
			return { result, creatorStateReads, decisionReads: decisionReads.count };
		};
		// Probe: the stale read's decision is never read; the retry
		// (matching, no decision) accepts.
		const staleRun = await run("stale");
		expect(staleRun.decisionReads).toBe(0);
		expect(staleRun.creatorStateReads).toBe(2);
		expect(staleRun.result).toMatchObject({ ok: true, code: "APPLIED" });
		// Live control: the same decision on the matching retry read is
		// read by creator qualification, and acceptance still commits.
		const matchingRun = await run("matching");
		expect(matchingRun.decisionReads).toBeGreaterThan(0);
		expect(matchingRun.creatorStateReads).toBe(2);
		expect(matchingRun.result).toMatchObject({ ok: true, code: "APPLIED" });
	});

	test("preview target selection: presented/inherited mismatch throws before sealing at opening and closing; the matching control proves preview's own effective substitution through evidence", async () => {
		// Internal attached-evidence fixture: every read returns a detached
		// snapshot carrying inherited evidence resolved for the requesting
		// subject — except the target reads a mode marks mismatched, whose
		// evidence principal is a different subject. The matching
		// invitee evidence carries an identity viewer assignment the
		// presented invitee lacks, so its before decision proves the
		// effective principal was the one Core consumed.
		//
		// Each target observation is also probed for fact-expiry reads:
		// the presented invitee is resolved with a fresh counting fact
		// (its read count is snapshotted when the target state is read,
		// after identity validation and before the observation seals),
		// and the effective principal carries its own counting fact,
		// created for that one read. Zero reads on a mismatched
		// observation therefore pin the subject guard BEFORE either the
		// presented seal or the effective seal/substitution runs.
		interface ObservationProbe {
			readonly presentedReads: { count: number };
			readonly presentedAtRead: number;
			readonly effectiveReads: { count: number };
		}
		const makeLab = (
			mismatch: "never" | "opening" | "closing",
			effectiveEvidence: "steady" | "changed" = "steady",
		) => {
			const observations: ObservationProbe[] = [];
			let currentPresentedReads = { count: 0 };
			const evidenceAdapter = (memory: MemorySharingAdapter): SharingAdapter => {
				let targetReads = 0;
				return {
					...memory,
					async readAccess(input) {
						const state = await memory.readAccess(input);
						if (!state) return state;
						const requested = input.requiredEligibleSubjects?.[0] ?? owner;
						let effectiveSubject: { readonly type: string; readonly id: string } = requested;
						let effectiveFact: TransactionalAuthorizationFact | undefined;
						if (requested.id === invitee.id) {
							targetReads += 1;
							if (
								(mismatch === "opening" && targetReads === 1) ||
								(mismatch === "closing" && targetReads === 2)
							)
								effectiveSubject = viewer;
							const effectiveReads = { count: 0 };
							effectiveFact = countingFact(
								effectiveSubject,
								effectiveReads,
								effectiveEvidence === "changed" ? `read-${targetReads}` : "a",
							);
							observations.push({
								presentedReads: currentPresentedReads,
								presentedAtRead: currentPresentedReads.count,
								effectiveReads,
							});
						}
						const copy = { ...state };
						attachInheritedEvidence(copy, {
							readPoint: {
								evaluatedAt: new Date(start).toISOString(),
								inheritingTypes: new Set(["project"]),
							},
							principal: {
								eligible: true,
								subject: effectiveSubject,
								tenantScope: { type: "workspace", id: tenantId },
								assignments:
									effectiveSubject.id === invitee.id
										? [
												{
													subject: invitee,
													role: "project_viewer",
													scope: { resource: project, appliesTo: "self" },
												},
											]
										: [],
								...(effectiveFact === undefined ? {} : { authorizationFacts: [effectiveFact] }),
							},
							snapshot: {
								chain: [{ ref: project, linkRevision: "1" }],
								owner,
								memberships: [],
							},
							runtime: {
								configurations: () => ({
									memberRoles: {
										editor: "project_editor",
										viewer: "project_viewer",
										blocked: "project_blocked",
									},
									ownershipRole: "project_owner",
								}),
							},
						} as never);
						return copy;
					},
				};
			};
			const lab = setup({
				identityOverride: (subject) => {
					if (subject.id !== "invitee") return undefined;
					const reads = { count: 0 };
					currentPresentedReads = reads;
					return { authorizationFacts: [countingFact(invitee, reads)] };
				},
				withAdapter: evidenceAdapter,
			});
			return { lab, observations };
		};
		for (const mismatch of ["opening", "closing"] as const) {
			const { lab, observations } = makeLab(mismatch);
			const error: unknown = await lab.asOwner
				.previewCommand?.(grantInvitee)
				.catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(HierarchyUnavailableError);
			expect((error as HierarchyUnavailableError).reason).toBe("identity_unavailable");
			// Guard before seal: on the mismatched observation nothing read
			// either fact's `expiresAt` after its state was read — the
			// effective fact (created for that read) was never read at all,
			// and the presented fact kept exactly its pre-seal count. A
			// seal-then-guard order would have read both once.
			const mismatched = observations[mismatch === "opening" ? 0 : 1];
			expect(mismatched).toBeDefined();
			expect(mismatched?.effectiveReads.count).toBe(0);
			expect(mismatched?.presentedReads.count).toBe(mismatched?.presentedAtRead);
			if (mismatch === "closing") {
				// The matching opening observation really did seal, so the
				// zero counts above are the guard's doing, not a dead fixture.
				expect(observations[0]?.effectiveReads.count).toBeGreaterThan(0);
				expect(observations[0]?.presentedReads.count).toBeGreaterThan(
					observations[0]?.presentedAtRead ?? 0,
				);
			} else {
				expect(observations).toHaveLength(1);
			}
		}
		// Positive control: matching subjects throughout, and the before
		// decision (read/comment allowed with no membership and no
		// presented assignment) depends on the effective assignment. Both
		// observations seal (nonzero read deltas), unlike a mismatch.
		const matching = makeLab("never");
		await expect(matching.lab.asOwner.previewCommand?.(grantInvitee)).resolves.toMatchObject({
			ok: true,
			before: { role: null, allowed: viewerAllowed },
			after: { role: "viewer", allowed: viewerAllowed },
		});
		expect(matching.observations).toHaveLength(2);
		for (const probe of matching.observations) {
			expect(probe.effectiveReads.count).toBeGreaterThan(0);
			expect(probe.presentedReads.count).toBeGreaterThan(probe.presentedAtRead);
		}
		// The decision control above alone would not distinguish the
		// preview's OWN substitution from `bindPrincipal`'s: `bindPrincipal`
		// (under both `decisions` and the binding-usability check)
		// substitutes the inherited principal itself, so it would produce
		// the same allowed vectors and usability bits even if the preview
		// selected the presented principal. This variant isolates the
		// preview's selection through EVIDENCE instead: the presented
		// evidence is steady, the effective subjects match, both bindings
		// are usable, and the Core decisions are identical on either
		// selection (the same assignment and live ends; the fact value is
		// not a policy condition) — but the effective fact's evidence
		// value changes between opening and closing. Only the principal
		// the preview itself selects feeds the evidence token, so a
		// preview that selected the presented principal would compare
		// steady-to-steady and succeed; substituting the effective one
		// compares changed evidence and conflicts.
		const changed = makeLab("never", "changed");
		await expect(changed.lab.asOwner.previewCommand?.(grantInvitee)).resolves.toEqual(conflict);
		expect(changed.observations).toHaveLength(2);
	});

	test("preview evidence preserves an own enumerable __proto__ fact extension: steady string and plain-object values succeed, a changed string conflicts", async () => {
		const protoFact = (value: unknown): TransactionalAuthorizationFact => {
			const fact: Record<string, unknown> = {
				type: "test.fact",
				tenantId,
				subject: invitee,
				values: { k: "a" },
			};
			Object.defineProperty(fact, "__proto__", {
				enumerable: true,
				configurable: true,
				writable: true,
				value,
			});
			return fact as unknown as TransactionalAuthorizationFact;
		};
		const withProto = (opening: unknown, closing: unknown) =>
			setup({
				identityOverride: (subject, count) =>
					subject.id === "invitee"
						? { authorizationFacts: [protoFact(count > 2 ? closing : opening)] }
						: undefined,
			});
		const okViewer = { ok: true, after: { role: "viewer", allowed: viewerAllowed } };
		// A steady string extension under `__proto__` is ordinary evidence,
		// not a prototype to install or a key to drop.
		await expect(
			withProto("steady", "steady").asOwner.previewCommand?.(grantInvitee),
		).resolves.toMatchObject(okViewer);
		// A steady plain-object extension value likewise encodes (it must
		// not become the evidence copy's prototype).
		await expect(
			withProto({ nested: "x" }, { nested: "x" }).asOwner.previewCommand?.(grantInvitee),
		).resolves.toMatchObject(okViewer);
		// And it stays evidence: changing it between observations conflicts.
		await expect(
			withProto("steady", "changed").asOwner.previewCommand?.(grantInvitee),
		).resolves.toEqual(conflict);
	});
});
