import type { ApplyMutationRequest } from "@rolebook/sharing";
import { type SharingAdapterContractSubject, sharingAdapterContractSubjects } from "../fixtures.js";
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
	tenantB,
	truthy,
	viewer,
} from "../support.js";

/* Audit history: the adapter's newest-first audit pages and the module's inspecting read. */

const SECOND = 1_000;
const DAY = 24 * 60 * 60 * SECOND;

/** Run `operation` and require it to reject with an error of the given name and stable code. */
async function rejectsWithCode(
	operation: () => Promise<unknown>,
	name: string,
	code: string,
	message: string,
): Promise<void> {
	let caught: unknown;
	try {
		await operation();
	} catch (error) {
		caught = error;
	}
	equal(caught instanceof RangeError && caught.name, name, `${message} must throw ${name}`);
	equal((caught as { readonly code?: unknown }).code, code, `${message} must carry ${code}`);
}

/**
 * Write one mutation of `project_1` straight through the adapter with an explicit event ID, so the
 * contract, not the fixture's ID generator, decides how two same-instant events compare.
 */
async function writeDirect(
	test: Awaited<ReturnType<typeof fixture>>,
	id: string,
	mutation: ApplyMutationRequest["mutation"] & { readonly subject: SharingAdapterContractSubject },
	action: "member.granted" | "member.role_changed",
): Promise<void> {
	const state = await test.adapter.readAccess({
		tenantId: tenantA,
		resourceId: project.id,
		requiredEligibleSubjects: [owner],
	});
	truthy(state, "the audited resource must be readable");
	const idempotencyKey = id.replace(/^audit-/, "");
	const written = await test.adapter.applyMutation({
		tenantId: tenantA,
		resourceId: project.id,
		expectedResourceVersion: state.resourceVersion,
		expectedSharingRevision: state.sharingRevision,
		actor: owner,
		requiredEligibleSubjects: [owner, mutation.subject],
		requiredAuthorizationFacts: [],
		mutation,
		audit: {
			id,
			tenantId: tenantA,
			resourceType: project.type,
			resourceId: project.id,
			actor: owner,
			subject: mutation.subject,
			action,
			occurredAt: test.now(),
			idempotencyKey,
		},
		idempotencyKey,
		idempotencyFingerprint: idempotencyKey,
	});
	equal(written.status, "applied", `the direct ${idempotencyKey} must apply`);
}

/** The first tied pair: `TIE_LATER_ID` sorts after `TIE_EARLIER_ID` but is written first. */
const TIE_LATER_ID = "audit-tie-b";
const TIE_EARLIER_ID = "audit-tie-a";
/** The second tied pair, written the other way round: the earlier-sorting ID first. */
const SECOND_TIE_EARLIER_ID = "audit-tie-c";
const SECOND_TIE_LATER_ID = "audit-tie-d";

/**
 * Nine audited mutations on `project_1`, the clock advanced between instants. Four go through
 * the owner; then two tied pairs follow, each written at its own instant directly through the
 * adapter: `audit-tie-b` then `audit-tie-a`, and later `audit-tie-c` then `audit-tie-d`; then an
 * invitation. Newest first by `(occurredAt, id)` each pair must list with the larger ID first
 * (`audit-tie-d`, `audit-tie-c`, then `audit-tie-b`, `audit-tie-a`). The pairs are written in
 * opposite orders, so an adapter without an event-ID tie-break fails whichever physical order it
 * returns, and with `limit: 2` a page boundary falls inside each pair. Returns the idempotency keys.
 */
async function auditedMutations(
	test: Awaited<ReturnType<typeof fixture>>,
): Promise<readonly string[]> {
	const ownerTenant = tenant(test.sharing, owner);
	const advance = () => test.setNow(new Date(test.now().getTime() + SECOND));
	const run = async (idempotencyKey: string, command: Readonly<Record<string, unknown>>) => {
		advance();
		const result = await ownerTenant.execute({
			...command,
			resource: project,
			idempotencyKey,
		} as Parameters<typeof ownerTenant.execute>[0]);
		equal(result.code, "APPLIED", `the owner's ${idempotencyKey} must apply`);
	};
	await run("grant-editor", { kind: "grantRole", subject: editor, role: "editor" });
	await run("grant-viewer", { kind: "grantRole", subject: viewer, role: "viewer" });
	await run("change-viewer", { kind: "changeRole", subject: viewer, role: "editor" });
	await run("revoke-editor", { kind: "revokeMember", subject: editor });
	advance();
	await writeDirect(
		test,
		TIE_LATER_ID,
		{ kind: "grantRole", subject: editor, role: "viewer" },
		"member.granted",
	);
	await writeDirect(
		test,
		TIE_EARLIER_ID,
		{ kind: "changeRole", subject: viewer, role: "viewer" },
		"member.role_changed",
	);
	advance();
	await writeDirect(
		test,
		SECOND_TIE_EARLIER_ID,
		{ kind: "changeRole", subject: editor, role: "editor" },
		"member.role_changed",
	);
	await writeDirect(
		test,
		SECOND_TIE_LATER_ID,
		{ kind: "changeRole", subject: viewer, role: "editor" },
		"member.role_changed",
	);
	await run("invite", {
		kind: "issueInvitation",
		recipient: { type: "subject", subject: invitee },
		role: "viewer",
		expiresAt: new Date(test.now().getTime() + DAY),
	});
	return [
		"grant-editor",
		"grant-viewer",
		"change-viewer",
		"revoke-editor",
		"tie-b",
		"tie-a",
		"tie-c",
		"tie-d",
		"invite",
	];
}

export const pagesAuditHistory: ContractCaseDefinition = {
	name: "pages audit history newest first with an opaque adapter cursor",
	async run(factory) {
		const test = await fixture(factory);
		await test.seed();
		const expected = await auditedMutations(test);
		const page = (cursor?: string) =>
			auditPage(test.adapter, {
				tenantId: tenantA,
				resourceId: project.id,
				limit: 2,
				...(cursor === undefined ? {} : { cursor }),
			});
		// Nine mutations, plus `resource.initialized` when the adapter writes one: five pages.
		const pages = [await page()];
		for (let index = 1; index < 5; index += 1) {
			const previous = pages[index - 1];
			truthy(previous?.nextCursor, `audit page ${index} must carry a continuation cursor`);
			equal(previous.exhausted, false, `audit page ${index} must not be exhausted`);
			pages.push(await page(previous.nextCursor));
		}
		equal(pages[4]?.exhausted, true, "the fifth audit page must be exhausted");
		const events = pages.flatMap((current) => current.events);
		truthy(newestFirst(events), "audit events must be ordered by (occurredAt, id) descending");
		const ids = events.map((event) => event.id);
		for (const [later, earlier] of [
			[TIE_LATER_ID, TIE_EARLIER_ID],
			[SECOND_TIE_LATER_ID, SECOND_TIE_EARLIER_ID],
		] as const) {
			equal(
				ids.indexOf(earlier),
				ids.indexOf(later) + 1,
				`a same-instant pair must list ${later} directly before ${earlier}, by event ID descending whatever order it was written in`,
			);
		}
		equal(
			pages[0]?.events[1]?.id,
			SECOND_TIE_LATER_ID,
			"the first page must end inside the later same-instant pair",
		);
		equal(
			pages[1]?.events[1]?.id,
			TIE_LATER_ID,
			"the second page must end inside the earlier same-instant pair",
		);
		// The module's events take the fixture's IDs, so only their set is fixed here; their order
		// is the one checked above.
		const walked = auditKeys(mutationEvents(events));
		equal(
			[...walked].sort().join(","),
			[...expected].sort().join(","),
			"the pages must walk every mutation exactly once, with no gap",
		);
		equal(
			new Set(events.map((event) => event.id)).size,
			events.length,
			"no audit event may appear on two pages, even within one instant",
		);
		for (const event of events) {
			equal(event.tenantId, tenantA, "an audit event must keep its tenant");
			equal(event.resourceId, project.id, "an audit event must keep its resource");
		}
		equal(
			[...auditKeys(mutationEvents(await test.readAudits()))].sort().join(","),
			[...walked].sort().join(","),
			"the pages must hold exactly the recorded audit events",
		);

		const cursor = pages[0]?.nextCursor;
		truthy(cursor, "the first audit page must carry a cursor");
		await rejectsWithInvalidCursor(
			() =>
				auditPage(test.adapter, {
					tenantId: tenantB,
					resourceId: project.id,
					limit: 2,
					cursor,
				}),
			"an audit cursor must not open in another tenant",
		);
		for (const malformed of ["", "c".repeat(513), 42, JSON.stringify({ at: 0, id: "x" })]) {
			const label = typeof malformed === "string" ? `${malformed.length}-character` : "numeric";
			await rejectsWithInvalidCursor(
				() =>
					auditPage(test.adapter, {
						tenantId: tenantA,
						resourceId: project.id,
						limit: 2,
						cursor: malformed as never,
					}),
				`audit listing must reject a malformed ${label} cursor`,
			);
		}
		for (const limit of [0, 101]) {
			let caught: unknown;
			try {
				await auditPage(test.adapter, { tenantId: tenantA, resourceId: project.id, limit });
			} catch (error) {
				caught = error;
			}
			truthy(caught instanceof RangeError, `audit listing must reject limit ${limit}`);
		}
	},
};

export const readsAuditHistoryForInspectors: ContractCaseDefinition = {
	name: "reads audit history for an inspecting actor only",
	async run(factory) {
		const test = await fixture(factory);
		await test.seed();
		await test.seed("project_2");
		const expected = await auditedMutations(test);
		const ownerTenant = tenant(test.sharing, owner);

		const history = await ownerTenant.auditHistory({ resource: project, limit: 100 });
		truthy(history.ok, "the owner must be able to read the audit history");
		equal(history.code, "LISTED", "an audit history must report LISTED");
		equal(history.page.resource.id, project.id, "the history must name the resource");
		equal(history.page.exhausted, true, "a history within the limit must be exhausted");
		equal(history.page.nextCursor, undefined, "an exhausted history must carry no cursor");
		const events = mutationEvents(history.page.events);
		const adapterEvents = mutationEvents(
			(
				await auditPage(test.adapter, {
					tenantId: tenantA,
					resourceId: project.id,
					limit: 100,
				})
			).events,
		);
		equal(
			events.map((event) => event.id).join(","),
			adapterEvents.map((event) => event.id).join(","),
			"the history must hold the adapter's events in its order",
		);
		equal(events.length, expected.length, "the history must hold every mutation");
		truthy(newestFirst(events), "the history must be ordered by (occurredAt, id) descending");
		for (const event of history.page.events) {
			equal(
				Object.hasOwn(event, "idempotencyKey"),
				false,
				"a history event must carry no idempotency key at all",
			);
		}

		for (const [actor, resource, message] of [
			[editor, project, "a member who may not inspect"],
			[sharingAdapterContractSubjects.outsider, project, "an outsider"],
			[owner, { ...project, id: "project_missing" }, "a missing resource"],
		] as const) {
			const denied = await tenant(test.sharing, actor).auditHistory({ resource, limit: 10 });
			equal(denied.ok, false, `${message} must not read the history`);
			equal(denied.code, "NOT_FOUND_OR_DENIED", `${message} must get the uniform denial`);
		}

		await rejectsWithCode(
			() => ownerTenant.auditHistory({ resource: project, limit: 0 }),
			"AuditHistoryError",
			"INVALID_LIMIT",
			"a zero limit",
		);
		await rejectsWithCode(
			() => ownerTenant.auditHistory({ resource: { type: "folder", id: project.id }, limit: 10 }),
			"AuditHistoryError",
			"UNKNOWN_RESOURCE_TYPE",
			"an unknown resource type",
		);
		const listingCursor = (
			await ownerTenant.listAccessible({ type: "project", action: "read", limit: 1 })
		).nextCursor;
		truthy(listingCursor, "the owner's listing must carry a cursor");
		await rejectsWithCode(
			() => ownerTenant.auditHistory({ resource: project, limit: 10, cursor: listingCursor }),
			"InvalidCursorError",
			"INVALID_CURSOR",
			"a listing cursor used as an audit cursor",
		);
		const first = await ownerTenant.auditHistory({ resource: project, limit: 1 });
		truthy(first.ok && first.page.nextCursor, "a partial history must carry a cursor");
		const cursor = first.page.nextCursor;
		await rejectsWithCode(
			() => tenant(test.sharing, editor).auditHistory({ resource: project, limit: 10, cursor }),
			"InvalidCursorError",
			"INVALID_CURSOR",
			"a cursor issued to the owner and used by another actor",
		);
		const second = await ownerTenant.auditHistory({ resource: project, limit: 1, cursor });
		truthy(second.ok, "the owner must continue the history with its cursor");
		equal(
			second.page.events[0]?.id,
			history.page.events[1]?.id,
			"the cursor must continue after the first event",
		);
	},
};

export const isolatesAuditHistory: ContractCaseDefinition = {
	name: "keeps audit history to its own tenant and resource",
	async run(factory) {
		const test = await fixture(factory);
		await test.seed();
		await test.seed("project_2");
		const ownerTenant = tenant(test.sharing, owner);
		for (const [resourceId, subject, idempotencyKey] of [
			[project.id, editor, "isolated-own-editor"],
			["project_2", editor, "isolated-sibling-editor"],
			[project.id, viewer, "isolated-own-viewer"],
			["project_2", viewer, "isolated-sibling-viewer"],
		] as const) {
			test.setNow(new Date(test.now().getTime() + SECOND));
			equal(
				(
					await ownerTenant.execute({
						kind: "grantRole",
						resource: { ...project, id: resourceId },
						subject,
						role: "viewer",
						idempotencyKey,
					})
				).code,
				"APPLIED",
				`the owner's ${idempotencyKey} must apply`,
			);
		}
		// The same resource ID in the second tenant holds events of its own. Its principals are
		// ineligible there, so the event is written through the adapter, fenced by no subject.
		const otherKey = "isolated-other-tenant";
		if (test.seedInTenant) {
			await test.seedInTenant(tenantB, project.id);
			const other = await test.adapter.readAccess({
				tenantId: tenantB,
				resourceId: project.id,
				requiredEligibleSubjects: [],
			});
			truthy(other, "the resource seeded in the second tenant must be readable");
			const written = await test.adapter.applyMutation({
				tenantId: tenantB,
				resourceId: project.id,
				expectedResourceVersion: other.resourceVersion,
				expectedSharingRevision: other.sharingRevision,
				actor: owner,
				requiredEligibleSubjects: [],
				requiredAuthorizationFacts: [],
				mutation: { kind: "grantRole", subject: editor, role: "viewer" },
				audit: {
					id: `audit-${otherKey}`,
					tenantId: tenantB,
					resourceType: project.type,
					resourceId: project.id,
					actor: owner,
					subject: editor,
					action: "member.granted",
					occurredAt: test.now(),
					idempotencyKey: otherKey,
				},
				idempotencyKey: otherKey,
				idempotencyFingerprint: otherKey,
			});
			equal(written.status, "applied", "the second tenant's grant must apply");
		}
		const listing = await auditPage(test.adapter, {
			tenantId: tenantA,
			resourceId: project.id,
			limit: 100,
		});
		equal(listing.exhausted, true, "a listing within the limit must be exhausted");
		for (const event of listing.events) {
			equal(event.tenantId, tenantA, "a listing must hold only its own tenant's events");
			equal(event.resourceId, project.id, "a listing must hold only its own resource's events");
		}
		equal(
			[...auditKeys(mutationEvents(listing.events))].sort().join(","),
			"isolated-own-editor,isolated-own-viewer",
			"a listing must hold exactly its own resource's mutations",
		);
		const first = await auditPage(test.adapter, {
			tenantId: tenantA,
			resourceId: project.id,
			limit: 1,
		});
		const cursor = first.nextCursor;
		truthy(cursor, "a partial listing must carry a cursor");
		for (const [tenantId, resourceId, message] of [
			[tenantA, "project_2", "an audit cursor must not open for another resource"],
			[tenantB, project.id, "an audit cursor must not open for the same ID in another tenant"],
		] as const) {
			await rejectsWithInvalidCursor(
				() => auditPage(test.adapter, { tenantId, resourceId, limit: 1, cursor }),
				message,
			);
		}
	},
};
