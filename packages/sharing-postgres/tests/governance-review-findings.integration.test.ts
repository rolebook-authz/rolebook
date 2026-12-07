/**
 * PostgreSQL mirror of the SQLite ROLEBOOK-98 governance review regressions, end to end through
 * `GovernedSharing`:
 *
 * - a manager of a flat document's parent project never counts toward its grant or transfer
 *   quorum (PR #220);
 * - a deny-carrying role reaches a team only through the resource owner, and an owner bound by
 *   that deny lifts it by asking (PRs #220 and #222);
 * - a governed grant or change never commits an already-expired membership;
 * - a governed revoke cleans up an expired membership;
 * - a caller without the incarnation cannot tell a missing resource from a stale incarnation.
 *
 * Skips when ROLEBOOK_POSTGRES_TEST_URL is absent. This file does not print that URL.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { definePolicy, type PolicyCondition, type RolebookPolicy } from "@rolebook/core";
import { createGovernanceRequestId, type GovernanceCommand } from "@rolebook/sharing";
import { governanceMembershipWitnessId } from "@rolebook/sharing/internal/transaction-runtime";
import {
	carol,
	core,
	docuser,
	dora,
	eve,
	heir,
	lapsed,
	ops,
	owner,
	reviewFixture,
	viewer,
	type ReviewFixture,
} from "./governance-review-fixture.js";
import { postgresTestUrl } from "./postgres-gate.js";

type Ref = { readonly type: string; readonly id: string };
type Resource = { readonly type: string; readonly id: string; readonly incarnation: string };

/** Long enough for the approvals before it even under slow CI, short enough to wait out. */
const LAPSE_MS = 5_000;
const waitPast = (instant: number) =>
	new Promise((resolve) => setTimeout(resolve, Math.max(0, instant - Date.now()) + 500));

const open: ReviewFixture[] = [];
afterEach(async () => {
	for (const fixture of open.splice(0)) await fixture.close();
});
async function fixture(options?: { readonly policy?: RolebookPolicy }): Promise<ReviewFixture> {
	const url = postgresTestUrl;
	if (!url) throw new Error("postgres suite ran without a url");
	const created = await reviewFixture(url, options);
	open.push(created);
	return created;
}

const ids = (actor: Ref) => createGovernanceRequestId({ tenantId: "w", actor });

function grant(
	requestId: string,
	resource: Resource,
	target: Ref,
	role: string,
	expiresAt: number | null = null,
): GovernanceCommand {
	return {
		kind: "grantRole",
		requestId,
		resource,
		target,
		role,
		expiresAt,
		prior: { kind: "absent" },
	};
}

function membership(subject: Ref, role: string, expiresAt: number | null) {
	return {
		kind: "membership" as const,
		membershipId: governanceMembershipWitnessId(subject),
		role,
		expiresAt,
	};
}

const suite = postgresTestUrl ? describe : describe.skip;

suite("postgres governance review regressions", () => {
	test("a time-boxed approver can approve an equal term; an unbounded grant needs independent standing", async () => {
		const fx = await fixture();
		const p1 = { type: "project", id: "p1", incarnation: await fx.incarnation("project", "p1") };
		const end = Date.now() + 3600000;
		await fx.insertMember("project", "p1", lapsed, "manager", end);
		const permanent = ids(viewer);
		expect(await fx.projects(viewer).request(grant(permanent, p1, docuser, "viewer"))).toEqual({
			status: "PENDING",
		});
		expect(await fx.projects(lapsed).approve(permanent)).toEqual({ status: "UNKNOWN_REQUEST" });
		expect(await fx.decisions(permanent)).toEqual([]);
		const bounded = ids(viewer);
		expect(await fx.projects(viewer).request(grant(bounded, p1, docuser, "viewer", end))).toEqual({
			status: "PENDING",
		});
		expect(await fx.projects(lapsed).approve(bounded)).toEqual({ status: "PENDING" });
		expect(await fx.projects(viewer).apply(bounded)).toEqual({ status: "APPLIED" });
	});
	test("a parent-project manager never counts toward a flat document's grant or transfer quorum", async () => {
		const fx = await fixture();
		const d1: Resource = {
			type: "document",
			id: "d1",
			incarnation: await fx.incarnation("document", "d1"),
		};

		// Carol manages the parent project p1. The document is flat, so the direct check gives her
		// nothing on d1, and her approval is answered as for an unknown request and records nothing.
		const granted = ids(viewer);
		expect(await fx.documents(viewer).request(grant(granted, d1, docuser, "viewer"))).toEqual({
			status: "PENDING",
		});
		expect(await fx.documents(carol).approve(granted)).toEqual({ status: "UNKNOWN_REQUEST" });
		expect(await fx.documents(carol).reject(granted)).toEqual({ status: "UNKNOWN_REQUEST" });
		expect(await fx.decisions(granted)).toEqual([]);
		expect(await fx.documents(viewer).apply(granted)).toEqual({ status: "PENDING" });
		expect(await fx.member("document", "d1", docuser)).toBeUndefined();
		// A manager of the document itself is the quorum.
		expect(await fx.documents(dora).approve(granted)).toEqual({ status: "PENDING" });
		expect(await fx.documents(viewer).apply(granted)).toEqual({ status: "APPLIED" });
		expect(await fx.member("document", "d1", docuser)).toMatchObject({ role: "viewer" });

		const moved = ids(owner);
		expect(
			await fx.documents(owner).request({
				kind: "transferOwnership",
				requestId: moved,
				resource: d1,
				target: heir,
				formerOwner: { mode: "none" },
				prior: {
					kind: "ownership",
					owner,
					ownershipRevision: await fx.ownershipRevision("document", "d1"),
				},
			}),
		).toEqual({ status: "PENDING" });
		expect(await fx.documents(carol).approve(moved)).toEqual({ status: "UNKNOWN_REQUEST" });
		expect(await fx.decisions(moved)).toEqual([]);
		expect(await fx.documents(owner).apply(moved)).toEqual({ status: "PENDING" });
		expect(await fx.ownerOf("document", "d1")).toBe(owner.id);
		expect(await fx.documents(dora).approve(moved)).toEqual({ status: "PENDING" });
		expect(await fx.documents(owner).apply(moved)).toEqual({ status: "APPLIED" });
		expect(await fx.ownerOf("document", "d1")).toBe(heir.id);

		// On the project she manages, Carol's approval counts as usual.
		const p1: Resource = {
			type: "project",
			id: "p1",
			incarnation: await fx.incarnation("project", "p1"),
		};
		const onProject = ids(viewer);
		expect(await fx.projects(viewer).request(grant(onProject, p1, docuser, "viewer"))).toEqual({
			status: "PENDING",
		});
		expect(await fx.projects(carol).approve(onProject)).toEqual({ status: "PENDING" });
		expect(await fx.projects(viewer).apply(onProject)).toEqual({ status: "APPLIED" });
	}, 60_000);

	test("a deny-carrying role reaches a team only through its owner, who lifts a deny binding it by asking", async () => {
		const fx = await fixture();
		const p1: Resource = {
			type: "project",
			id: "p1",
			incarnation: await fx.incarnation("project", "p1"),
		};

		// The owner is not in ops: a manager's approval alone waits for the owner's.
		const toOps = ids(viewer);
		expect(await fx.projects(viewer).request(grant(toOps, p1, ops, "blocked"))).toEqual({
			status: "PENDING",
		});
		expect(await fx.projects(carol).approve(toOps)).toEqual({ status: "PENDING" });
		expect(await fx.projects(viewer).apply(toOps)).toEqual({ status: "PENDING" });
		expect(await fx.member("project", "p1", ops)).toBeUndefined();
		expect(await fx.outcomes(toOps)).toEqual([]);
		expect(await fx.projects(owner).approve(toOps)).toEqual({ status: "PENDING" });
		expect(await fx.projects(viewer).apply(toOps)).toEqual({ status: "APPLIED" });
		expect(await fx.member("project", "p1", ops)).toMatchObject({ role: "blocked" });

		// The owner is in core: it can never count for that team, so someone else's request is refused.
		const toCore = ids(viewer);
		expect(await fx.projects(viewer).request(grant(toCore, p1, core, "blocked"))).toEqual({
			status: "PENDING",
		});
		expect(await fx.projects(carol).approve(toCore)).toEqual({ status: "PENDING" });
		expect(await fx.projects(owner).approve(toCore)).toEqual({ status: "UNKNOWN_REQUEST" });
		expect(await fx.projects(viewer).apply(toCore)).toEqual({ status: "REFUSED" });
		expect(await fx.requestRow(toCore)).toEqual([
			{ status: "refused", refusal_code: "NOT_GRANTED" },
		]);
		expect(await fx.member("project", "p1", core)).toBeUndefined();

		// The owner's own request for its own team is its part.
		const ownCore = ids(owner);
		expect(await fx.projects(owner).request(grant(ownCore, p1, core, "blocked"))).toEqual({
			status: "PENDING",
		});
		expect(await fx.projects(carol).approve(ownCore)).toEqual({ status: "PENDING" });
		expect(await fx.projects(owner).apply(ownCore)).toEqual({ status: "APPLIED" });
		expect(await fx.member("project", "p1", core)).toMatchObject({ role: "blocked" });

		// That deny now binds the owner through core. Nobody else lifts it for the owner...
		const revokeCore = (requestId: string): GovernanceCommand => ({
			kind: "revokeMember",
			requestId,
			resource: p1,
			target: core,
			prior: membership(core, "blocked", null),
		});
		const othersLift = ids(viewer);
		expect(await fx.projects(viewer).request(revokeCore(othersLift))).toEqual({
			status: "PENDING",
		});
		expect(await fx.projects(carol).approve(othersLift)).toEqual({ status: "PENDING" });
		expect(await fx.projects(owner).approve(othersLift)).toEqual({ status: "UNKNOWN_REQUEST" });
		expect(await fx.projects(viewer).apply(othersLift)).toEqual({ status: "REFUSED" });
		expect(await fx.requestRow(othersLift)).toEqual([
			{ status: "refused", refusal_code: "EXPLICIT_DENY" },
		]);
		expect(await fx.member("project", "p1", core)).toMatchObject({ role: "blocked" });
		// ...and the owner's own request, with a manager's approval, lifts it.
		const ownLift = ids(owner);
		expect(await fx.projects(owner).request(revokeCore(ownLift))).toEqual({ status: "PENDING" });
		expect(await fx.projects(carol).approve(ownLift)).toEqual({ status: "PENDING" });
		expect(await fx.projects(owner).apply(ownLift)).toEqual({ status: "APPLIED" });
		expect(await fx.member("project", "p1", core)).toBeUndefined();
	}, 60_000);

	test("expired memberships: no governed grant or change commits one, and a governed revoke cleans one up", async () => {
		const fx = await fixture();
		const p1: Resource = {
			type: "project",
			id: "p1",
			incarnation: await fx.incarnation("project", "p1"),
		};

		// An expiry that is not in the future is refused at request time, and nothing is stored.
		const past = ids(viewer);
		expect(
			await fx.projects(viewer).request(grant(past, p1, docuser, "viewer", Date.now() - 1_000)),
		).toEqual({ status: "REFUSED" });
		expect(await fx.requestRow(past)).toEqual([]);

		// Seed a permanent member for the role change, and an already-expired one to clean up.
		const permanent = ids(viewer);
		expect(await fx.projects(viewer).request(grant(permanent, p1, heir, "viewer"))).toEqual({
			status: "PENDING",
		});
		expect(await fx.projects(carol).approve(permanent)).toEqual({ status: "PENDING" });
		expect(await fx.projects(viewer).apply(permanent)).toEqual({ status: "APPLIED" });
		const ended = Date.now() - 5_000;
		await fx.insertMember("project", "p1", lapsed, "viewer", ended);
		const change = (requestId: string, expiresAt: number): GovernanceCommand => ({
			kind: "changeRole",
			requestId,
			resource: p1,
			target: heir,
			role: "manager",
			expiresAt,
			prior: membership(heir, "viewer", null),
		});
		expect(await fx.projects(viewer).request(change(ids(viewer), Date.now() - 1_000))).toEqual({
			status: "REFUSED",
		});

		// The expired row is the prior state a revoke names, past expiry and all.
		const cleanup = ids(viewer);
		expect(
			await fx.projects(viewer).request({
				kind: "revokeMember",
				requestId: cleanup,
				resource: p1,
				target: lapsed,
				prior: membership(lapsed, "viewer", ended),
			}),
		).toEqual({ status: "PENDING" });
		expect(await fx.projects(carol).approve(cleanup)).toEqual({ status: "PENDING" });
		expect(await fx.projects(viewer).apply(cleanup)).toEqual({ status: "APPLIED" });
		expect(await fx.member("project", "p1", lapsed)).toBeUndefined();
		expect(await fx.outcomes(cleanup)).toEqual([{ kind: "receipt" }]);

		// For a grant an expired row is no prior state: the grant replaces it.
		await fx.insertMember("project", "p1", docuser, "viewer", Date.now() - 1_000);
		const regrant = ids(viewer);
		expect(await fx.projects(viewer).request(grant(regrant, p1, docuser, "manager"))).toEqual({
			status: "PENDING",
		});
		expect(await fx.projects(carol).approve(regrant)).toEqual({ status: "PENDING" });
		expect(await fx.projects(viewer).apply(regrant)).toEqual({ status: "APPLIED" });
		expect(await fx.member("project", "p1", docuser)).toEqual({
			role: "manager",
			expires_at: null,
		});

		// Expiries that pass while the requests wait. The grant applied in time replays afterwards.
		const until = Date.now() + LAPSE_MS;
		const lapsingGrant = ids(viewer);
		expect(
			await fx.projects(viewer).request(grant(lapsingGrant, p1, eve, "viewer", until)),
		).toEqual({ status: "PENDING" });
		expect(await fx.projects(carol).approve(lapsingGrant)).toEqual({ status: "PENDING" });
		const lapsingChange = ids(viewer);
		expect(await fx.projects(viewer).request(change(lapsingChange, until))).toEqual({
			status: "PENDING",
		});
		expect(await fx.projects(carol).approve(lapsingChange)).toEqual({ status: "PENDING" });
		const inTime = ids(viewer);
		expect(await fx.projects(viewer).request(grant(inTime, p1, lapsed, "viewer", until))).toEqual({
			status: "PENDING",
		});
		expect(await fx.projects(carol).approve(inTime)).toEqual({ status: "PENDING" });
		expect(await fx.projects(viewer).apply(inTime)).toEqual({ status: "APPLIED" });
		await waitPast(until);

		expect(await fx.projects(viewer).apply(lapsingGrant)).toEqual({ status: "REFUSED" });
		expect(await fx.requestRow(lapsingGrant)).toEqual([
			{ status: "refused", refusal_code: "INVALID_REQUEST" },
		]);
		expect(await fx.outcomes(lapsingGrant)).toEqual([]);
		expect(await fx.member("project", "p1", eve)).toBeUndefined();
		expect(await fx.projects(viewer).apply(lapsingChange)).toEqual({ status: "REFUSED" });
		expect(await fx.member("project", "p1", heir)).toEqual({ role: "viewer", expires_at: null });
		expect(await fx.projects(viewer).apply(inTime)).toEqual({ status: "APPLIED" });
		expect(await fx.outcomes(inTime)).toEqual([{ kind: "receipt" }]);

		// The lapsed grant left an expired row: a revoke whose prior names it cleans it up.
		const lapsedRow = await fx.member("project", "p1", lapsed);
		expect(lapsedRow).toEqual({ role: "viewer", expires_at: until });
		const cleanupAgain = ids(viewer);
		expect(
			await fx.projects(viewer).request({
				kind: "revokeMember",
				requestId: cleanupAgain,
				resource: p1,
				target: lapsed,
				prior: membership(lapsed, "viewer", until),
			}),
		).toEqual({ status: "PENDING" });
		expect(await fx.projects(carol).approve(cleanupAgain)).toEqual({ status: "PENDING" });
		expect(await fx.projects(viewer).apply(cleanupAgain)).toEqual({ status: "APPLIED" });
		expect(await fx.member("project", "p1", lapsed)).toBeUndefined();
	}, 60_000);

	test("a caller without the incarnation cannot tell a missing resource from a stale one", async () => {
		const fx = await fixture();
		await fx.seedUninitializedProject("p-uninit");
		const live = await fx.incarnation("project", "p1");
		const verbs = async (resource: Resource) => {
			const requestId = ids(eve);
			return {
				request: await fx.projects(eve).request(grant(requestId, resource, docuser, "viewer")),
				// Both an unqualified account and a qualified manager of p1 deciding on the request.
				approve: await fx.projects(viewer).approve(requestId),
				reject: await fx.projects(viewer).reject(requestId),
				qualifiedApprove: await fx.projects(carol).approve(requestId),
				qualifiedReject: await fx.projects(carol).reject(requestId),
				decisions: await fx.decisions(requestId),
				otherApply: await fx.projects(viewer).apply(requestId),
				apply: await fx.projects(eve).apply(requestId),
				resolve: await fx.projects(eve).resolve(requestId),
				cancel: await fx.projects(eve).cancel(requestId),
				row: await fx.requestRow(requestId),
			};
		};
		const missing = await verbs({ type: "project", id: "p-missing", incarnation: "inc-guess" });
		const uninitialized = await verbs({
			type: "project",
			id: "p-uninit",
			incarnation: "inc-guess",
		});
		const stale = await verbs({ type: "project", id: "p1", incarnation: "inc-guess" });
		expect(missing).toEqual(stale);
		expect(uninitialized).toEqual(stale);
		expect(stale).toEqual({
			request: { status: "PENDING" },
			approve: { status: "UNKNOWN_REQUEST" },
			reject: { status: "UNKNOWN_REQUEST" },
			qualifiedApprove: { status: "UNKNOWN_REQUEST" },
			qualifiedReject: { status: "UNKNOWN_REQUEST" },
			decisions: [],
			otherApply: { status: "UNKNOWN_REQUEST" },
			apply: { status: "REFUSED" },
			resolve: { status: "REFUSED" },
			cancel: { status: "REFUSED" },
			row: [{ status: "refused", refusal_code: "INCARNATION_MISMATCH" }],
		});
		// The same on the flat document type.
		const missingDocument = ids(eve);
		expect(
			await fx
				.documents(eve)
				.request(
					grant(
						missingDocument,
						{ type: "document", id: "d-missing", incarnation: "inc-guess" },
						docuser,
						"viewer",
					),
				),
		).toEqual({ status: "PENDING" });
		expect(await fx.documents(viewer).approve(missingDocument)).toEqual({
			status: "UNKNOWN_REQUEST",
		});
		expect(await fx.documents(dora).approve(missingDocument)).toEqual({
			status: "UNKNOWN_REQUEST",
		});
		expect(await fx.documents(eve).apply(missingDocument)).toEqual({ status: "REFUSED" });

		// The live incarnation still works for a requester without authority and its approvers.
		const real = ids(eve);
		expect(
			await fx
				.projects(eve)
				.request(grant(real, { type: "project", id: "p1", incarnation: live }, docuser, "viewer")),
		).toEqual({ status: "PENDING" });
		expect(await fx.projects(viewer).approve(real)).toEqual({ status: "UNKNOWN_REQUEST" });
		expect(await fx.projects(eve).apply(real)).toEqual({ status: "PENDING" });
		expect(await fx.projects(carol).approve(real)).toEqual({ status: "PENDING" });
		expect(await fx.projects(eve).apply(real)).toEqual({ status: "APPLIED" });
		expect(await fx.member("project", "p1", docuser)).toMatchObject({ role: "viewer" });

		// Over the 4,096-row membership projection cap, a stale incarnation still refuses identically
		// to a missing resource without scanning the membership table, while the matching live
		// incarnation fails closed with UNAVAILABLE.
		await fx.seedManyMembers("project", "p1", 4_100);
		const overCapStale = await verbs({ type: "project", id: "p1", incarnation: "inc-guess" });
		expect(overCapStale).toEqual(missing);
		const staleApplyOnly = ids(eve);
		expect(
			await fx
				.projects(eve)
				.request(
					grant(
						staleApplyOnly,
						{ type: "project", id: "p1", incarnation: "inc-guess" },
						heir,
						"viewer",
					),
				),
		).toEqual({ status: "PENDING" });
		fx.queries.length = 0;
		expect(await fx.projects(eve).apply(staleApplyOnly)).toEqual({ status: "REFUSED" });
		expect(fx.queries.filter((sql) => sql.includes("project_rolebook_member"))).toEqual([]);
		const overCapLive = ids(eve);
		expect(
			await fx
				.projects(eve)
				.request(
					grant(overCapLive, { type: "project", id: "p1", incarnation: live }, heir, "viewer"),
				),
		).toEqual({ status: "PENDING" });
		expect(await fx.projects(carol).approve(overCapLive)).toEqual({ status: "UNAVAILABLE" });
		expect(await fx.projects(eve).apply(overCapLive)).toEqual({ status: "UNAVAILABLE" });
	}, 60_000);

	test("resource-dependent policy facts do not disclose existence at request time while session facts stay fail-closed", async () => {
		const policyWithManagerWhere = (where: PolicyCondition): RolebookPolicy =>
			definePolicy({
				resources: {
					project: {
						actions: ["read", "manage_members", "manage_invitations", "transfer_ownership"],
					},
					document: {
						parent: "project",
						actions: ["read", "manage_members", "manage_invitations", "transfer_ownership"],
					},
				},
				roles: {
					project_owner: {
						scope: "project",
						rules: [
							{ effect: "allow", permission: "project:read" },
							{ effect: "allow", permission: "project:manage_members" },
							{ effect: "allow", permission: "project:manage_invitations" },
							{ effect: "allow", permission: "project:transfer_ownership" },
						],
					},
					project_manager: {
						scope: "project",
						rules: [
							{ effect: "allow", permission: "project:read" },
							{ effect: "allow", permission: "project:manage_members", where },
							{ effect: "allow", permission: "project:manage_invitations" },
							{ effect: "allow", permission: "project:transfer_ownership" },
						],
					},
					project_viewer: {
						scope: "project",
						rules: [{ effect: "allow", permission: "project:read" }],
					},
					project_blocked: {
						scope: "project",
						rules: [{ effect: "deny", permission: "project:read" }],
					},
					document_owner: {
						scope: "document",
						rules: [
							{ effect: "allow", permission: "document:read" },
							{ effect: "allow", permission: "document:manage_members" },
							{ effect: "allow", permission: "document:manage_invitations" },
							{ effect: "allow", permission: "document:transfer_ownership" },
						],
					},
					document_manager: {
						scope: "document",
						rules: [
							{ effect: "allow", permission: "document:read" },
							{ effect: "allow", permission: "document:manage_members" },
							{ effect: "allow", permission: "document:manage_invitations" },
							{ effect: "allow", permission: "document:transfer_ownership" },
						],
					},
					document_viewer: {
						scope: "document",
						rules: [{ effect: "allow", permission: "document:read" }],
					},
				},
			});
		const resourceDependentPolicy = policyWithManagerWhere({
			all: [
				{ fact: "context.sharing.revision", operator: "exists", value: true },
				{ fact: "resource.visibility", operator: "equals", value: "private" },
			],
		});
		const fx = await fixture({ policy: resourceDependentPolicy });
		const live = await fx.incarnation("project", "p1");
		const probe = async (resource: Resource) => {
			const requestId = ids(eve);
			return {
				request: await fx.projects(eve).request(grant(requestId, resource, docuser, "viewer")),
				qualifiedApprove: await fx.projects(carol).approve(requestId),
				qualifiedReject: await fx.projects(carol).reject(requestId),
				decisions: await fx.decisions(requestId),
				apply: await fx.projects(eve).apply(requestId),
				row: await fx.requestRow(requestId),
			};
		};
		const missing = await probe({ type: "project", id: "p-missing", incarnation: "inc-guess" });
		const stale = await probe({ type: "project", id: "p1", incarnation: "inc-guess" });
		expect(missing).toEqual(stale);
		expect(stale).toEqual({
			request: { status: "PENDING" },
			qualifiedApprove: { status: "UNKNOWN_REQUEST" },
			qualifiedReject: { status: "UNKNOWN_REQUEST" },
			decisions: [],
			apply: { status: "REFUSED" },
			row: [{ status: "refused", refusal_code: "INCARNATION_MISMATCH" }],
		});
		// With the live incarnation, the resource-dependent condition is bound and evaluated at seal.
		const real = ids(eve);
		expect(
			await fx
				.projects(eve)
				.request(grant(real, { type: "project", id: "p1", incarnation: live }, docuser, "viewer")),
		).toEqual({ status: "PENDING" });
		expect(await fx.projects(carol).approve(real)).toEqual({ status: "PENDING" });
		expect(await fx.projects(eve).apply(real)).toEqual({ status: "APPLIED" });
		expect(await fx.member("project", "p1", docuser)).toMatchObject({ role: "viewer" });

		// A policy referencing a session fact still fails closed at request time on both paths.
		const sessionPolicy = policyWithManagerWhere({
			fact: "context.session.active",
			operator: "exists",
			value: true,
		});
		const sessionFx = await fixture({ policy: sessionPolicy });
		expect(
			await sessionFx
				.projects(eve)
				.request(
					grant(
						ids(eve),
						{ type: "project", id: "p1", incarnation: "inc-guess" },
						docuser,
						"viewer",
					),
				),
		).toEqual({ status: "UNAVAILABLE" });
		expect(
			await sessionFx
				.projects(eve)
				.request(
					grant(
						ids(eve),
						{ type: "project", id: "p-missing", incarnation: "inc-guess" },
						docuser,
						"viewer",
					),
				),
		).toEqual({ status: "UNAVAILABLE" });
	}, 60_000);
});
