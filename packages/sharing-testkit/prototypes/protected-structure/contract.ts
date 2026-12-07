/**
 * Test-only contract for managed delete and managed move on hierarchy-enrolled tenants, run by
 * every first-party SQL adapter's protected writer (PostgreSQL and each SQLite executor). Not
 * exported from the package.
 *
 * The world is the inherited-access contract's recursive folder forest with documents. A factory
 * owns storage: it enrolls and activates `tenant_a` and `tenant_b` through the public hierarchy
 * control facade, enables inherited reads, and builds a protected write adapter per type with the
 * `hierarchy` option. Raw reads of links, rows, receipts and the outbox, and a few adapter-specific
 * seams (a retryable conflict, a pause before the final seal) are the only storage access.
 */
import { sharingInheritanceContractPolicy } from "../../src/inheritance.js";

export type Ref = { readonly type: string; readonly id: string };
type WriteOptions = import("@rolebook/sharing").DelegatedWriteOptions;
type Profile = Exclude<import("@rolebook/sharing").DelegatedProfile, "check">;
type Assignment = readonly [role: string, scope: Ref, appliesTo: "self" | "descendants"];

/** The contract policy plus the narrow structure roles the authorization cases need. */
export const protectedStructurePolicy = Object.freeze({
	...sharingInheritanceContractPolicy,
	version: "protected-structure-v1",
	resources: {
		...sharingInheritanceContractPolicy.resources,
		folder: {
			...sharingInheritanceContractPolicy.resources.folder,
			actions: [...sharingInheritanceContractPolicy.resources.folder.actions, "purge"],
		},
		document: {
			...sharingInheritanceContractPolicy.resources.document,
			actions: [...sharingInheritanceContractPolicy.resources.document.actions, "purge"],
		},
	},
	roles: {
		...sharingInheritanceContractPolicy.roles,
		guarded_owner: {
			scope: "document",
			rules: [
				{ effect: "allow", permission: "document:*" },
				{ effect: "deny", permission: "document:read", fields: ["secret"] },
			],
		},
		conditional_reader_deny: {
			scope: "document",
			rules: [
				{
					effect: "deny",
					permission: "document:read",
					where: { fact: "resource.flagged", operator: "equals", value: true },
				},
			],
		},
		destination_deny: { scope: "folder", rules: [{ effect: "deny", permission: "document:move" }] },
		/** Every structural delete right (command map) without the distinct `purge` action. */
		structure_deleter: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "document:delete" },
				{ effect: "allow", permission: "document:manage" },
				{ effect: "allow", permission: "folder:delete" },
				{ effect: "allow", permission: "folder:remove" },
				{ effect: "allow", permission: "folder:manage" },
			],
		},
		/** Every document permission, inherited below its folder: the move proof's common allow. */
		doc_steward: {
			scope: "folder",
			rules: [{ effect: "allow", permission: "document:*" }],
		},
		folder_adder: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "folder:add" },
				{ effect: "allow", permission: "folder:manage" },
			],
		},
		folder_remover: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "folder:remove" },
				{ effect: "allow", permission: "folder:manage" },
			],
		},
	},
});

/** Sharing configurations (without adapters): delete/move actions and an `admin` member role. */
export const protectedStructureResources = Object.freeze({
	folder: {
		memberRoles: { viewer: "folder_viewer", admin: "structure_admin", no_move: "destination_deny" },
		ownershipRole: "folder_owner",
		actions: {
			read: "folder:read",
			delete: "folder:delete",
			move: "folder:move",
			purge: "folder:purge",
		},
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
		actions: {
			read: "document:read",
			delete: "document:delete",
			move: "document:move",
			purge: "document:purge",
		},
		management: {
			members: "document:manage",
			invitations: "document:manage",
			ownership: "document:manage",
		},
		inheritance: "ancestors" as const,
	},
});

export const protectedStructureTenants = Object.freeze({
	primary: "tenant_a",
	secondary: "tenant_b",
});

/** The operator holds the bootstrap role and structure rights on every root of both tenants. */
export const protectedStructureOperator: Ref = Object.freeze({ type: "user", id: "operator" });
export const PROTECTED_STRUCTURE_ROOTS = Object.freeze(["r1", "r2", "r3"] as const);

interface WriteResult {
	readonly receipt: Receipt;
	readonly status: string;
	readonly attemptHandle?: import("@rolebook/sharing").DelegatedAttemptHandle;
}

/** One managed delete/move writer for one type, tenant and actor (`forScope` of the adapter). */
export interface ProtectedStructureWriter {
	resolveOutcome(
		token: import("@rolebook/sharing").DelegatedAttemptHandle,
	): Promise<import("@rolebook/sharing").ResolvedOutcome>;
	withManagedUpdate(intent: unknown, options: WriteOptions): Promise<WriteResult>;
	withManagedUpdates(intent: unknown, options: WriteOptions): Promise<WriteResult>;
	withAuthorizedTransaction(
		intent: unknown,
		options: WriteOptions,
		callback: (guard: {
			executor: { query(sql: string, params: readonly string[]): Promise<unknown> };
		}) => Promise<unknown>,
	): Promise<WriteResult>;
	withManagedDelete(intent: unknown, options?: WriteOptions): Promise<WriteResult>;
	withManagedMove(
		intent: unknown,
		options?: import("@rolebook/sharing").DelegatedWriteOptions,
	): Promise<WriteResult>;
	lookupManagedDeleteReceipt(intent: unknown): Promise<Receipt | undefined>;
	lookupManagedMoveReceipt(intent: unknown): Promise<Receipt | undefined>;
}

export interface Receipt {
	readonly receiptId: string;
	readonly result: unknown;
	readonly metadata: {
		readonly schemaVersion: number;
		readonly evaluatedAt: string;
		readonly hierarchy?: { readonly links: readonly (Ref & { readonly linkRevision?: string })[] };
	};
	readonly sealedAt: string;
}

export interface ProtectedStructureFixture {
	forbidFlatEligibility(forbidden: boolean): void;
	admissionState(tenantId: string): Promise<string>;
	setOwner(tenantId: string, ref: Ref, subject: Ref): Promise<void>;
	installDestinationDeny(): Promise<void>;
	updateVersion(
		tx: { query(sql: string, params: readonly string[]): Promise<unknown> },
		tenantId: string,
		ref: Ref,
	): Promise<unknown>;
	issueWrite(
		tenantId: string,
		subject: Ref,
		actor: Ref,
		anchors: readonly Ref[],
		profile: Profile,
	): Promise<import("@rolebook/sharing").DelegatedWriteOptions>;
	/** `structure.create` as the operator; the application row starts at version `v1`. */
	create(tenantId: string, resource: Ref, parent: Ref | null): Promise<void>;
	/** Grant (or, with `undefined` role, revoke) a membership on `scope` through Sharing. */
	grant(tenantId: string, scope: Ref, subject: Ref, role: string, expiresAt?: Date): Promise<void>;
	revoke(tenantId: string, scope: Ref, subject: Ref): Promise<void>;
	/** Replace `subject`'s local identity projection row (eligible) in `tenantId`. */
	setIdentity(
		tenantId: string,
		subject: Ref,
		assignments: readonly Assignment[],
		expiresAt?: Date,
	): Promise<void>;
	writer(type: "folder" | "document", tenantId: string, actor: Ref): ProtectedStructureWriter;
	/** The stored link, or `undefined` when the resource is not placed. */
	link(
		tenantId: string,
		ref: Ref,
	): Promise<{ readonly parent: Ref | null; readonly height: number } | undefined>;
	/** The application row (`parentId` only for documents), or `undefined` when absent. */
	row(
		tenantId: string,
		ref: Ref,
	): Promise<
		| {
				readonly version: string;
				readonly parentId: string | null;
				readonly sharingRevision: string;
		  }
		| undefined
	>;
	/** The live Sharing owner row's incarnation. */
	incarnation(tenantId: string, ref: Ref): Promise<string>;
	/** Live owner, member, invitation and idempotency rows of the key. */
	liveSharingRows(tenantId: string, ref: Ref): Promise<number>;
	/** Receipts and outbox events of both writers in `tenantId`. */
	receipts(tenantId: string): Promise<number>;
	outbox(
		tenantId: string,
	): Promise<readonly { readonly kind: string; readonly payload: unknown }[]>;
	/**
	 * The next protected write's final seal statement waits `pauseMs`, then fails with the adapter's
	 * retryable conflict (PostgreSQL 40001, SQLite busy), after that attempt captured all of its
	 * evidence. `failedAt` is the wall time of the failure; `fired` whether it happened.
	 */
	failNextWriteSeal(pauseMs: number): { fired(): boolean; failedAt(): number };
	/**
	 * Runs `action` after the next protected write's preliminary read and before its write
	 * transaction starts. On a driver with one serialized connection the action instead starts at
	 * once, ahead of that write. Resolves once `action` settled.
	 */
	beforeNextWrite(action: () => Promise<void>): Promise<void>;
	/** Raw storage corruption: overwrite the stored subtree height of `ref`'s link. */
	corruptHeight(tenantId: string, ref: Ref, height: number): Promise<void>;
	/**
	 * When the storage keeps text bytes a driver may decode differently (SQLite), overwrite `ref`'s
	 * resource version with `version` raw; `undefined` when the engine cannot store such text.
	 */
	readonly rawVersion?: (tenantId: string, ref: Ref, version: string) => Promise<void>;
	/**
	 * With `rawVersion`: the code a move answers when a parent's stored version differs from its
	 * decoded text: denied where the driver decodes it differently (the exact decision read refuses
	 * that parent), a failed postcondition where it decodes it exactly (the versions differ).
	 */
	readonly rawVersionRefusal?: "PROTECTED_WRITE_DENIED" | "PROTECTED_WRITE_POSTCONDITION_FAILED";
	/** The document writer as before, plus a flat managed move descriptor (same journal). */
	writerWithFlatMove(tenantId: string, actor: Ref): ProtectedStructureWriter;
	/**
	 * Builds the document writer with one deliberate binding mismatch; each must throw a TypeError
	 * at construction. `bound` builds the correct one.
	 */
	construct(
		variant: "bound" | "epoch" | "unmanaged" | "foreign-sharing" | "not-a-control",
	): unknown;
	/** Whether the folder writer is also configured with a flat managed move descriptor. */
	readonly folderHasFlatMove: boolean;
	/** The next protected write waits `ms` immediately before its final seal. */
	delayBeforeSeal(ms: number): void;
	/** The next protected write pauses before its final seal until `release()`. */
	holdBeforeSeal(): { readonly reached: Promise<void>; release(): void };
	close(): Promise<void>;
}

export interface ProtectedStructureFactory {
	/** Fresh storage: both tenants enrolled and activated, roots not created yet. */
	create(options?: { guardedOwner?: boolean }): Promise<ProtectedStructureFixture>;
}

export interface ProtectedStructureCase {
	readonly name: string;
	run(): Promise<void>;
}

const { primary: A, secondary: B } = protectedStructureTenants;
const operator = protectedStructureOperator;
const user = (id: string): Ref => ({ type: "user", id });
const folder = (id: string): Ref => ({ type: "folder", id });
const document = (id: string): Ref => ({ type: "document", id });

function check(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(message);
}
/** A stored evidence link's reference (its link revision left out). */
const linkRef = (link: Ref | undefined) => (link ? { type: link.type, id: link.id } : undefined);
/** JSON with object keys sorted, so stored (jsonb) and built values compare by content. */
function canonical(value: unknown): string {
	return JSON.stringify(value, (_key, item: unknown) =>
		item && typeof item === "object" && !Array.isArray(item)
			? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
			: item,
	);
}
function same(actual: unknown, expected: unknown, message: string): void {
	const a = canonical(actual);
	const e = canonical(expected);
	if (a !== e) throw new Error(`${message}: expected ${e}, got ${a}`);
}

let keys = 0;
const key = (label: string) =>
	`structure-${label}-${++keys}-${Math.random().toString(36).slice(2)}`;

async function rejection(promise: Promise<unknown>): Promise<Record<string, unknown>> {
	try {
		await promise;
	} catch (error) {
		return error as Record<string, unknown>;
	}
	throw new Error("expected a refusal");
}

/**
 * Tenant A: r1 → f1 → {d1, s1 → d3}, r1 → f2, r2 → g2. Tenant B reuses r1 → f1 → d1 and adds r1 → fb,
 * so an id that crosses tenants names a resource that exists only on the other side.
 */
async function seed(f: ProtectedStructureFixture): Promise<void> {
	for (const tenantId of [A, B]) {
		await f.create(tenantId, folder("r1"), null);
		await f.create(tenantId, folder("f1"), folder("r1"));
		await f.create(tenantId, document("d1"), folder("f1"));
	}
	await f.create(A, folder("r2"), null);
	await f.create(A, folder("g2"), folder("r2"));
	await f.create(A, folder("f2"), folder("r1"));
	await f.create(A, folder("s1"), folder("f1"));
	await f.create(A, document("d3"), folder("s1"));
	await f.create(B, folder("fb"), folder("r1"));
}

async function parentExpectation(
	f: ProtectedStructureFixture,
	tenantId: string,
	ref: Ref,
	named = false,
) {
	const row = await f.row(tenantId, ref);
	return {
		...(named ? { type: ref.type } : {}),
		id: ref.id,
		incarnationId: await f.incarnation(tenantId, ref),
		version: row?.version ?? "v1",
	};
}

async function deleteIntent(f: ProtectedStructureFixture, tenantId: string, ref: Ref) {
	return {
		resource: ref,
		action: "delete",
		incarnationId: await f.incarnation(tenantId, ref),
		idempotencyKey: key("delete"),
		expectedVersion: (await f.row(tenantId, ref))?.version ?? "v1",
	};
}

async function moveIntent(
	f: ProtectedStructureFixture,
	tenantId: string,
	ref: Ref,
	from: Ref,
	to: Ref,
) {
	const version = (await f.row(tenantId, ref))?.version ?? "v1";
	// A folder is a recursive root type: its parents are named; a document's default to `folder`.
	const named = ref.type === "folder";
	return {
		resource: ref,
		action: "move",
		incarnationId: await f.incarnation(tenantId, ref),
		idempotencyKey: key("move"),
		expectedVersion: version,
		postVersion: `${version}-moved`,
		sourceParent: await parentExpectation(f, tenantId, from, named),
		destinationParent: await parentExpectation(f, tenantId, to, named),
	};
}

/** Nothing about the world changed and nothing was journaled. */
async function unchanged(
	f: ProtectedStructureFixture,
	tenantId: string,
	snapshot: Awaited<ReturnType<typeof capture>>,
) {
	same(await capture(f, tenantId, snapshot.refs), snapshot, "no effect");
}
async function capture(f: ProtectedStructureFixture, tenantId: string, refs: readonly Ref[]) {
	const state: unknown[] = [];
	for (const ref of refs)
		state.push([ref, await f.link(tenantId, ref), await f.row(tenantId, ref)]);
	return {
		refs,
		state,
		receipts: await f.receipts(tenantId),
		outbox: (await f.outbox(tenantId)).length,
	};
}
const WORLD_A = [
	folder("r1"),
	folder("f1"),
	folder("f2"),
	folder("s1"),
	document("d1"),
	document("d3"),
];

/** Identities for the authorization cases (each also needs the policy's narrow roles). */
async function structureActors(f: ProtectedStructureFixture) {
	const r1 = folder("r1");
	await f.setIdentity(A, user("bob"), [
		["doc_steward", r1, "self"],
		["doc_steward", r1, "descendants"],
		["folder_adder", folder("f2"), "self"],
	]);
	await f.setIdentity(A, user("dave"), [
		["doc_steward", r1, "self"],
		["doc_steward", r1, "descendants"],
		["folder_remover", folder("f1"), "self"],
	]);
	await f.setIdentity(A, user("frank"), [
		["doc_steward", r1, "self"],
		["doc_steward", r1, "descendants"],
		["folder_remover", folder("f1"), "self"],
		["folder_adder", folder("f2"), "self"],
	]);
}

export function protectedStructureContract(
	factory: ProtectedStructureFactory,
): readonly ProtectedStructureCase[] {
	const withFixture =
		(body: (f: ProtectedStructureFixture) => Promise<void>, options?: { guardedOwner?: boolean }) =>
		async (): Promise<void> => {
			const f = await factory.create(options);
			try {
				await seed(f);
				await body(f);
			} finally {
				await f.close();
			}
		};
	return [
		{
			name: "public delegated enrolled updates and deletes share the native transaction and replay",
			run: withFixture(async (f) => {
				const delegate = user("agent");
				await f.setIdentity(A, delegate, []);
				const writer = f.writer("document", A, delegate);
				for (const profile of [
					"protected.update",
					"managed.update",
					"managed.updates",
					"managed.delete",
				] as const) {
					const dispatch = await f.issueWrite(
						A,
						protectedStructureOperator,
						delegate,
						[folder("r1")],
						profile,
					);
					const ref = document(profile);
					await f.create(A, ref, folder("f1"));
					const idempotencyKey = key("write");
					const base = {
						resource: ref,
						incarnationId: await f.incarnation(A, ref),
						action: "delete",
						idempotencyKey,
					};
					const update = {
						...base,
						expectedVersion: "v1",
						postVersion: "v2",
						patch: { title: "after" },
					};
					const run = () => {
						switch (profile) {
							case "managed.delete":
								return writer.withManagedDelete({ ...base, expectedVersion: "v1" }, dispatch);
							case "managed.update":
								return writer.withManagedUpdate(update, dispatch);
							case "managed.updates":
								return writer.withManagedUpdates({ idempotencyKey, updates: [update] }, dispatch);
							case "protected.update":
								return writer.withAuthorizedTransaction(
									{ ...base, postVersion: "v2", payload: {} },
									dispatch,
									(g) => f.updateVersion(g.executor, A, ref),
								);
						}
					};
					const retry = profile === "managed.delete" ? f.failNextWriteSeal(1) : undefined;
					const applied = await run();
					if (retry) check(retry.fired(), "delegated delete retried");
					check(applied.attemptHandle, "sealed handle");
					f.forbidFlatEligibility(true);
					try {
						same(
							await writer.resolveOutcome(applied.attemptHandle),
							{ status: "receipt", receipt: applied.receipt },
							"enrolled recovery",
						);
					} finally {
						f.forbidFlatEligibility(false);
					}
					same(applied.status, "committed", profile);
					same((await run()).receipt, applied.receipt, "paired enrolled replay");
				}
			}),
		},
		{
			name: "public delegated enrolled move refuses a conditional or ownership-role deny on a descendant permission",
			run: withFixture(
				async (f) => {
					await structureActors(f);
					const subject = user("frank"),
						delegate = user("agent");
					await f.setIdentity(A, delegate, [["conditional_reader_deny", document("d3"), "self"]]);
					const dispatch = await f.issueWrite(A, subject, delegate, [folder("r1")], "managed.move");
					const writer = f.writer("document", A, delegate);
					const intent = await moveIntent(f, A, document("d1"), folder("f1"), folder("f2"));
					const baseline = await capture(f, A, WORLD_A);
					same(
						(await rejection(writer.withManagedMove(intent, dispatch))).code,
						"REFUSED",
						"conditional deny",
					);
					await unchanged(f, A, baseline);
					await f.setIdentity(A, delegate, []);
					await f.setOwner(A, document("d3"), delegate);
					same(
						(await rejection(writer.withManagedMove(intent, dispatch))).code,
						"REFUSED",
						"field-restricted owner deny",
					);
					await unchanged(f, A, baseline);
				},
				{ guardedOwner: true },
			),
		},
		{
			name: "public delegated enrolled move rolls back when the moved target inherits a new destination deny",
			run: withFixture(async (f) => {
				await structureActors(f);
				const delegate = user("agent"),
					subject = user("frank");
				await f.setIdentity(A, delegate, []);
				await f.grant(A, folder("f2"), delegate, "viewer");
				const intent = await moveIntent(f, A, document("d1"), folder("f1"), folder("f2"));
				const dispatch = await f.issueWrite(A, subject, delegate, [folder("r1")], "managed.move");
				const baseline = await capture(f, A, WORLD_A);
				await f.installDestinationDeny();
				same(
					(await rejection(f.writer("document", A, delegate).withManagedMove(intent, dispatch)))
						.code,
					"REFUSED",
					"post-move destination deny",
				);
				await unchanged(f, A, baseline);
			}),
		},
		{
			name: "public delegated enrolled move requires the subject subtree proof and every delegate veto",
			run: withFixture(async (f) => {
				const subject = user("frank"),
					delegate = user("agent");
				await structureActors(f);
				await f.setIdentity(A, delegate, []);
				const dispatch = await f.issueWrite(
					A,
					subject,
					delegate,
					[folder("r1"), folder("r2")],
					"managed.move",
				);
				const writer = f.writer("document", A, delegate);
				const input = await moveIntent(f, A, document("d1"), folder("f1"), folder("f2"));
				const baseline = await capture(f, A, WORLD_A);
				await f.setIdentity(A, delegate, [["document_blocked", document("d1"), "self"]]);
				same(
					(await rejection(writer.withManagedMove(input, dispatch))).code,
					"REFUSED",
					"delegate veto",
				);
				await unchanged(f, A, baseline);
				await f.setIdentity(A, delegate, [["doc_steward", folder("r1"), "descendants"]]);
				await f.setIdentity(A, subject, [
					["doc_steward", folder("f1"), "descendants"],
					["folder_remover", folder("f1"), "self"],
					["folder_adder", folder("f2"), "self"],
				]);
				same(
					(await rejection(writer.withManagedMove(input, dispatch))).code,
					"REFUSED",
					"common authority belongs to the subject",
				);
				await unchanged(f, A, baseline);
				await structureActors(f);
				await f.setIdentity(A, delegate, []);
				const disjoint = await moveIntent(f, A, document("d1"), folder("f1"), folder("g2"));
				await f.setIdentity(A, subject, [
					["structure_admin", folder("r1"), "descendants"],
					["structure_admin", folder("r2"), "descendants"],
					["tenant_operator", { type: "tenant_admin", id: "admin" }, "self"],
				]);
				same(
					(await rejection(writer.withManagedMove(disjoint, dispatch))).code,
					"REFUSED",
					"disjoint roots",
				);
				await unchanged(f, A, baseline);
				await structureActors(f);
				await f.setIdentity(
					A,
					delegate,
					Array.from(
						{ length: 256 },
						(_, i) => ["doc_steward", folder(`scope${i}`), "self"] as const,
					),
				);
				same(
					(await rejection(writer.withManagedMove(input, dispatch))).code,
					"UNAVAILABLE",
					"incomplete delegate evidence",
				);
				await unchanged(f, A, baseline);
				await f.setIdentity(A, delegate, []);
				const retry = f.failNextWriteSeal(1);
				const applied = await writer.withManagedMove(input, dispatch);
				check(retry.fired(), "delegated move retried");
				check(applied.attemptHandle, "move handle");
				const recovery = f.writerWithFlatMove(A, delegate);
				f.forbidFlatEligibility(true);
				try {
					same(
						await recovery.resolveOutcome(applied.attemptHandle),
						{ status: "receipt", receipt: applied.receipt },
						"enrolled move recovery",
					);
					await f.setIdentity(A, delegate, [], new Date(0));
					same(
						await recovery.resolveOutcome(applied.attemptHandle),
						{ status: "unknown" },
						"expired actor",
					);
					await f.setIdentity(A, delegate, []);
				} finally {
					f.forbidFlatEligibility(false);
				}

				same(applied.status, "committed", "composed move");
				same(
					(await writer.withManagedMove(input, dispatch)).receipt,
					applied.receipt,
					"paired replay",
				);
			}),
		},
		{
			name: "deletes a leaf: link, row and Sharing rows go, the parent's height is repaired, and a replay is the stored receipt",
			run: withFixture(async (f) => {
				const before = await f.link(A, folder("s1"));
				same(before, { parent: folder("f1"), height: 1 }, "s1 before");
				const intent = await deleteIntent(f, A, document("d3"));
				const writer = f.writer("document", A, operator);
				const first = await writer.withManagedDelete(intent);
				same(first.status, "committed", "status");
				same(first.receipt.metadata.schemaVersion, 2, "metadata version");
				same(
					linkRef(first.receipt.metadata.hierarchy?.links[0]),
					document("d3"),
					"evidence target",
				);
				same(linkRef(first.receipt.metadata.hierarchy?.links[1]), folder("s1"), "evidence parent");
				same(
					first.receipt.result,
					{
						deleted: true,
						resource: document("d3"),
						incarnationId: intent.incarnationId,
						version: "v1",
					},
					"result",
				);
				same(await f.link(A, document("d3")), undefined, "link removed");
				same(await f.row(A, document("d3")), undefined, "row removed");
				same(await f.liveSharingRows(A, document("d3")), 0, "sharing rows removed");
				same(await f.link(A, folder("s1")), { parent: folder("f1"), height: 0 }, "height repaired");
				same(
					(await f.outbox(A)).map((event) => event.kind),
					["protected.delete.committed"],
					"one outbox event",
				);
				const replay = await writer.withManagedDelete(intent);
				same(replay.status, "replayed", "replay status");
				same(replay.receipt, first.receipt, "replay is verbatim");
				same(await writer.lookupManagedDeleteReceipt(intent), first.receipt, "lookup is verbatim");
				same(await f.receipts(A), 1, "one receipt");
				same((await f.outbox(A)).length, 1, "no second event");
				// The other tenant's resource of the same id is untouched.
				check((await f.row(B, document("d1"))) !== undefined, "tenant B row kept");
			}),
		},
		{
			name: "refuses to delete a subtree root (hierarchy_not_leaf) with no effect, and deletes it bottom-up",
			run: withFixture(async (f) => {
				const snapshot = await capture(f, A, WORLD_A);
				const writer = f.writer("folder", A, operator);
				const error = await rejection(
					writer.withManagedDelete(await deleteIntent(f, A, folder("s1"))),
				);
				same(
					[error.code, error.refusal],
					["PROTECTED_WRITE_REFUSED", "hierarchy_not_leaf"],
					"refusal",
				);
				await unchanged(f, A, snapshot);
				same(
					(
						await f
							.writer("document", A, operator)
							.withManagedDelete(await deleteIntent(f, A, document("d3")))
					).status,
					"committed",
					"leaf first",
				);
				same(
					(await writer.withManagedDelete(await deleteIntent(f, A, folder("s1")))).status,
					"committed",
					"then its parent",
				);
				same(await f.link(A, folder("f1")), { parent: folder("r1"), height: 1 }, "f1 height");
			}),
		},
		{
			name: "moves a document to another parent: link, heights, version and parent column change; sharing identity stays; replay is verbatim",
			run: withFixture(async (f) => {
				const sharingBefore = (await f.row(A, document("d1")))?.sharingRevision;
				const intent = await moveIntent(f, A, document("d1"), folder("f1"), folder("f2"));
				const writer = f.writer("document", A, operator);
				const first = await writer.withManagedMove(intent);
				same(first.status, "committed", "status");
				same(first.receipt.metadata.schemaVersion, 2, "metadata version");
				same(
					linkRef(first.receipt.metadata.hierarchy?.links[1]),
					folder("f1"),
					"pre-move evidence",
				);
				same(await f.link(A, document("d1")), { parent: folder("f2"), height: 0 }, "link");
				same(
					await f.link(A, folder("f2")),
					{ parent: folder("r1"), height: 1 },
					"destination height",
				);
				same(
					await f.row(A, document("d1")),
					{ version: "v1-moved", parentId: "f2", sharingRevision: sharingBefore },
					"row",
				);
				const events = await f.outbox(A);
				same(events.length, 1, "one event");
				const payload = events[0]?.payload as Record<string, unknown>;
				same(
					[
						events[0]?.kind,
						payload.sourceParent,
						payload.destinationParent,
						payload.sharingRevision,
					],
					[
						"protected.move.committed",
						intent.sourceParent,
						intent.destinationParent,
						sharingBefore,
					],
					"event",
				);
				const replay = await writer.withManagedMove(intent);
				same([replay.status, replay.receipt], ["replayed", first.receipt], "replay");
				same(await writer.lookupManagedMoveReceipt(intent), first.receipt, "lookup");
				same(await f.receipts(A), 1, "one receipt");
			}),
		},
		{
			name: "moves within the parent chain and moves a whole subtree; descendants follow the moved link",
			run: withFixture(async (f) => {
				const documents = f.writer("document", A, operator);
				same(
					(
						await documents.withManagedMove(
							await moveIntent(f, A, document("d3"), folder("s1"), folder("f1")),
						)
					).status,
					"committed",
					"up the chain",
				);
				same(
					await f.link(A, folder("s1")),
					{ parent: folder("f1"), height: 0 },
					"old parent height",
				);
				await f.create(A, document("d4"), folder("s1"));
				const folders = f.writer("folder", A, operator);
				same(
					(
						await folders.withManagedMove(
							await moveIntent(f, A, folder("s1"), folder("f1"), folder("f2")),
						)
					).status,
					"committed",
					"subtree",
				);
				same(await f.link(A, folder("s1")), { parent: folder("f2"), height: 1 }, "moved subtree");
				same(
					await f.link(A, document("d4")),
					{ parent: folder("s1"), height: 0 },
					"descendant link kept",
				);
				same(await f.link(A, folder("f2")), { parent: folder("r1"), height: 2 }, "new path height");
				same(await f.link(A, folder("f1")), { parent: folder("r1"), height: 1 }, "old path height");
			}),
		},
		{
			name: "refuses a move into the moved resource's own subtree (hierarchy_cycle) with no effect",
			run: withFixture(async (f) => {
				const snapshot = await capture(f, A, WORLD_A);
				const error = await rejection(
					f
						.writer("folder", A, operator)
						.withManagedMove(await moveIntent(f, A, folder("f1"), folder("r1"), folder("s1"))),
				);
				same(
					[error.code, error.refusal],
					["PROTECTED_WRITE_REFUSED", "hierarchy_cycle"],
					"refusal",
				);
				await unchanged(f, A, snapshot);
			}),
		},
		{
			name: "refuses a move past 16 ancestors (ancestry_cap) and accepts one that ends at 16",
			run: withFixture(async (f) => {
				let parent = folder("r3");
				await f.create(A, parent, null);
				for (let depth = 1; depth <= 16; depth += 1) {
					const next = folder(`c${depth}`);
					await f.create(A, next, parent);
					parent = next;
				}
				const writer = f.writer("document", A, operator);
				const snapshot = await capture(f, A, [...WORLD_A, folder("c16")]);
				const error = await rejection(
					writer.withManagedMove(
						await moveIntent(f, A, document("d1"), folder("f1"), folder("c16")),
					),
				);
				same([error.code, error.refusal], ["PROTECTED_WRITE_REFUSED", "ancestry_cap"], "refusal");
				await unchanged(f, A, snapshot);
				same(
					(
						await writer.withManagedMove(
							await moveIntent(f, A, document("d1"), folder("f1"), folder("c15")),
						)
					).status,
					"committed",
					"sixteen ancestors fit",
				);
			}),
		},
		{
			name: "a stale target version, a stale parent version or incarnation, or a source that is not the stored parent fails the postcondition with no effect",
			run: withFixture(async (f) => {
				const snapshot = await capture(f, A, WORLD_A);
				const writer = f.writer("document", A, operator);
				const move = () => moveIntent(f, A, document("d1"), folder("f1"), folder("f2"));
				// Run one at a time: each is its own protected write.
				const cases: [string, () => Promise<unknown>][] = [
					[
						"target version",
						async () => writer.withManagedMove({ ...(await move()), expectedVersion: "v0" }),
					],
					[
						"destination version",
						async () => {
							const intent = await move();
							return writer.withManagedMove({
								...intent,
								destinationParent: { ...intent.destinationParent, version: "v0" },
							});
						},
					],
					[
						"source incarnation",
						async () => {
							const intent = await move();
							return writer.withManagedMove({
								...intent,
								sourceParent: { ...intent.sourceParent, incarnationId: "another" },
							});
						},
					],
					[
						"source is not the stored parent",
						async () =>
							writer.withManagedMove(
								await moveIntent(f, A, document("d1"), folder("f2"), folder("s1")),
							),
					],
					[
						"deletion version",
						async () =>
							writer.withManagedDelete({
								...(await deleteIntent(f, A, document("d1"))),
								expectedVersion: "v0",
							}),
					],
				];
				for (const [label, attempt] of cases) {
					const error = await rejection(attempt());
					same(
						[label, error.code],
						[label, "PROTECTED_WRITE_POSTCONDITION_FAILED"],
						"postcondition",
					);
				}
				await unchanged(f, A, snapshot);
			}),
		},
		{
			name: "a denial on the source parent, the destination parent, a descendant or the target rolls back everything",
			run: withFixture(async (f) => {
				await structureActors(f);
				const snapshot = await capture(f, A, WORLD_A);
				const move = () => moveIntent(f, A, document("d1"), folder("f1"), folder("f2"));
				for (const [label, actor] of [
					["source", "bob"],
					["destination", "dave"],
				] as const) {
					const error = await rejection(
						f.writer("document", A, user(actor)).withManagedMove(await move()),
					);
					same([label, error.code], [label, "PROTECTED_WRITE_DENIED"], "denied");
					await unchanged(f, A, snapshot);
				}
				// A descendant (d3, below the moved folder s1) carries a deny for the actor.
				const erin = [
					["structure_admin", folder("r1"), "self"],
					["structure_admin", folder("r1"), "descendants"],
				] as const;
				await f.setIdentity(A, user("erin"), [
					...erin,
					["document_blocked", document("d3"), "self"],
				]);
				const subtree = () => moveIntent(f, A, folder("s1"), folder("f1"), folder("f2"));
				const descendant = await rejection(
					f.writer("folder", A, user("erin")).withManagedMove(await subtree()),
				);
				same(descendant.code, "PROTECTED_WRITE_DENIED", "descendant denial");
				await unchanged(f, A, snapshot);
				// The target's own protected action: folder rights on f1 only.
				await f.setIdentity(A, user("ivan"), [["folder_remover", folder("f1"), "self"]]);
				const target = await rejection(
					f
						.writer("document", A, user("ivan"))
						.withManagedDelete(await deleteIntent(f, A, document("d1"))),
				);
				same(target.code, "PROTECTED_WRITE_DENIED", "target denial");
				await unchanged(f, A, snapshot);
				// Each protection is what refused: with the missing right the same moves commit.
				same(
					(await f.writer("document", A, user("frank")).withManagedMove(await move())).status,
					"committed",
					"source and destination rights",
				);
				await f.setIdentity(A, user("erin"), erin);
				same(
					(await f.writer("folder", A, user("erin")).withManagedMove(await subtree())).status,
					"committed",
					"no descendant deny",
				);
			}),
		},
		{
			name: "never crosses tenants: an id that exists only in the other tenant is absent, and the other tenant is untouched",
			run: withFixture(async (f) => {
				const snapshotA = await capture(f, A, WORLD_A);
				const snapshotB = await capture(f, B, [
					folder("r1"),
					folder("f1"),
					folder("fb"),
					document("d1"),
				]);
				const intent = await moveIntent(f, A, document("d1"), folder("f1"), folder("f1"));
				const crossing = {
					...intent,
					destinationParent: await parentExpectation(f, B, folder("fb")),
				};
				const writer = f.writer("document", A, operator);
				same(
					(await rejection(writer.withManagedMove(crossing))).code,
					"PROTECTED_WRITE_DENIED",
					"move",
				);
				// Tenant B's incarnation of the same id is not tenant A's resource.
				const deletion = {
					...(await deleteIntent(f, A, document("d1"))),
					incarnationId: await f.incarnation(B, document("d1")),
				};
				same(
					(await rejection(writer.withManagedDelete(deletion))).code,
					"PROTECTED_WRITE_DENIED",
					"delete",
				);
				await unchanged(f, A, snapshotA);
				await unchanged(f, B, snapshotB);
				same(
					(await writer.withManagedDelete(await deleteIntent(f, A, document("d1")))).status,
					"committed",
					"own delete",
				);
				await unchanged(f, B, snapshotB);
			}),
		},
		{
			name: "an inherited membership expiring before the final seal rolls back the delete",
			run: withFixture(async (f) => {
				await f.grant(A, folder("r1"), user("gina"), "admin", new Date(Date.now() + 3_000));
				const snapshot = await capture(f, A, WORLD_A);
				f.delayBeforeSeal(4_000);
				const writer = f.writer("document", A, user("gina"));
				const error = await rejection(
					writer.withManagedDelete(await deleteIntent(f, A, document("d1"))),
				);
				same(error.code, "CONSISTENCY_UNAVAILABLE", "seal refusal");
				await unchanged(f, A, snapshot);
				// The expiry, not the delay, refused: a lasting membership commits through the same delay.
				await f.grant(A, folder("r1"), user("gina"), "admin");
				f.delayBeforeSeal(4_000);
				same(
					(await writer.withManagedDelete(await deleteIntent(f, A, document("d1")))).status,
					"committed",
					"no expiry",
				);
			}),
		},
		{
			name: "the actor's own membership on the target expiring before the final seal rolls back the delete",
			run: withFixture(async (f) => {
				await f.grant(A, folder("r1"), user("gina"), "admin");
				// A direct membership on the target is part of its exact evidence, whatever its role.
				await f.grant(A, document("d1"), user("gina"), "viewer", new Date(Date.now() + 3_000));
				const snapshot = await capture(f, A, WORLD_A);
				const writer = f.writer("document", A, user("gina"));
				f.delayBeforeSeal(4_000);
				const error = await rejection(
					writer.withManagedDelete(await deleteIntent(f, A, document("d1"))),
				);
				same(error.code, "CONSISTENCY_UNAVAILABLE", "seal refusal");
				await unchanged(f, A, snapshot);
				// The same membership expiring well after the seal: the write commits through the delay.
				await f.grant(A, document("d1"), user("gina"), "viewer", new Date(Date.now() + 600_000));
				f.delayBeforeSeal(4_000);
				same(
					(await writer.withManagedDelete(await deleteIntent(f, A, document("d1")))).status,
					"committed",
					"expiry after the seal",
				);
			}),
		},
		{
			name: "a local identity expiring before the final seal rolls back the move",
			run: withFixture(async (f) => {
				const snapshot = await capture(f, A, WORLD_A);
				await f.setIdentity(
					A,
					user("hank"),
					[
						["structure_admin", folder("r1"), "self"],
						["structure_admin", folder("r1"), "descendants"],
					],
					new Date(Date.now() + 3_000),
				);
				f.delayBeforeSeal(4_000);
				const writer = f.writer("document", A, user("hank"));
				const move = () => moveIntent(f, A, document("d1"), folder("f1"), folder("f2"));
				const error = await rejection(writer.withManagedMove(await move()));
				same(error.code, "CONSISTENCY_UNAVAILABLE", "seal refusal");
				await unchanged(f, A, snapshot);
				await f.setIdentity(A, user("hank"), [
					["structure_admin", folder("r1"), "self"],
					["structure_admin", folder("r1"), "descendants"],
				]);
				f.delayBeforeSeal(4_000);
				same((await writer.withManagedMove(await move())).status, "committed", "no expiry");
			}),
		},
		{
			name: "a retryable conflict reruns the whole attempt and commits once with freshly captured evidence",
			run: withFixture(async (f) => {
				// The first attempt fails at its seal, after it captured every piece of evidence.
				const failure = f.failNextWriteSeal(300);
				const result = await f
					.writer("document", A, operator)
					.withManagedMove(await moveIntent(f, A, document("d1"), folder("f1"), folder("f2")));
				check(failure.fired(), "the first attempt failed");
				same(result.status, "committed", "status");
				// The committed evidence was read after the failed attempt ended.
				check(
					Date.parse(result.receipt.metadata.evaluatedAt) >= failure.failedAt() - 50,
					`fresh evaluation (${result.receipt.metadata.evaluatedAt} after ${new Date(failure.failedAt()).toISOString()})`,
				);
				check(Date.parse(result.receipt.sealedAt) >= failure.failedAt() - 50, "fresh seal");
				same(await f.receipts(A), 1, "one receipt");
				same((await f.outbox(A)).length, 1, "one event");
			}),
		},
		{
			name: "the protected action is decided on the target even when the hierarchy allows, and before any structural refusal",
			run: withFixture(async (f) => {
				await f.setIdentity(A, user("kim"), [
					["structure_deleter", folder("r1"), "self"],
					["structure_deleter", folder("r1"), "descendants"],
				]);
				const snapshot = await capture(f, A, WORLD_A);
				const purge = async (ref: Ref) => ({ ...(await deleteIntent(f, A, ref)), action: "purge" });
				// kim passes every hierarchy delete check but lacks the `purge` action itself.
				const leaf = await rejection(
					f.writer("document", A, user("kim")).withManagedDelete(await purge(document("d1"))),
				);
				same(leaf.code, "PROTECTED_WRITE_DENIED", "target action denied");
				// A subtree root would be refused `hierarchy_not_leaf`; the denial comes first.
				const root = await rejection(
					f.writer("folder", A, user("kim")).withManagedDelete(await purge(folder("s1"))),
				);
				same(root.code, "PROTECTED_WRITE_DENIED", "denied before the structural refusal");
				await unchanged(f, A, snapshot);
				// With the action she holds, the same leaf deletes and the root is refused.
				const folderRoot = await rejection(
					f
						.writer("folder", A, user("kim"))
						.withManagedDelete(await deleteIntent(f, A, folder("s1"))),
				);
				same(
					[folderRoot.code, folderRoot.refusal],
					["PROTECTED_WRITE_REFUSED", "hierarchy_not_leaf"],
					"refusal for an authorized actor",
				);
				same(
					(
						await f
							.writer("document", A, user("kim"))
							.withManagedDelete(await deleteIntent(f, A, document("d1")))
					).status,
					"committed",
					"allowed action",
				);
			}),
		},
		{
			name: "a move is re-decided on the destination chain: authority that holds only on the old chain is denied",
			run: withFixture(async (f) => {
				const placement = [
					"tenant_operator",
					{ type: "tenant_admin", id: "admin" },
					"self",
				] as const;
				const base = [
					placement,
					["doc_steward", folder("r1"), "self"],
					["doc_steward", folder("r1"), "descendants"],
					["folder_remover", folder("f1"), "self"],
					["folder_adder", folder("g2"), "self"],
				] as const;
				await f.setIdentity(A, user("liam"), base);
				const snapshot = await capture(f, A, [...WORLD_A, folder("g2")]);
				const move = () => moveIntent(f, A, document("d1"), folder("f1"), folder("g2"));
				// Every hierarchy check and the move proof allow (root placement, no common ancestor),
				// but liam's `document:move` reaches the document only through r1.
				const error = await rejection(
					f.writer("document", A, user("liam")).withManagedMove(await move()),
				);
				same(error.code, "PROTECTED_WRITE_DENIED", "denied on the new chain");
				await unchanged(f, A, snapshot);
				await f.setIdentity(A, user("liam"), [
					...base,
					["doc_steward", folder("r2"), "descendants"],
				]);
				same(
					(await f.writer("document", A, user("liam")).withManagedMove(await move())).status,
					"committed",
					"allowed on the new chain",
				);
			}),
		},
		{
			name: "a source that is not the stored parent is refused alike whether or not it exists, without a parent column",
			run: withFixture(async (f) => {
				const snapshot = await capture(f, A, WORLD_A);
				const writer = f.writer("folder", A, operator);
				for (const [label, source] of [
					["an existing folder", await parentExpectation(f, A, folder("f2"), true)],
					["an absent id", { type: "folder", id: "nowhere", incarnationId: "x", version: "v1" }],
				] as const) {
					const intent = await moveIntent(f, A, folder("s1"), folder("f1"), folder("r2"));
					const error = await rejection(
						writer.withManagedMove({ ...intent, sourceParent: source }),
					);
					same([label, error.code], [label, "PROTECTED_WRITE_POSTCONDITION_FAILED"], "refused");
				}
				await unchanged(f, A, snapshot);
			}),
		},
		{
			name: "a writer that also has a flat move descriptor never applies it on an enrolled tenant",
			run: withFixture(async (f) => {
				check(f.folderHasFlatMove, "the folder writer is configured with a flat move descriptor");
				// A recursive move names `folder` parents, which the flat descriptor would refuse.
				same(
					(
						await f
							.writer("folder", A, operator)
							.withManagedMove(await moveIntent(f, A, folder("s1"), folder("f1"), folder("g2")))
					).status,
					"committed",
					"recursive enrolled move",
				);
				same(await f.link(A, folder("s1")), { parent: folder("g2"), height: 1 }, "moved");
			}),
		},
		{
			name: "construction refuses a hierarchy option that is not this deployment's own",
			run: withFixture(async (f) => {
				check(f.construct("bound") !== undefined, "the bound writer constructs");
				for (const variant of ["epoch", "unmanaged", "foreign-sharing", "not-a-control"] as const) {
					let thrown: unknown;
					try {
						f.construct(variant);
					} catch (error) {
						thrown = error;
					}
					same([variant, (thrown as Error | undefined)?.name], [variant, "TypeError"], "refused");
				}
			}),
		},
		{
			name: "a concurrent commit of the same intent before the write starts returns the stored receipt from inside the write",
			run: withFixture(async (f) => {
				const intent = await deleteIntent(f, A, document("d3"));
				const writer = f.writer("document", A, operator);
				let first: Awaited<ReturnType<ProtectedStructureWriter["withManagedDelete"]>> | undefined;
				const settled = f.beforeNextWrite(async () => {
					first = await writer.withManagedDelete(intent);
				});
				const second = await writer.withManagedDelete(intent);
				await settled;
				check(first !== undefined, "the concurrent write committed");
				same(first.status, "committed", "first commits");
				same([second.status, second.receipt], ["replayed", first.receipt], "second replays");
				same(await f.receipts(A), 1, "one receipt");
				same((await f.outbox(A)).length, 1, "one event");
			}),
		},
		{
			name: "a membership the move proof relied on, outside the moved resource's chain, expiring before the seal rolls back",
			run: withFixture(async (f) => {
				await f.grant(A, folder("r1"), user("gina"), "admin");
				await f.grant(A, folder("r2"), user("gina"), "viewer", new Date(Date.now() + 3_000));
				const snapshot = await capture(f, A, WORLD_A);
				const writer = f.writer("document", A, user("gina"));
				const move = () => moveIntent(f, A, document("d1"), folder("f1"), folder("f2"));
				f.delayBeforeSeal(4_000);
				const error = await rejection(writer.withManagedMove(await move()));
				same(error.code, "CONSISTENCY_UNAVAILABLE", "seal refusal");
				await unchanged(f, A, snapshot);
				await f.grant(A, folder("r2"), user("gina"), "viewer");
				f.delayBeforeSeal(4_000);
				same((await writer.withManagedMove(await move())).status, "committed", "no expiry");
			}),
		},
		{
			name: "delegated enrolled structural corruption is confirmed and quarantined",
			run: withFixture(async (f) => {
				const agent = user("agent");
				await f.setIdentity(A, agent, []);
				const options = await f.issueWrite(A, operator, agent, [folder("r1")], "managed.move");
				const intent = await moveIntent(f, A, folder("s1"), folder("f1"), folder("f2"));
				await f.corruptHeight(A, folder("s1"), 0);
				same(
					(await rejection(f.writer("folder", A, agent).withManagedMove(intent, options))).code,
					"UNAVAILABLE",
					"corruption",
				);
				same(await f.admissionState(A), "quarantined", "confirmed corruption");
			}),
		},
		{
			name: "a moved row whose stored height disagrees with its children is corruption, not a placement",
			run: withFixture(async (f) => {
				// s1 holds d3, so its true height is 1.
				await f.corruptHeight(A, folder("s1"), 0);
				const snapshot = await capture(f, A, WORLD_A);
				const error = await rejection(
					f
						.writer("folder", A, operator)
						.withManagedMove(await moveIntent(f, A, folder("s1"), folder("f1"), folder("f2"))),
				);
				same([error.code, error.reason], ["HIERARCHY_UNAVAILABLE", "corrupt"], "corrupt");
				await unchanged(f, A, snapshot);
			}),
		},
		{
			name: "a parent version is compared on its stored bytes",
			run: withFixture(async (f) => {
				if (!f.rawVersion) return;
				await f.rawVersion(A, folder("f2"), "v1\u0000x");
				const snapshot = await capture(f, A, [folder("f1"), folder("f2"), document("d1")]);
				const intent = await moveIntent(f, A, document("d1"), folder("f1"), folder("f2"));
				const error = await rejection(
					f.writer("document", A, operator).withManagedMove({
						...intent,
						destinationParent: { ...intent.destinationParent, version: "v1" },
					}),
				);
				same(error.code, f.rawVersionRefusal, "the refusing check");
				same(await f.receipts(A), snapshot.receipts, "no receipt");
				same(await f.link(A, document("d1")), { parent: folder("f1"), height: 0 }, "not moved");
			}),
		},
		{
			name: "a move to the current parent is decided first, then refused hierarchy_exists",
			run: withFixture(async (f) => {
				const snapshot = await capture(f, A, WORLD_A);
				const stay = () => moveIntent(f, A, document("d1"), folder("f1"), folder("f1"));
				const refused = await rejection(
					f.writer("document", A, operator).withManagedMove(await stay()),
				);
				same(
					[refused.code, refused.refusal],
					["PROTECTED_WRITE_REFUSED", "hierarchy_exists"],
					"refused after authorization",
				);
				// An actor without the protected action learns nothing: denied, not refused.
				await f.setIdentity(A, user("ivan"), [["folder_remover", folder("f1"), "self"]]);
				const denied = await rejection(
					f.writer("document", A, user("ivan")).withManagedMove(await stay()),
				);
				same(denied.code, "PROTECTED_WRITE_DENIED", "denied before the refusal");
				await unchanged(f, A, snapshot);
			}),
		},
		{
			name: "adding a flat move descriptor keeps an enrolled move's receipt key: it still replays",
			run: withFixture(async (f) => {
				const intent = await moveIntent(f, A, document("d1"), folder("f1"), folder("f2"));
				const first = await f.writer("document", A, operator).withManagedMove(intent);
				same(first.status, "committed", "committed before the descriptor was added");
				const both = f.writerWithFlatMove(A, operator);
				const replay = await both.withManagedMove(intent);
				same([replay.status, replay.receipt], ["replayed", first.receipt], "replays verbatim");
				same(await both.lookupManagedMoveReceipt(intent), first.receipt, "lookup");
				same(await f.receipts(A), 1, "one receipt");
			}),
		},
		{
			name: "a move racing a revocation on its chain never commits on revoked authority",
			run: withFixture(async (f) => {
				await f.grant(A, folder("r1"), user("gina"), "admin");
				const hold = f.holdBeforeSeal();
				const intent = await moveIntent(f, A, document("d1"), folder("f1"), folder("f2"));
				let moveSettled = 0;
				let revokeSettled = 0;
				const move = f
					.writer("document", A, user("gina"))
					.withManagedMove(intent)
					.then(
						(value) => ({ ok: true as const, value }),
						(error: unknown) => ({ ok: false as const, error }),
					)
					.finally(() => {
						moveSettled = performance.now();
					});
				await hold.reached;
				// The revocation may also be refused while the move holds the writer (a busy or
				// serialization conflict exhausting its retries): that is a closed refusal, never a
				// commit between the move's decision and its commit. It is then sent again.
				const revoke = f
					.revoke(A, folder("r1"), user("gina"))
					.then(
						() => undefined,
						(error: unknown) => error as { code?: unknown; reason?: unknown },
					)
					.finally(() => {
						revokeSettled = performance.now();
					});
				await new Promise((resolve) => setTimeout(resolve, 300));
				hold.release();
				const [outcome, revokeError] = await Promise.all([move, revoke]);
				if (revokeError !== undefined) {
					same(
						[revokeError.code, revokeError.reason],
						["HIERARCHY_UNAVAILABLE", "serialization_conflict"],
						"concurrent revocation refused closed",
					);
					await f.revoke(A, folder("r1"), user("gina"));
				}
				if (outcome.ok) {
					same(outcome.value.status, "committed", "status");
					// The revocation could not commit between the move's decision and its commit.
					if (revokeError === undefined)
						check(revokeSettled >= moveSettled, "revocation ordered after the move");
					same(await f.link(A, document("d1")), { parent: folder("f2"), height: 0 }, "moved");
				} else {
					const code = (outcome.error as { code?: unknown }).code;
					check(
						code === "PROTECTED_WRITE_DENIED" || code === "HIERARCHY_UNAVAILABLE",
						`refused after the revocation (${String(code)})`,
					);
					same(await f.link(A, document("d1")), { parent: folder("f1"), height: 0 }, "not moved");
					same(await f.receipts(A), 0, "no receipt");
				}
				// Afterwards the revoked authority is gone for good.
				const back = outcome.ok
					? await moveIntent(f, A, document("d1"), folder("f2"), folder("f1"))
					: { ...intent, idempotencyKey: key("again") };
				same(
					(await rejection(f.writer("document", A, user("gina")).withManagedMove(back))).code,
					"PROTECTED_WRITE_DENIED",
					"later move denied",
				);
			}),
		},
	];
}
