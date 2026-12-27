/**
 * The inherited-access contract (`sharing.inheritance/1`) every adapter that serves inherited reads
 * must pass: a document inherits from its folder chain on an enrolled, activated tenant, and every
 * way that chain can be wrong fails closed.
 *
 * The suite drives only public Sharing APIs (`authorize`, `permissions`, `describeAccess`,
 * `listAccessible`, `listAccess`, `execute`). The factory owns storage: it builds Sharing over the
 * contract policy below with `inheritance: "ancestors"` on both types, enrolls and activates each
 * contract tenant through the public hierarchy control facade, places resources with its
 * `structure` commands, and exposes one raw-storage seam (`corruptParent`) for the fail-closed
 * cases, which no public API can produce.
 */
import type { SharingResourceConfigurations, VersionedResourceSharing } from "@rolebook/sharing";
import { defineSharing, HierarchyUnavailableError } from "@rolebook/sharing";

type Ref = { readonly type: string; readonly id: string };
interface CustomRoles {
	list(input: {
		readonly tenantId: string;
	}): Promise<{ readonly ok: boolean; readonly revision: string }>;
	define(input: {
		readonly tenantId: string;
		readonly resourceType: string;
		readonly name: string;
		readonly template: string;
		readonly rules: readonly { readonly effect: "allow" | "deny"; readonly permission: string }[];
		readonly expectedRevision: string;
		readonly actor: Ref;
	}): Promise<{ readonly ok: boolean }>;
}

/** Two tenants; `tenant_b` reuses `tenant_a`'s resource IDs so a tenant leak is visible. */
export const sharingInheritanceContractTenants = Object.freeze({
	primary: "tenant_a",
	secondary: "tenant_b",
	/** Prepared like the others (bootstrap row, identities) but never enrolled by the factory. */
	unenrolled: "tenant_c",
});

/**
 * Subjects the factory's complete local identity projection must hold, eligible in both tenants.
 * `operator` and `carol` carry the identity assignments
 * `sharingInheritanceContractIdentityAssignments` names; everyone else carries none.
 */
export const sharingInheritanceContractSubjects = Object.freeze({
	operator: Object.freeze({ type: "user", id: "operator" }),
	alice: Object.freeze({ type: "user", id: "alice" }),
	bob: Object.freeze({ type: "user", id: "bob" }),
	carol: Object.freeze({ type: "user", id: "carol" }),
});

/**
 * The root folder IDs the operator's structure authority is scoped to. Cases create `r1` and `r2`
 * in both enrolled tenants, and `r3` only where a case needs a root that exists in one tenant.
 */
export const sharingInheritanceContractRoots = Object.freeze(["r1", "r2", "r3"] as const);

const structural = ["read", "edit", "manage", "create", "add", "remove", "delete", "move"];

/** The contract policy: a recursive folder forest with documents, plus the bootstrap type. */
export const sharingInheritanceContractPolicy = Object.freeze({
	version: "inheritance-contract-v1",
	resources: {
		tenant_admin: {
			actions: ["root_create", "root_place", "enroll", "activate", "release", "repair"],
		},
		folder: { recursive: true, actions: structural },
		document: { parent: "folder", actions: ["read", "edit", "manage", "delete", "move"] },
	},
	roles: {
		tenant_operator: {
			scope: "tenant_admin",
			rules: [{ effect: "allow", permission: "tenant_admin:*" }],
		},
		structure_admin: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "folder:*" },
				{ effect: "allow", permission: "document:*" },
			],
		},
		folder_owner: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "folder:*" },
				{ effect: "allow", permission: "document:*" },
			],
		},
		folder_viewer: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "folder:read" },
				{ effect: "allow", permission: "document:read" },
			],
		},
		folder_editor: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "folder:read" },
				{ effect: "allow", permission: "document:read" },
				{ effect: "allow", permission: "document:edit" },
			],
		},
		document_owner: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:*" }],
		},
		document_viewer: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
		document_blocked: {
			scope: "document",
			rules: [{ effect: "deny", permission: "document:read" }],
		},
		folder_manage_blocked: {
			scope: "folder",
			rules: [{ effect: "deny", permission: "document:manage" }],
		},
		folder_read_blocked: {
			scope: "folder",
			rules: [{ effect: "deny", permission: "document:read" }],
		},
	},
} as const);

/**
 * The identity assignments the factory's local identity projection gives `subject` in every
 * contract tenant: `operator` holds the bootstrap role and structure rights on both roots; `carol`
 * holds structure rights on `r2`'s subtree only (so resources she creates are hers to own).
 */
export function sharingInheritanceContractIdentityAssignments(subject: Ref): readonly {
	readonly subject: Ref;
	readonly role: string;
	readonly scope: { readonly resource: Ref; readonly appliesTo: "self" | "descendants" };
}[] {
	const structure = (roots: readonly string[]) =>
		roots.flatMap((id) =>
			(["self", "descendants"] as const).map((appliesTo) => ({
				subject: { type: subject.type, id: subject.id },
				role: "structure_admin",
				scope: { resource: { type: "folder", id }, appliesTo },
			})),
		);
	if (subject.type === "user" && subject.id === "operator")
		return Object.freeze([
			{
				subject: { type: subject.type, id: subject.id },
				role: "tenant_operator",
				scope: { resource: { type: "tenant_admin", id: "admin" }, appliesTo: "self" as const },
			},
			...structure(sharingInheritanceContractRoots),
		]);
	if (subject.type === "user" && subject.id === "carol") return Object.freeze(structure(["r2"]));
	return Object.freeze([]);
}

/** Per-type Sharing configuration, without the adapter the factory supplies. */
export const sharingInheritanceContractResources = Object.freeze({
	folder: {
		memberRoles: {
			viewer: "folder_viewer",
			editor: "folder_editor",
			manage_blocked: "folder_manage_blocked",
			read_blocked: "folder_read_blocked",
		},
		ownershipRole: "folder_owner",
		actions: { read: "folder:read" },
		management: {
			members: "folder:manage",
			invitations: "folder:manage",
			ownership: "folder:manage",
		},
		inheritance: "ancestors" as const,
	},
	document: {
		memberRoles: { viewer: "document_viewer", blocked: "document_blocked" },
		ownershipRole: "document_owner",
		actions: { read: "document:read", edit: "document:edit" },
		management: {
			members: "document:manage",
			invitations: "document:manage",
			ownership: "document:manage",
		},
		inheritance: "ancestors" as const,
	},
});

/** The hierarchy command map: the bootstrap type `tenant_admin` with the row id `admin`. */
export const sharingInheritanceContractCommands = Object.freeze({
	bootstrap: {
		type: "tenant_admin",
		actions: {
			rootCreate: "tenant_admin:root_create",
			rootPlacement: "tenant_admin:root_place",
			enrollment: "tenant_admin:enroll",
			activation: "tenant_admin:activate",
			quarantineRelease: "tenant_admin:release",
			heightRepair: "tenant_admin:repair",
		},
	},
	types: {
		folder: {
			delete: "folder:delete",
			move: "folder:move",
			createChild: "folder:create",
			addChild: "folder:add",
			removeChild: "folder:remove",
		},
		document: { delete: "document:delete", move: "document:move" },
	},
});

export interface SharingInheritanceContractFixture {
	/** Versioned Sharing over the contract policy and resources, with inherited reads enabled. */
	readonly sharing: VersionedResourceSharing<SharingResourceConfigurations>;
	/**
	 * Create `resource` under `parent` (null: a root) in an enrolled, activated tenant, as
	 * `operator`, through the public hierarchy control facade's `structure.create`.
	 */
	create(tenantId: string, resource: Ref, parent: Ref | null): Promise<void>;
	/** Move `resource` under `parent`, as `operator`, through `structure.move`. */
	move(tenantId: string, resource: Ref, parent: Ref): Promise<void>;
	/**
	 * Raw storage corruption, never reachable through a public API: rewrite the stored parent of
	 * `resource` in the managed hierarchy to `parent`, which may not exist in this tenant. The
	 * factory bypasses its own storage constraints (foreign keys, triggers) to do it.
	 */
	corruptParent(tenantId: string, resource: Ref, parent: Ref): Promise<void>;
	/** Raw storage corruption: overwrite the stored subtree height of `resource`'s link. */
	corruptHeight(tenantId: string, resource: Ref, height: number): Promise<void>;
	/**
	 * Raw storage corruption: delete `resource`'s Sharing owner row only (its application row, link
	 * and memberships stay), as a damaged restore could leave it.
	 */
	removeOwnerRow(tenantId: string, resource: Ref): Promise<void>;
	/** Raw storage: a membership row with any role label, bypassing every command and fence. */
	insertRawMembership(tenantId: string, scope: Ref, subject: Ref, role: string): Promise<void>;
	/** Raw storage: an application row of `resource`'s type (with its Sharing owner), not placed. */
	insertUnplacedResource(tenantId: string, resource: Ref): Promise<void>;
	/** Delete `resource`, as `operator`, through `structure.delete`. */
	delete(tenantId: string, resource: Ref): Promise<void>;
	/** Create `resource` under `parent` as `actor` through `structure.create`; returns the result. */
	createAs(actor: Ref, tenantId: string, resource: Ref, parent: Ref | null): Promise<unknown>;
	/** The public control facade for `actor` in `tenantId`. */
	control(
		tenantId: string,
		actor: Ref,
	): {
		previewPublishReadmission(
			input: import("@rolebook/sharing/internal/transaction-runtime").ReadmissionPreviewInput,
		): Promise<import("@rolebook/sharing/internal/transaction-runtime").ReadmissionPreviewResult>;
		enroll(input: { readonly idempotencyKey: string }): Promise<{ readonly status: string }>;
		activate(input: { readonly idempotencyKey: string }): Promise<{ readonly status: string }>;
		releaseQuarantine(input: {
			readonly idempotencyKey: string;
		}): Promise<{ readonly status: string }>;
		repairHeights(): Promise<{ readonly status: string }>;
	};
	/** Run the activation inventory for `tenantId` until it is no longer `progress`; the last result. */
	inventory(tenantId: string): Promise<{ readonly status: string }>;
	/**
	 * A second versioned Sharing instance over the same adapters and policy store, its resource
	 * configurations (without adapters) transformed by `change`. It is not enabled again.
	 */
	sharingWith(
		change: (resources: typeof sharingInheritanceContractResources) => Record<string, unknown>,
	): Promise<VersionedResourceSharing<SharingResourceConfigurations>>;
	close(): Promise<void>;
}

export interface SharingInheritanceContractFactory {
	/**
	 * Fresh storage with `tenant_a` and `tenant_b` enrolled and activated (no resource placed yet)
	 * and `tenant_c` prepared but never enrolled, each with its `tenant_admin` bootstrap row
	 * `admin`, and the contract subjects in the local identity projection with the assignments of
	 * `sharingInheritanceContractIdentityAssignments`.
	 */
	create(): Promise<SharingInheritanceContractFixture>;
}

export interface SharingInheritanceContractCase {
	readonly name: string;
	run(): Promise<void>;
}

const { primary: A, secondary: B, unenrolled: C } = sharingInheritanceContractTenants;
const { operator, alice, bob, carol } = sharingInheritanceContractSubjects;
const folder = (id: string): Ref => ({ type: "folder", id });
const document = (id: string): Ref => ({ type: "document", id });

function check(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

let keys = 0;
function key(label: string): string {
	keys += 1;
	return `inherit-${label}-${keys}`;
}

async function grant(
	fixture: SharingInheritanceContractFixture,
	tenantId: string,
	resource: Ref,
	subject: Ref,
	role: string,
	expiresAt?: Date,
): Promise<void> {
	const result = await fixture.sharing.forTenant({ tenantId, actor: operator }).execute({
		kind: "grantRole",
		resource,
		subject,
		role,
		...(expiresAt === undefined ? {} : { expiresAt }),
		idempotencyKey: key("grant"),
	} as never);
	check(result.ok, `grant ${role} on ${resource.type}:${resource.id}: ${JSON.stringify(result)}`);
}

async function revoke(
	fixture: SharingInheritanceContractFixture,
	tenantId: string,
	resource: Ref,
	subject: Ref,
): Promise<void> {
	const result = await fixture.sharing.forTenant({ tenantId, actor: operator }).execute({
		kind: "revokeMember",
		resource,
		subject,
		idempotencyKey: key("revoke"),
	} as never);
	check(result.ok, `revoke on ${resource.type}:${resource.id}: ${JSON.stringify(result)}`);
}

async function allowed(
	fixture: SharingInheritanceContractFixture,
	tenantId: string,
	actor: Ref,
	resource: Ref,
	action: string,
): Promise<boolean> {
	const decision = await fixture.sharing
		.forTenant({ tenantId, actor })
		.authorize({ resource, action } as never);
	return decision.allowed;
}

/**
 * Every public read of `resource` by `actor` refuses with `HierarchyUnavailableError`: the first
 * with one of `reasons`, later ones with one of `reasons` or `quarantined` (a confirmed structural
 * fault quarantines the tenant). Covers authorize, permissions, describeAccess and both listings.
 */
async function refusesClosed(
	fixture: SharingInheritanceContractFixture,
	tenantId: string,
	actor: Ref,
	resource: Ref,
	label: string,
	reasons: readonly string[] = ["corrupt"],
): Promise<void> {
	const tenant = fixture.sharing.forTenant({ tenantId, actor });
	const reads: readonly [string, () => Promise<unknown>][] = [
		["authorize", () => tenant.authorize({ resource, action: "read" } as never)],
		["permissions", () => tenant.permissions({ resource } as never)],
		["describeAccess", () => tenant.describeAccess({ resource } as never)],
		[
			"listAccessible",
			() => tenant.listAccessible({ type: resource.type, action: "read", limit: 50 } as never),
		],
		["listAccess", () => tenant.listAccess({ type: resource.type, limit: 50 } as never)],
	];
	for (const [index, [name, read]] of reads.entries()) {
		let outcome: unknown;
		try {
			outcome = await read();
		} catch (error) {
			const reason = (error as { readonly reason?: unknown }).reason;
			const accepted = index === 0 ? reasons : [...reasons, "quarantined"];
			check(
				error instanceof HierarchyUnavailableError && accepted.includes(String(reason)),
				`${label}: ${name} must refuse with HierarchyUnavailableError (${accepted.join(" | ")}), got ${String(error)} (${String(reason)})`,
			);
			continue;
		}
		throw new Error(`${label}: ${name} answered ${JSON.stringify(outcome)} instead of refusing`);
	}
}

async function execute(
	fixture: SharingInheritanceContractFixture,
	tenantId: string,
	actor: Ref,
	command: Record<string, unknown>,
	sharing = fixture.sharing,
) {
	return sharing
		.forTenant({ tenantId, actor })
		.execute({ ...command, idempotencyKey: key(String(command.kind)) } as never);
}

async function inheritedOf(
	fixture: SharingInheritanceContractFixture,
	tenantId: string,
	resource: Ref,
) {
	const described = await fixture.sharing
		.forTenant({ tenantId, actor: operator })
		.describeAccess({ resource } as never);
	check(described.ok, `describeAccess ${resource.id}: ${JSON.stringify(described)}`);
	const inherited = described.access.inherited;
	check(inherited !== undefined, `describeAccess ${resource.id} must carry an inherited section`);
	return inherited.map((entry) => ({
		from: `${entry.from.type}:${entry.from.id}`,
		depth: entry.depth,
		subject: entry.subject.id,
		role: entry.role,
	}));
}

function same(actual: unknown, expected: unknown, message: string): void {
	const left = JSON.stringify(actual);
	const right = JSON.stringify(expected);
	if (left !== right) throw new Error(`${message}: expected ${right}, received ${left}`);
}

/** Closes the fixture once, whatever `run` does; a close failure never hides why `run` failed. */
async function withFixture(
	factory: SharingInheritanceContractFactory,
	run: (fixture: SharingInheritanceContractFixture) => Promise<void>,
): Promise<void> {
	const fixture = await factory.create();
	// A flag, not a check on the error: a case can throw `undefined`.
	let bodyFailed = false;
	let bodyError: unknown;
	try {
		await run(fixture);
	} catch (error) {
		bodyFailed = true;
		bodyError = error;
	}
	try {
		await fixture.close();
	} catch (closeError) {
		if (!bodyFailed) throw closeError;
		throw new AggregateError(
			[bodyError, closeError],
			"Inheritance contract case and fixture cleanup both failed",
			{ cause: bodyError },
		);
	}
	if (bodyFailed) throw bodyError;
}

/** r1 > f1 > { d1, f2 > d2 }, r2 > f3 in `tenantId`. */
async function standardTree(fixture: SharingInheritanceContractFixture, tenantId: string) {
	await fixture.create(tenantId, folder("r1"), null);
	await fixture.create(tenantId, folder("r2"), null);
	await fixture.create(tenantId, folder("f1"), folder("r1"));
	await fixture.create(tenantId, document("d1"), folder("f1"));
	await fixture.create(tenantId, folder("f2"), folder("f1"));
	await fixture.create(tenantId, document("d2"), folder("f2"));
	await fixture.create(tenantId, folder("f3"), folder("r2"));
}

type CaseBody = (fixture: SharingInheritanceContractFixture) => Promise<void>;

const cases: readonly (readonly [string, CaseBody])[] = [
	[
		"inherits a role granted on the parent folder",
		async (fixture) => {
			await standardTree(fixture, A);
			await grant(fixture, A, folder("f1"), alice, "editor");
			check(await allowed(fixture, A, alice, document("d1"), "read"), "alice reads d1");
			check(await allowed(fixture, A, alice, document("d1"), "edit"), "alice edits d1");
			check(!(await allowed(fixture, A, bob, document("d1"), "read")), "bob has no access");
			same(
				await inheritedOf(fixture, A, document("d1")),
				[{ from: "folder:f1", depth: 1, subject: "alice", role: "editor" }],
				"describeAccess names the parent and role",
			);
		},
	],
	[
		"inherits from a deeper ancestor through the whole chain",
		async (fixture) => {
			await standardTree(fixture, A);
			await grant(fixture, A, folder("r1"), alice, "viewer");
			check(await allowed(fixture, A, alice, document("d2"), "read"), "alice reads d2 from r1");
			check(!(await allowed(fixture, A, alice, document("d2"), "edit")), "viewer cannot edit");
			same(
				await inheritedOf(fixture, A, document("d2")),
				[{ from: "folder:r1", depth: 3, subject: "alice", role: "viewer" }],
				"describeAccess names the root three levels up",
			);
			check(
				!(await allowed(fixture, A, alice, folder("f3"), "read")),
				"no access outside r1's subtree",
			);
		},
	],
	[
		"revoking the parent membership removes the inherited access",
		async (fixture) => {
			await standardTree(fixture, A);
			await grant(fixture, A, folder("f1"), alice, "editor");
			check(await allowed(fixture, A, alice, document("d2"), "read"), "granted");
			await revoke(fixture, A, folder("f1"), alice);
			check(!(await allowed(fixture, A, alice, document("d1"), "read")), "revoked on d1");
			check(!(await allowed(fixture, A, alice, document("d2"), "read")), "revoked on d2");
			same(await inheritedOf(fixture, A, document("d1")), [], "nothing inherited after revoke");
		},
	],
	[
		"an explicit deny on the child wins over an inherited allow",
		async (fixture) => {
			await standardTree(fixture, A);
			await grant(fixture, A, folder("f1"), alice, "editor");
			await grant(fixture, A, document("d1"), alice, "blocked");
			check(!(await allowed(fixture, A, alice, document("d1"), "read")), "deny on d1 wins");
			check(await allowed(fixture, A, alice, document("d1"), "edit"), "deny is read only");
			check(await allowed(fixture, A, alice, document("d2"), "read"), "sibling unaffected");
		},
	],
	[
		"moving a resource to another parent changes its inherited access",
		async (fixture) => {
			await standardTree(fixture, A);
			await grant(fixture, A, folder("f1"), alice, "editor");
			await grant(fixture, A, folder("f3"), bob, "viewer");
			check(await allowed(fixture, A, alice, document("d1"), "read"), "alice before the move");
			check(!(await allowed(fixture, A, bob, document("d1"), "read")), "bob before the move");
			await fixture.move(A, document("d1"), folder("f3"));
			check(!(await allowed(fixture, A, alice, document("d1"), "read")), "alice after the move");
			check(await allowed(fixture, A, bob, document("d1"), "read"), "bob after the move");
			same(
				await inheritedOf(fixture, A, document("d1")),
				[{ from: "folder:f3", depth: 1, subject: "bob", role: "viewer" }],
				"describeAccess follows the move",
			);
			// A whole subtree moves with its folder.
			await fixture.move(A, folder("f2"), folder("f3"));
			check(
				await allowed(fixture, A, bob, document("d2"), "read"),
				"bob reaches the moved subtree",
			);
			check(!(await allowed(fixture, A, alice, document("d2"), "read")), "alice loses it");
		},
	],
	[
		"an expired parent membership grants nothing",
		async (fixture) => {
			await standardTree(fixture, A);
			const expiresAt = new Date(Date.now() + 2_000);
			await grant(fixture, A, folder("f1"), alice, "editor", expiresAt);
			check(await allowed(fixture, A, alice, document("d1"), "read"), "live before expiry");
			const live = await inheritedOf(fixture, A, document("d1"));
			same(live.length, 1, "listed while live");
			await new Promise((resolve) =>
				setTimeout(resolve, Math.max(0, expiresAt.getTime() - Date.now()) + 250),
			);
			check(!(await allowed(fixture, A, alice, document("d1"), "read")), "dead at expiry");
			same(await inheritedOf(fixture, A, document("d1")), [], "not listed after expiry");
		},
	],
	[
		"an ancestor in another tenant never grants",
		async (fixture) => {
			await standardTree(fixture, A);
			await standardTree(fixture, B);
			// The same folder ID in tenant_b carries alice's grant; tenant_a's chain never sees it.
			await grant(fixture, B, folder("f1"), alice, "editor");
			check(await allowed(fixture, B, alice, document("d1"), "read"), "inherits in tenant_b");
			check(!(await allowed(fixture, A, alice, document("d1"), "read")), "nothing in tenant_a");
			same(await inheritedOf(fixture, A, document("d1")), [], "tenant_a lists nothing");
			// A stored parent pointing at a root folder that exists only in tenant_b (granting alice
			// there) fails closed in tenant_a: the chain must continue inside tenant_a, and it cannot.
			await fixture.create(B, folder("r3"), null);
			await grant(fixture, B, folder("r3"), alice, "editor");
			check(await allowed(fixture, B, alice, folder("r3"), "read"), "the root exists in B");
			await fixture.corruptParent(A, document("d2"), folder("r3"));
			await refusesClosed(fixture, A, alice, document("d2"), "cross-tenant parent", ["corrupt"]);
		},
	],
	[
		"a cyclic chain fails closed",
		async (fixture) => {
			await standardTree(fixture, A);
			await grant(fixture, A, folder("r1"), alice, "viewer");
			await fixture.corruptParent(A, folder("r1"), folder("f2"));
			await refusesClosed(fixture, A, alice, document("d2"), "cycle");
			await refusesClosed(fixture, A, carol, document("d1"), "cycle, ungranted actor", [
				"corrupt",
				"quarantined",
			]);
		},
	],
	[
		"a chain deeper than 16 ancestors fails closed",
		async (fixture) => {
			await fixture.create(A, folder("r1"), null);
			await fixture.create(A, folder("r2"), null);
			let parent = folder("r1");
			// r1 plus 15 nested folders: a document below the deepest has 16 ancestors (the bound).
			for (let level = 1; level <= 15; level += 1) {
				const next = folder(`deep${level}`);
				await fixture.create(A, next, parent);
				parent = next;
			}
			await fixture.create(A, document("deepest"), parent);
			await grant(fixture, A, folder("r1"), alice, "viewer");
			check(
				await allowed(fixture, A, alice, document("deepest"), "read"),
				"16 ancestors are within the bound",
			);
			let refused = false;
			try {
				await fixture.create(A, folder("too_deep"), parent);
				await fixture.create(A, document("beyond"), folder("too_deep"));
			} catch {
				refused = true;
			}
			check(refused, "a structure command never builds a 17-ancestor chain");
			// Storage corruption that lengthens the chain past the bound is refused, never shortened.
			await fixture.corruptParent(A, folder("r1"), folder("r2"));
			await refusesClosed(fixture, A, alice, document("deepest"), "over-deep chain");
		},
	],
	[
		"listings include inherited access exactly as single checks decide it",
		async (fixture) => {
			await standardTree(fixture, A);
			await grant(fixture, A, folder("f1"), alice, "editor");
			await grant(fixture, A, document("d2"), alice, "blocked");
			const tenant = fixture.sharing.forTenant({ tenantId: A, actor: alice });
			const expected: string[] = [];
			for (const id of ["d1", "d2"])
				if (await allowed(fixture, A, alice, document(id), "read")) expected.push(id);
			same(expected, ["d1"], "single checks");
			const page = await tenant.listAccessible({
				type: "document",
				action: "read",
				limit: 10,
			} as never);
			same(
				page.resources.map((entry: { resource: Ref }) => entry.resource.id).sort(),
				expected,
				"listAccessible matches authorize",
			);
			const access = await tenant.listAccess({ type: "document", limit: 10 } as never);
			same(
				access.resources.map((entry: { resource: Ref }) => entry.resource.id).sort(),
				["d1", "d2"],
				"listAccess lists every document with at least one allowed action",
			);
			const d2 = access.resources.find((entry: { resource: Ref }) => entry.resource.id === "d2");
			check(
				d2 !== undefined && d2.allowed.read === false && d2.allowed.edit === true,
				"d2 keeps edit but not read",
			);
		},
	],
	[
		"ownership never inherits",
		async (fixture) => {
			await standardTree(fixture, A);
			// carol creates (and so owns) a folder under r2, inside her structure rights; the operator
			// then moves it under r1, outside them, and creates a document below it.
			const created = await fixture.createAs(carol, A, folder("carols"), folder("r2"));
			check((created as { status?: string }).status === "applied", "carol creates her folder");
			await fixture.move(A, folder("carols"), folder("r1"));
			await fixture.create(A, document("below_carols"), folder("carols"));
			// Ownership is self only: carol reads her folder but nothing below it.
			check(await allowed(fixture, A, carol, folder("carols"), "read"), "carol owns her folder");
			check(
				!(await allowed(fixture, A, carol, document("below_carols"), "read")),
				"owning a folder grants nothing on the document below it",
			);
			const described = await fixture.sharing
				.forTenant({ tenantId: A, actor: operator })
				.describeAccess({ resource: document("below_carols") } as never);
			check(described.ok, "describe below_carols");
			same(described.access.inherited, [], "an ancestor's owner is never listed as inherited");
		},
	],
	[
		"a deny on an ancestor reaches every descendant",
		async (fixture) => {
			await standardTree(fixture, A);
			await grant(fixture, A, folder("r1"), alice, "editor");
			await grant(fixture, A, folder("f2"), alice, "read_blocked");
			check(await allowed(fixture, A, alice, document("d1"), "read"), "d1 is outside f2");
			check(!(await allowed(fixture, A, alice, document("d2"), "read")), "f2's deny reaches d2");
			check(await allowed(fixture, A, alice, document("d2"), "edit"), "only read is denied");
		},
	],
	[
		"owner recovery keeps an ancestor's deny (only rows on the resource itself are left out)",
		async (fixture) => {
			await standardTree(fixture, A);
			// carol owns her folder (under the operator's f3) and the document in it.
			for (const [ref, parent] of [
				[folder("cf"), folder("f3")],
				[document("cd"), folder("cf")],
			] as const) {
				const created = await fixture.createAs(carol, A, ref, parent);
				check((created as { status?: string }).status === "applied", `carol creates ${ref.id}`);
			}
			const granted = await execute(fixture, A, carol, {
				kind: "grantRole",
				resource: document("cd"),
				subject: bob,
				role: "viewer",
			});
			check(
				(granted as { ok?: boolean }).ok === true,
				`carol grants bob: ${JSON.stringify(granted)}`,
			);
			// Someone with authority over f3, above carol's folder, denies her member management below.
			await grant(fixture, A, folder("f3"), carol, "manage_blocked");
			const revoked = await execute(fixture, A, carol, {
				kind: "revokeMember",
				resource: document("cd"),
				subject: bob,
			});
			check(
				(revoked as { ok?: boolean }).ok === false,
				`the folder deny binds the document owner's recovery: ${JSON.stringify(revoked)}`,
			);
			check(await allowed(fixture, A, bob, document("cd"), "read"), "bob keeps his membership");
		},
	],
	[
		"a definition that does not match the enabled one is refused on every path, never served",
		async (fixture) => {
			await standardTree(fixture, A);
			await grant(fixture, A, folder("f1"), alice, "viewer");
			check(!(await allowed(fixture, A, alice, document("d1"), "edit")), "viewer cannot edit");
			// A committed command under the enabled definition, replayed below under another one.
			const replayed = {
				kind: "grantRole",
				resource: document("d1"),
				subject: bob,
				role: "viewer",
				idempotencyKey: key("replayed"),
			};
			const committed = await fixture.sharing
				.forTenant({ tenantId: A, actor: operator })
				.execute(replayed as never);
			check(committed.ok, `the original grant: ${JSON.stringify(committed)}`);
			type Resources = typeof sharingInheritanceContractResources;
			// The same adapters, policy and stored labels under definitions that would widen access:
			// a remapped role, lowered member management or inspection, a remapped public action.
			const changes: readonly [string, (resources: Resources) => Record<string, unknown>][] = [
				[
					"a remapped role label",
					(resources) => ({
						...resources,
						folder: {
							...resources.folder,
							memberRoles: { ...resources.folder.memberRoles, viewer: "folder_editor" },
						},
					}),
				],
				[
					"lowered member management",
					(resources) => ({
						...resources,
						folder: {
							...resources.folder,
							management: { ...resources.folder.management, members: "folder:read" },
						},
					}),
				],
				[
					"lowered inspection",
					(resources) => ({
						...resources,
						document: {
							...resources.document,
							management: { ...resources.document.management, inspect: "document:read" },
						},
					}),
				],
				[
					"a remapped action",
					(resources) => ({
						...resources,
						document: {
							...resources.document,
							actions: { ...resources.document.actions, edit: "document:read" },
						},
					}),
				],
			];
			for (const [label, change] of changes) {
				const other = await fixture.sharingWith(change);
				// A replay answers for a decision made under another definition: refused, not returned.
				let replay: unknown;
				let replayAnswer: unknown;
				try {
					replayAnswer = await other
						.forTenant({ tenantId: A, actor: operator })
						.execute(replayed as never);
				} catch (error) {
					replay = error;
				}
				check(
					replay instanceof HierarchyUnavailableError &&
						(replay as { reason?: unknown }).reason === "policy_incompatible",
					`${label}: a replay must refuse policy_incompatible, got ${String(replay)} / ${JSON.stringify(replayAnswer)}`,
				);
				const reads: readonly [string, () => Promise<unknown>][] = [
					[
						"authorize",
						() =>
							other
								.forTenant({ tenantId: A, actor: alice })
								.authorize({ resource: document("d1"), action: "edit" } as never),
					],
					[
						"a grant (enrolled writer)",
						() =>
							other.forTenant({ tenantId: A, actor: alice }).execute({
								kind: "grantRole",
								resource: folder("f1"),
								subject: bob,
								role: "viewer",
								idempotencyKey: key("mismatch"),
							} as never),
					],
					[
						"a populated listing",
						() =>
							other
								.forTenant({ tenantId: A, actor: alice })
								.listAccessible({ type: "document", action: "read", limit: 10 } as never),
					],
					[
						"an empty listing",
						() =>
							other
								.forTenant({ tenantId: B, actor: alice })
								.listAccessible({ type: "document", action: "read", limit: 10 } as never),
					],
				];
				for (const [path, read] of reads) {
					let refused: unknown;
					let answered: unknown;
					try {
						answered = await read();
					} catch (error) {
						refused = error;
					}
					check(
						refused instanceof HierarchyUnavailableError &&
							(refused as { reason?: unknown }).reason === "policy_incompatible",
						`${label}: ${path} must refuse policy_incompatible, got ${String(refused)} / ${JSON.stringify(answered)}`,
					);
				}
			}
			// The enabled definition still decides.
			check(
				await allowed(fixture, A, alice, document("d1"), "read"),
				"the enabled definition reads",
			);
		},
	],
	[
		"enrollment refuses a tenant with resources the hierarchy does not place",
		async (fixture) => {
			await fixture.insertUnplacedResource(C, folder("legacy"));
			// An unauthorized actor is denied first and learns nothing about what the tenant holds.
			const outsider = await fixture.control(C, bob).enroll({ idempotencyKey: key("enroll") });
			same(outsider.status, "denied", "bob is denied before any placement check");
			const enrolled = await fixture.control(C, operator).enroll({ idempotencyKey: key("enroll") });
			same(enrolled.status, "unlinked_resources", "enroll refuses before changing tenant state");
			// The tenant really stayed flat: its reads take the flat route, refused by type, where an
			// enrolled (building) tenant would answer its lifecycle state instead.
			let route: unknown;
			try {
				await fixture.sharing
					.forTenant({ tenantId: C, actor: operator })
					.authorize({ resource: folder("legacy"), action: "read" } as never);
			} catch (error) {
				route = (error as { readonly reason?: unknown }).reason;
			}
			same(route, "not_enrolled", "the tenant was not enrolled");
		},
	],
	[
		"only an authorized actor runs a control action",
		async (fixture) => {
			const denied = await fixture.control(C, bob).enroll({ idempotencyKey: key("enroll") });
			same(denied.status, "denied", "bob holds no bootstrap authority");
			const enrolled = await fixture.control(C, operator).enroll({ idempotencyKey: key("enroll") });
			same(enrolled.status, "enrolled", "the operator enrolls");
			same((await fixture.inventory(C)).status, "complete", "inventory completes");
			const deniedActivation = await fixture
				.control(C, bob)
				.activate({ idempotencyKey: key("activate") });
			same(deniedActivation.status, "denied", "bob cannot activate");
			const activated = await fixture
				.control(C, operator)
				.activate({ idempotencyKey: key("activate") });
			same(activated.status, "activated", "the operator activates");
			for (const action of [
				() => fixture.control(C, bob).releaseQuarantine({ idempotencyKey: key("release") }),
				() => fixture.control(C, bob).repairHeights(),
			])
				same((await action()).status, "denied", "bob cannot release or repair");
		},
	],
	[
		"a deleted resource grants nothing and its siblings keep access",
		async (fixture) => {
			await standardTree(fixture, A);
			await grant(fixture, A, folder("f1"), alice, "viewer");
			check(await allowed(fixture, A, alice, document("d1"), "read"), "before the delete");
			await fixture.delete(A, document("d1"));
			const after = await fixture.sharing
				.forTenant({ tenantId: A, actor: alice })
				.authorize({ resource: document("d1"), action: "read" } as never);
			same(after.allowed, false, "a deleted document is not found");
			check(await allowed(fixture, A, alice, document("d2"), "read"), "its sibling subtree stays");
		},
	],
	[
		"an ancestor whose resource is gone fails closed even when its link survives",
		async (fixture) => {
			await standardTree(fixture, A);
			await grant(fixture, A, folder("f1"), alice, "viewer");
			await fixture.removeOwnerRow(A, folder("f1"));
			await refusesClosed(fixture, A, alice, document("d1"), "ancestor without its resource");
		},
	],
	[
		"a stored subtree height that cannot hold the chain fails closed",
		async (fixture) => {
			await standardTree(fixture, A);
			await grant(fixture, A, folder("r1"), alice, "viewer");
			// r1 is two levels above d2's parent; a height of 0 cannot contain it.
			await fixture.corruptHeight(A, folder("r1"), 0);
			await refusesClosed(fixture, A, alice, document("d2"), "impossible height");
		},
	],
	[
		"describeAccess decides inspection before reading other members' rows",
		async (fixture) => {
			await standardTree(fixture, A);
			// An unusable row for someone else on the chain: only an inspector's every-member read
			// sees it, and refuses in full; an actor without access is answered as if nothing exists.
			await fixture.insertRawMembership(A, folder("f1"), bob, "ghost");
			const outsider = await fixture.sharing
				.forTenant({ tenantId: A, actor: alice })
				.describeAccess({ resource: document("d1") } as never);
			same(outsider, { ok: false, code: "NOT_FOUND_OR_DENIED" }, "no existence signal");
			let refused: unknown;
			try {
				await fixture.sharing
					.forTenant({ tenantId: A, actor: operator })
					.describeAccess({ resource: document("d1") } as never);
			} catch (error) {
				refused = error;
			}
			check(refused instanceof HierarchyUnavailableError, "the inspector's read refuses in full");
		},
	],
	[
		"a tenant's custom role on an inheriting type inherits like a configured one",
		async (fixture) => {
			await standardTree(fixture, A);
			const roles = (fixture.sharing as unknown as { readonly customRoles: CustomRoles })
				.customRoles;
			const listed = await roles.list({ tenantId: A });
			check(listed.ok, `list custom roles: ${JSON.stringify(listed)}`);
			const defined = await roles.define({
				tenantId: A,
				resourceType: "folder",
				name: "custom:reader",
				template: "viewer",
				rules: [
					{ effect: "allow", permission: "folder:read" },
					{ effect: "allow", permission: "document:read" },
				],
				expectedRevision: listed.revision,
				actor: operator,
			});
			check(defined.ok, `define custom:reader: ${JSON.stringify(defined)}`);
			// A tenant-role change is an authority change: the tenant is activated again under it.
			// Re-activation re-enters `building`, takes a fresh inventory, then activates.
			let activated = await fixture
				.control(A, operator)
				.activate({ idempotencyKey: key("activate") });
			for (let round = 0; activated.status !== "activated" && round < 3; round += 1) {
				same((await fixture.inventory(A)).status, "complete", "inventory after the role change");
				activated = await fixture
					.control(A, operator)
					.activate({ idempotencyKey: key("activate") });
			}
			same(activated.status, "activated", "re-activated under the new tenant roles");
			await grant(fixture, A, folder("f1"), alice, "custom:reader");
			check(await allowed(fixture, A, alice, document("d1"), "read"), "the custom role inherits");
			check(!(await allowed(fixture, A, alice, document("d1"), "edit")), "only what it allows");
			same(
				await inheritedOf(fixture, A, document("d1")),
				[{ from: "folder:f1", depth: 1, subject: "alice", role: "custom:reader" }],
				"describeAccess lists the custom role",
			);
		},
	],
	[
		"a tenant that is not enrolled is refused by type on every path, with no existence signal",
		async (fixture) => {
			// tenant_c never enrolled; it holds one folder row (initialized flat) and no document.
			await fixture.insertUnplacedResource(C, folder("present"));
			const tenant = fixture.sharing.forTenant({ tenantId: C, actor: operator });
			const paths: readonly [string, () => Promise<unknown>][] = [
				[
					"authorize a present folder",
					() => tenant.authorize({ resource: folder("present"), action: "read" } as never),
				],
				[
					"authorize a missing folder",
					() => tenant.authorize({ resource: folder("absent"), action: "read" } as never),
				],
				[
					"a grant on a present folder",
					() =>
						tenant.execute({
							kind: "grantRole",
							resource: folder("present"),
							subject: bob,
							role: "viewer",
							idempotencyKey: key("flat-grant"),
						} as never),
				],
				[
					"a grant on a missing folder",
					() =>
						tenant.execute({
							kind: "grantRole",
							resource: folder("absent"),
							subject: bob,
							role: "viewer",
							idempotencyKey: key("flat-grant"),
						} as never),
				],
				[
					"permissions, present",
					() => tenant.permissions({ resource: folder("present") } as never),
				],
				["permissions, missing", () => tenant.permissions({ resource: folder("absent") } as never)],
				[
					"describeAccess, present",
					() => tenant.describeAccess({ resource: folder("present") } as never),
				],
				[
					"describeAccess, missing",
					() => tenant.describeAccess({ resource: folder("absent") } as never),
				],
				["listAccess, populated", () => tenant.listAccess({ type: "folder", limit: 10 } as never)],
				["listAccess, empty", () => tenant.listAccess({ type: "document", limit: 10 } as never)],
				[
					"a populated listing",
					() => tenant.listAccessible({ type: "folder", action: "read", limit: 10 } as never),
				],
				[
					"an empty listing",
					() => tenant.listAccessible({ type: "document", action: "read", limit: 10 } as never),
				],
			];
			for (const [path, run] of paths) {
				let reason: unknown;
				let answered: unknown;
				try {
					answered = await run();
				} catch (error) {
					reason = (error as { readonly reason?: unknown }).reason;
				}
				same(
					{ path, reason },
					{ path, reason: "not_enrolled" },
					`refused by type (answered ${JSON.stringify(answered)})`,
				);
			}
		},
	],
];

/** The inherited-access contract cases; each creates fresh storage from `factory`. */
export function sharingInheritanceContract(
	factory: SharingInheritanceContractFactory,
): readonly SharingInheritanceContractCase[] {
	return Object.freeze(
		cases.map(([name, body]) => Object.freeze({ name, run: () => withFixture(factory, body) })),
	);
}

/**
 * For an adapter that does not serve inherited reads (the memory adapter): `defineSharing` refuses
 * `inheritance: "ancestors"` on it, and refuses the recursive contract policy without the opt-in,
 * so the adapter can never be handed an inherited configuration it would answer flat.
 */
export function sharingInheritanceRefusalContract(
	createAdapter: () => unknown,
): readonly SharingInheritanceContractCase[] {
	const resourcesFor = (withInheritance: boolean) =>
		Object.fromEntries(
			Object.entries(sharingInheritanceContractResources).map(([type, configuration]) => {
				const { inheritance: _inheritance, ...flat } = configuration;
				return [type, { ...(withInheritance ? configuration : flat), adapter: createAdapter() }];
			}),
		);
	const expectRefusal = (withInheritance: boolean, pattern: RegExp) => {
		try {
			defineSharing({
				policy: sharingInheritanceContractPolicy as never,
				resources: resourcesFor(withInheritance) as never,
			});
		} catch (error) {
			check(
				error instanceof Error && pattern.test(error.message),
				`unexpected refusal: ${String(error)}`,
			);
			return;
		}
		throw new Error("defineSharing accepted a configuration it must refuse");
	};
	return Object.freeze([
		Object.freeze({
			name: "refuses inheritance on an adapter without an inherited read path",
			run: async () => expectRefusal(true, /needs a first-party SQL adapter/),
		}),
		Object.freeze({
			name: "refuses the recursive contract policy without the inheritance opt-in",
			run: async () =>
				expectRefusal(false, /cannot be or sit below the recursive resource type folder/),
		}),
	]);
}
