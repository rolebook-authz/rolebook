import type { SharingAdapter } from "@rolebook/sharing";
import type { SharingAdapterContractFixture, SharingAdapterContractSubject } from "../fixtures.js";
import {
	auditKeys,
	auditPage,
	type ContractCaseDefinition,
	editor,
	equal,
	fixture,
	invitee,
	mutationEvents,
	newestFirst,
	owner,
	project,
	rejectsWithInvalidCursor,
	tenant,
	tenantA,
	truthy,
	viewer,
} from "../support.js";

/* Audit history after a deletion and a re-creation under the same ID. */

const SECOND = 1_000;
const HOUR = 60 * 60 * SECOND;

/** The live snapshot's incarnation identifier, which every adapter must report. */
async function incarnationOf(test: SharingAdapterContractFixture): Promise<string> {
	const state = await test.adapter.readAccess({
		tenantId: tenantA,
		resourceId: project.id,
		requiredEligibleSubjects: [owner],
	});
	truthy(state, "the resource must be readable");
	const incarnationId = state.incarnationId;
	truthy(
		typeof incarnationId === "string" && incarnationId.length > 0,
		"a snapshot must carry a non-empty incarnationId",
	);
	return incarnationId;
}

/** Transfer ownership through the module, keeping the former owner as an editor. */
async function transfer(
	test: SharingAdapterContractFixture,
	from: SharingAdapterContractSubject,
	to: SharingAdapterContractSubject,
	idempotencyKey: string,
): Promise<void> {
	const result = await tenant(test.sharing, from).execute({
		kind: "transferOwnership",
		resource: project,
		to,
		formerOwnerRole: "editor",
		idempotencyKey,
	});
	equal(result.code, "APPLIED", `the transfer ${idempotencyKey} must apply`);
}

/** Write one first-incarnation grant directly, stamped an hour after the fixture's clock. */
async function writeFutureEvent(test: SharingAdapterContractFixture): Promise<void> {
	const state = await test.adapter.readAccess({
		tenantId: tenantA,
		resourceId: project.id,
		requiredEligibleSubjects: [owner],
	});
	truthy(state, "the resource must be readable");
	const idempotencyKey = "incarnation-future-grant";
	const written = await test.adapter.applyMutation({
		tenantId: tenantA,
		resourceId: project.id,
		expectedResourceVersion: state.resourceVersion,
		expectedSharingRevision: state.sharingRevision,
		actor: owner,
		requiredEligibleSubjects: [owner, invitee],
		requiredAuthorizationFacts: [],
		mutation: { kind: "grantRole", subject: invitee, role: "viewer" },
		audit: {
			id: `audit-${idempotencyKey}`,
			tenantId: tenantA,
			resourceType: project.type,
			resourceId: project.id,
			actor: owner,
			subject: invitee,
			action: "member.granted",
			occurredAt: new Date(test.now().getTime() + HOUR),
			idempotencyKey,
		},
		idempotencyKey,
		idempotencyFingerprint: idempotencyKey,
	});
	equal(written.status, "applied", "the future-stamped grant must apply");
}

/** The lifecycle transaction seam some adapters expose instead of a standalone delete. */
type LifecycleSeam = SharingAdapter & {
	withLifecycleTransaction?: <T>(operation: (transaction: never) => Promise<T>) => Promise<T>;
	resourceDeletedInTransaction?: (transaction: never, input: unknown) => Promise<unknown>;
};

/**
 * Delete `project_1` as the owner with a fresh idempotency key: through the standalone
 * `resourceDeleted`, or, when that answers `"unsupported"`, through the adapter's lifecycle seam
 * with the fixture's application delete. `false` means the adapter offers neither, so nothing can
 * be re-created under the ID.
 */
async function deleteProject(test: SharingAdapterContractFixture): Promise<boolean> {
	const request = {
		tenantId: tenantA,
		resourceId: project.id,
		actor: owner,
		idempotencyKey: "incarnation-delete",
		occurredAt: test.now(),
	};
	const standalone = await test.adapter.resourceDeleted(request);
	if (standalone !== "unsupported") {
		equal(standalone, "applied", "a standalone delete must apply");
		return true;
	}
	const seam = test.adapter as LifecycleSeam;
	const withTransaction = seam.withLifecycleTransaction;
	const deleteInTransaction = seam.resourceDeletedInTransaction;
	const deleteApplicationResource = test.deleteApplicationResource;
	if (!withTransaction || !deleteInTransaction || !deleteApplicationResource) return false;
	const state = await test.adapter.readAccess({
		tenantId: tenantA,
		resourceId: project.id,
		requiredEligibleSubjects: [owner],
	});
	truthy(state, "the resource must be readable before its deletion");
	equal(
		await withTransaction((transaction) =>
			deleteInTransaction(transaction, {
				...request,
				expectedResourceVersion: state.resourceVersion,
				expectedSharingRevision: state.sharingRevision,
				requiredEligibleSubjects: [owner],
				idempotencyFingerprint: request.idempotencyKey,
				async deleteResource(inner: unknown) {
					await deleteApplicationResource(project.id, inner);
					return "applied" as const;
				},
			}),
		),
		"applied",
		"a lifecycle delete must apply",
	);
	return true;
}

const INCARNATION_CASE = "lists audit history of the resource's current incarnation only";
let warnedSkipped = false;

/**
 * An adapter with neither a standalone delete nor a lifecycle seam cannot re-create the resource,
 * so the case ends after the first incarnation. Say so once rather than pass silently.
 */
function warnSkippedOnce(): void {
	if (warnedSkipped) return;
	warnedSkipped = true;
	console.warn(
		`sharing adapter contract "${INCARNATION_CASE}": the adapter answers resourceDeleted with "unsupported" and offers no lifecycle seam with deleteApplicationResource, so the re-creation part of the case did not run`,
	);
}

export const scopesAuditHistoryToIncarnation: ContractCaseDefinition = {
	name: INCARNATION_CASE,
	async run(factory) {
		const test = await fixture(factory);
		await test.seed();
		const ownerTenant = tenant(test.sharing, owner);
		const grant = async (
			subject: SharingAdapterContractSubject,
			role: "editor" | "viewer",
			key: string,
		) =>
			equal(
				(
					await ownerTenant.execute({
						kind: "grantRole",
						resource: project,
						subject,
						role,
						idempotencyKey: key,
					})
				).code,
				"APPLIED",
				`the owner's ${key} must apply`,
			);
		// Two mutations, so the first incarnation pages past `limit: 1` even for an adapter that
		// writes no `resource.initialized` event.
		test.setNow(new Date(test.now().getTime() + SECOND));
		await grant(editor, "editor", "incarnation-grant-editor");
		await grant(viewer, "viewer", "incarnation-grant-viewer");

		// Every snapshot names its incarnation, and a transfer of ownership keeps it.
		const first = await incarnationOf(test);
		await transfer(test, owner, editor, "incarnation-transfer-away");
		await transfer(test, editor, owner, "incarnation-transfer-back");
		equal(
			await incarnationOf(test),
			first,
			"a transfer of ownership must keep the resource's incarnation identifier",
		);

		// One first-incarnation event stamped an hour ahead, later than anything that follows, as a
		// skewed clock could write it: only an adapter that tells incarnations apart by identifier,
		// not by time, keeps it out of the re-created resource's history.
		await writeFutureEvent(test);
		const kept = (
			await auditPage(test.adapter, { tenantId: tenantA, resourceId: project.id, limit: 1 })
		).nextCursor;
		truthy(kept, "the first incarnation's history must page with a cursor");
		const sealed = await ownerTenant.auditHistory({ resource: project, limit: 1 });
		truthy(sealed.ok && sealed.page.nextCursor, "the owner's partial history must carry a cursor");
		const sealedCursor = sealed.page.nextCursor;

		test.setNow(new Date(test.now().getTime() + SECOND));
		if (!(await deleteProject(test))) {
			warnSkippedOnce();
			return;
		}
		// Re-created at the deletion's own instant, so no timestamp separates the incarnations.
		const recreatedAt = test.now().getTime();
		await test.seed();
		await grant(viewer, "viewer", "incarnation-regrant-viewer");
		const second = await incarnationOf(test);
		truthy(second !== first, "a re-created resource must carry a new incarnation identifier");
		for (const [label, read] of [
			[
				"listAuditEvents",
				() =>
					test.adapter.listAuditEvents({
						tenantId: tenantA,
						resourceId: project.id,
						limit: 100,
						incarnationId: first,
					}),
			],
			[
				"listPendingInvitations",
				() =>
					test.adapter.listPendingInvitations({
						tenantId: tenantA,
						resourceId: project.id,
						incarnationId: first,
					}),
			],
		] as const) {
			equal(
				await read(),
				undefined,
				`${label} must answer undefined for an incarnation that is no longer live`,
			);
		}

		const listing = await auditPage(test.adapter, {
			tenantId: tenantA,
			resourceId: project.id,
			limit: 100,
		});
		equal(listing.exhausted, true, "the current incarnation's history must fit one page");
		truthy(
			newestFirst(listing.events),
			"the history must be ordered by (occurredAt, id) descending",
		);
		for (const event of listing.events) {
			truthy(
				event.occurredAt.getTime() >= recreatedAt,
				`the history must not list ${event.action} from before the re-creation`,
			);
			truthy(
				event.action === "member.granted" || event.action === "resource.initialized",
				`the history must not list ${event.action} after a re-creation`,
			);
		}
		equal(
			auditKeys(mutationEvents(listing.events)).join(","),
			"incarnation-regrant-viewer",
			"the history must hold the re-created resource's grant and not the deleted one's",
		);
		await rejectsWithInvalidCursor(
			() =>
				auditPage(test.adapter, {
					tenantId: tenantA,
					resourceId: project.id,
					limit: 1,
					cursor: kept,
				}),
			"an audit cursor into a deleted incarnation must not open",
		);

		const named = await auditPage(test.adapter, {
			tenantId: tenantA,
			resourceId: project.id,
			limit: 100,
			incarnationId: second,
		});
		equal(
			named.events.map((event) => event.id).join(","),
			listing.events.map((event) => event.id).join(","),
			"a listing naming the live incarnation must list the same events",
		);

		const history = await ownerTenant.auditHistory({ resource: project, limit: 100 });
		truthy(history.ok, "the owner must read the re-created resource's history");
		equal(
			history.page.events.map((event) => event.id).join(","),
			listing.events.map((event) => event.id).join(","),
			"the module's history must list the adapter's current incarnation",
		);
		await rejectsWithInvalidCursor(
			() => ownerTenant.auditHistory({ resource: project, limit: 1, cursor: sealedCursor }),
			"a sealed audit cursor issued before the deletion must not open",
		);
	},
};
