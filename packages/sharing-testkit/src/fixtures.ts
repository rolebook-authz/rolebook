import type {
	ResourceSharing,
	SharingAdapter,
	SharingAuditEvent,
	SharingResourceConfigurations,
} from "@rolebook/sharing";

type Awaitable<T> = T | Promise<T>;

export interface SharingAdapterContractSubject {
	readonly type: string;
	readonly id: string;
	readonly attributes?: Readonly<Record<string, unknown>>;
}

export interface SharingAdapterContractMembership {
	readonly subject: SharingAdapterContractSubject;
	readonly role: "editor" | "viewer";
	/** When set, the seeded membership expires at this instant; `seed` must store it. */
	readonly expiresAt?: Date;
}

/**
 * A test-only fixture for a concrete adapter. The caller must construct Sharing with the
 * canonical policy documented below, make owner/editor/viewer/invitee eligible in tenant_a,
 * leave outsider and every principal in tenant_b ineligible, and keep tenant assignments empty.
 * Its identity adapter must resolve each contract subject with the `attributes.email` exported
 * for it and match an email invitation recipient by that address, and the storage adapter's
 * invitation-recipient fence must verify an email recipient against the same identity: the
 * contract accepts an email invitation as `invitee` and refuses it, at the module and at the
 * adapter, for every other subject.
 *
 * The fixture must inject ONE clock into both the storage adapter and `createSharing`, starting at
 * `2025-01-01T00:00:00.000Z`, and `setNow` must move that shared clock. The expiring-membership and
 * access-description cases advance it past a membership's or an invitation's expiry and require
 * every adapter read, and the module, to agree that it has passed.
 */
export interface SharingAdapterContractFixture {
	readonly sharing: ResourceSharing<SharingResourceConfigurations>;
	readonly adapter: SharingAdapter;
	readAudits(): Awaitable<
		readonly Pick<SharingAuditEvent, "action" | "idempotencyKey" | "invitationId">[]
	>;
	now(): Date;
	setNow(value: Date): void;
	/**
	 * Seed a private `project` with `id` (default `project_1`) in `tenant_a`, owned by `owner`, with
	 * these ordinary memberships, each carrying its `expiresAt` when one is given.
	 */
	seed(id?: string, memberships?: readonly SharingAdapterContractMembership[]): Awaitable<void>;
	/**
	 * Seed a private `project` with `id` in `tenantId`, owned by `owner`, with no memberships, as
	 * `seed` does for `tenant_a`. The audit isolation case seeds `project_1` in `tenant_b` with it
	 * and writes one event there directly through `applyMutation` (fenced by no subject), so an
	 * audit listing that drops its tenant predicate is caught. Every fixture should supply it; the
	 * case skips only the second tenant without it. The optional owner inventory contract requires it.
	 */
	seedInTenant?(tenantId: string, id: string): Awaitable<void>;
	/**
	 * Drop the subject from the authoritative tenant-eligibility state backing BOTH the identity
	 * adapter and the storage adapter's `requiredEligibleSubjects` fence. The contract calls it
	 * between a completed read and a mutation to reproduce the exact window the fence closes, so a
	 * fixture must not satisfy it by reconfiguring only the identity preflight.
	 */
	revokeTenantEligibility(subject: SharingAdapterContractSubject): Awaitable<void>;
	/**
	 * From now on, make the storage adapter's eligibility fence and, when one is configured, its
	 * authorization-fact revalidation resolve to the string `"false"` instead of a boolean. The
	 * contract then requires every read, mutation and lifecycle path to fail closed: a fence result
	 * is accepted only when it is literally `true`. The fixture must change the callbacks the
	 * already-created adapter uses, not build a second adapter over empty storage.
	 */
	useNonBooleanFences(): Awaitable<void>;
	/**
	 * From now on, make ONLY the storage adapter's authorization-fact revalidation resolve to the
	 * string `"false"`, while its eligibility fence keeps answering honestly. The contract uses it
	 * to prove that a mutation carrying `requiredAuthorizationFacts` is judged by the fact
	 * revalidation itself, not merely by the eligibility fence, and that only a literal `true`
	 * passes it: an adapter that drops the facts would clear the honest eligibility fence and
	 * apply. Change the callback the already-created adapter holds, as for `useNonBooleanFences`.
	 * Every fixture must supply it: the contract runs these assertions unconditionally, because
	 * an adapter that discards every fact would otherwise pass the whole suite.
	 */
	useNonBooleanFactRevalidation(): Awaitable<void>;
	/**
	 * Delete the application's own row for `resourceId` inside the adapter's lifecycle
	 * transaction, which is passed through untyped. Only adapters with a lifecycle transaction
	 * seam that verifies the application row is gone need it; the contract uses it to prove the
	 * seam applies a delete while the fence answers `true` before proving the fence refusal.
	 */
	deleteApplicationResource?(resourceId: string, transaction: unknown): Awaitable<void>;
	/**
	 * Every row of every table the fixture's database holds, as one string that changes when any
	 * row is added, removed or changed. The lookup cases compare it before and after each
	 * `lookupExecution` and `lookupMutationIdempotency` call, which must write nothing at all. A
	 * fixture without a database it can enumerate omits it; the first-party SQL fixtures supply it.
	 */
	storeSnapshot?(): Awaitable<string>;
	/**
	 * Make the subject eligible in `tenantId` in the state backing both the identity adapter and the
	 * storage adapter's fence: the inverse of `revokeTenantEligibility`. Needed with
	 * `moveApplicationResource`, since a move requires its owner to be eligible at the destination.
	 */
	grantTenantEligibility?(
		tenantId: string,
		subject: SharingAdapterContractSubject,
	): Awaitable<void>;
	/**
	 * Inside the adapter's lifecycle transaction, passed through untyped: move the application's
	 * row for `resourceId` from `tenant_a` to `toTenantId` with `resultingResourceVersion`, so the
	 * adapter's `resourceMovedInTransaction` can apply. Only adapters with that seam need it; the
	 * lookup cases use it, after `grantTenantEligibility(toTenantId, owner)`, to clear a source key
	 * by a real move.
	 */
	moveApplicationResource?(input: {
		readonly resourceId: string;
		readonly toTenantId: string;
		readonly resultingResourceVersion: string;
		readonly transaction: unknown;
	}): Awaitable<"applied" | "conflict">;
}

export interface SharingAdapterContractFactory {
	create(): Awaitable<SharingAdapterContractFixture>;
}

export interface SharingAdapterContractCase {
	readonly name: string;
	run(): Promise<void>;
}

export const sharingAdapterContractTenants = Object.freeze({
	primary: "tenant_a",
	secondary: "tenant_b",
});
export const sharingAdapterContractProject = Object.freeze({ type: "project", id: "project_1" });
export const sharingAdapterContractSubjects = Object.freeze({
	owner: Object.freeze({
		type: "user",
		id: "owner",
		attributes: Object.freeze({ email: "owner@example.test" }),
	}),
	editor: Object.freeze({
		type: "user",
		id: "editor",
		attributes: Object.freeze({ email: "editor@example.test" }),
	}),
	viewer: Object.freeze({
		type: "user",
		id: "viewer",
		attributes: Object.freeze({ email: "viewer@example.test" }),
	}),
	invitee: Object.freeze({
		type: "user",
		id: "invitee",
		attributes: Object.freeze({ email: "invitee@example.test" }),
	}),
	outsider: Object.freeze({
		type: "user",
		id: "outsider",
		attributes: Object.freeze({ email: "outsider@example.test" }),
	}),
	projectionUser: Object.freeze({
		type: "user",
		id: "shared_projection_id",
		attributes: Object.freeze({ email: "projection-user@example.test" }),
	}),
	projectionService: Object.freeze({
		type: "service",
		id: "shared_projection_id",
		attributes: Object.freeze({ email: "projection-service@example.test" }),
	}),
	projectionUnrelated: Object.freeze({
		type: "user",
		id: "unrelated_projection_id",
		attributes: Object.freeze({ email: "projection-unrelated@example.test" }),
	}),
});
