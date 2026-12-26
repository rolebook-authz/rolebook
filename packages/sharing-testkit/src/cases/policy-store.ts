import type { PolicyAuditEvent, PolicyStore, StoredPolicyVersion } from "@rolebook/sharing";
import {
	MAX_AUDIT_CURSOR_LENGTH,
	MAX_AUDIT_EVENT_ID_LENGTH,
	MAX_OPAQUE_ID_LENGTH,
	MAX_POLICY_COUNTER,
	MAX_POLICY_CURSOR_LENGTH,
	POLICY_DIGEST,
	parseCounter,
	validAuditEventId,
	validOpaqueId,
} from "@rolebook/sharing";
import type { PolicyStoreContractFactory } from "../policy-fixtures.js";
import { equal, rejectsWithInvalidCursor } from "../support.js";

const actor = Object.freeze({ type: "user", id: "owner" });
const now = new Date("2025-01-01T00:00:00.000Z");

function audit(id: string, action: PolicyAuditEvent["action"], occurredAt = now): PolicyAuditEvent {
	return Object.freeze({ id, action, actor, occurredAt });
}

function version(digest: string, document = '{"resources":{},"roles":{}}'): StoredPolicyVersion {
	return Object.freeze({ digest, document, createdAt: now, createdBy: actor });
}

const digestA = `sha256:${"aa".repeat(32)}`;
const digestB = `sha256:${"bb".repeat(32)}`;
const digestC = `sha256:${"cc".repeat(32)}`;

/** One list method of the policy store, reduced to what every page has. */
interface ListMethod {
	readonly name: "listVersions" | "listActivations" | "listAudit" | "listTenantsWithCustomRoles";
	/** What the first-party stores call its cursors: the SQL stores first, then the memory store. */
	readonly cursorKinds: readonly string[];
	/** The fields of a first-party cursor's payload, each with a check that it is in a form they issue. */
	readonly cursorFields: Readonly<Record<string, (value: unknown) => boolean>>;
	page(
		store: PolicyStore,
		cursor?: string,
	): Promise<{ readonly items: readonly unknown[]; readonly nextCursor?: string }>;
}

/**
 * Whether the value is `now` as the first-party stores write an instant in text: `toISOString()`, or
 * PostgreSQL's six fractional digits, which it issues only when they do not end in `000`.
 */
function isInstantText(value: unknown): boolean {
	return (
		typeof value === "string" &&
		value.replace(/(\.\d{3})(?!000)\d{3}Z$/, "$1Z") === now.toISOString()
	);
}

const listMethods: readonly ListMethod[] = [
	{
		name: "listVersions",
		cursorKinds: ["version", "versions"],
		cursorFields: {
			createdAt: isInstantText,
			digest: (value) => typeof value === "string" && POLICY_DIGEST.test(value),
		},
		async page(store, cursor) {
			const { versions: items, ...rest } = await store.listVersions(firstOf(cursor));
			return { items, ...rest };
		},
	},
	{
		name: "listActivations",
		cursorKinds: ["activation", "activations"],
		cursorFields: { generation: (value) => parseCounter(value) !== undefined },
		async page(store, cursor) {
			const { activations: items, ...rest } = await store.listActivations(firstOf(cursor));
			return { items, ...rest };
		},
	},
	{
		name: "listAudit",
		cursorKinds: ["audit"],
		cursorFields: {
			// Text on PostgreSQL and SQLite, epoch milliseconds in the memory store.
			occurredAt: (value) => value === now.getTime() || isInstantText(value),
			id: validAuditEventId,
		},
		async page(store, cursor) {
			const { events: items, ...rest } = await store.listAudit(firstOf(cursor));
			return { items, ...rest };
		},
	},
	{
		name: "listTenantsWithCustomRoles",
		cursorKinds: ["tenant", "tenants"],
		cursorFields: { tenantId: validOpaqueId },
		async page(store, cursor) {
			const { tenantIds: items, ...rest } = await store.listTenantsWithCustomRoles(firstOf(cursor));
			return { items, ...rest };
		},
	},
];

function firstOf(cursor: string | undefined) {
	return { limit: 1, ...(cursor === undefined ? {} : { cursor }) };
}

/** Two rows for every list method, so each one has a second page. */
async function populate(store: PolicyStore): Promise<void> {
	for (const [index, digest] of [digestA, digestB].entries()) {
		await store.saveVersion({
			version: version(digest),
			audit: audit(`cursor-save-${index}`, "policy.version_saved"),
		});
		await store.activate({
			digest,
			expectedGeneration: String(index),
			activatedAt: now,
			activatedBy: actor,
			audit: audit(`cursor-activate-${index}`, "policy.activated"),
		});
	}
	for (const tenantId of ["cursor-a", "cursor-b"])
		await store.writeTenantRole({
			expectedRevision: "0",
			expectedGeneration: "2",
			role: {
				tenantId,
				resourceType: "project",
				name: "custom:reader",
				template: "project_viewer",
				rules: "[]",
				createdAt: now,
				createdBy: actor,
				updatedAt: now,
				updatedBy: actor,
			},
			audit: { ...audit(`cursor-role-${tenantId}`, "custom_role.defined"), tenantId },
		});
}

/** Values no store issues for a field of its cursors, by the name the first-party stores use. */
const unissuedFields: Readonly<Record<string, (issued: unknown) => readonly unknown[]>> = {
	// An instant is text on PostgreSQL and SQLite, and epoch milliseconds in the memory store's audit.
	createdAt: unissuedInstants,
	occurredAt: unissuedInstants,
	digest: () => ["not-a-digest", digestA.toUpperCase(), digestA.slice(0, -1)],
	generation: () => [
		"soon",
		"01",
		"-1",
		"1.5",
		" 1",
		"1e3",
		2,
		(MAX_POLICY_COUNTER + 1n).toString(),
	],
	id: () => ["\u0001".repeat(MAX_AUDIT_EVENT_ID_LENGTH), 7],
	tenantId: () => ["t".repeat(MAX_OPAQUE_ID_LENGTH + 1), 7],
};

/** Instants in forms no store issues, for a field that holds text or epoch milliseconds. */
function unissuedInstants(issued: unknown): readonly unknown[] {
	const text = now.toISOString();
	return typeof issued === "number"
		? [now.getTime() + 0.5, 8_640_000_000_000_001, text]
		: [
				"yesterday",
				"2025",
				text.replace(/\.\d{3}Z$/, "Z"),
				text.replace("Z", "+00:00"),
				now.getTime(),
			];
}

interface Envelope {
	readonly v: 1;
	readonly kind: string;
	readonly payload: Readonly<Record<string, unknown>>;
}

function seal(value: unknown): string {
	return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function plainObject(value: unknown): value is Readonly<Record<string, unknown>> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactly(value: object, keys: readonly string[]): boolean {
	return (
		Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
	);
}

/** Whether the payload has exactly the fields of this method's cursors, each in a form they issue. */
function hasIssuedFields(method: ListMethod, payload: unknown): boolean {
	const fields = Object.entries(method.cursorFields);
	return (
		plainObject(payload) &&
		hasExactly(
			payload,
			fields.map(([field]) => field),
		) &&
		fields.every(([field, isIssued]) => isIssued(payload[field]))
	);
}

/** The parts of `issued` when it is exactly what a first-party store issues for this method. */
function firstPartyEnvelope(method: ListMethod, issued: string): Envelope | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(Buffer.from(issued, "base64url").toString("utf8"));
	} catch {
		return undefined;
	}
	return plainObject(parsed) &&
		hasExactly(parsed, ["v", "kind", "payload"]) &&
		parsed.v === 1 &&
		method.cursorKinds.some((kind) => kind === parsed.kind) &&
		hasIssuedFields(method, parsed.payload) &&
		seal(parsed) === issued
		? (parsed as unknown as Envelope)
		: undefined;
}

/**
 * Cursors the store must refuse. A cursor is opaque, so a custom store is given only values that are
 * no cursor in any format. When `issued` is a first-party cursor, its format is known, and the store
 * is also given ones that do not decode, and ones it could have issued but for one part.
 */
function refusedCursors(method: ListMethod, issued: string): readonly unknown[] {
	const universal = ["", "c".repeat(MAX_POLICY_CURSOR_LENGTH + 1), 42, null];
	const envelope = firstPartyEnvelope(method, issued);
	if (!envelope) return universal;
	const { payload } = envelope;
	const changed: unknown[] = [null, [], { ...envelope, v: 2 }, { ...envelope, kind: "other" }];
	for (const other of [undefined, null, "text", [], {}])
		changed.push({ ...envelope, payload: other });
	for (const [field, value] of Object.entries(payload))
		for (const replaced of [undefined, null, "", {}, ...(unissuedFields[field]?.(value) ?? [])])
			changed.push({ ...envelope, payload: { ...payload, [field]: replaced } });
	const malformed = ["%%%", issued.slice(0, -4), ...changed.map(seal)];
	return [...universal, ...malformed.filter((candidate) => candidate !== issued)];
}

export interface PolicyStoreCase {
	readonly name: string;
	run(factory: PolicyStoreContractFactory): Promise<void>;
}

export const policyStoreCases: readonly PolicyStoreCase[] = [
	{
		name: "S1 generations increase by exactly one",
		async run(factory) {
			const { store } = await factory.create();
			const first = version(digestA);
			const second = version(digestB);
			equal(
				await store.saveVersion({
					version: first,
					audit: audit("s1-save-a", "policy.version_saved"),
				}),
				"saved",
				"the first version is stored",
			);
			equal(
				await store.saveVersion({
					version: second,
					audit: audit("s1-save-b", "policy.version_saved"),
				}),
				"saved",
				"the second version is stored",
			);
			const one = await store.activate({
				digest: first.digest,
				expectedGeneration: "0",
				activatedAt: now,
				activatedBy: actor,
				audit: audit("s1-act-a", "policy.activated"),
			});
			const two = await store.activate({
				digest: second.digest,
				expectedGeneration: "1",
				activatedAt: now,
				activatedBy: actor,
				audit: audit("s1-act-b", "policy.activated"),
			});
			equal(one.status, "activated", "the empty store activates generation 1");
			equal(two.status, "activated", "the next activation is generation 2");
			if (one.status !== "activated" || two.status !== "activated") return;
			equal(one.generation, "1", "the first activation is generation 1");
			equal(
				BigInt(two.generation) - BigInt(one.generation),
				1n,
				"each activation increases the generation by exactly one",
			);
		},
	},
	{
		name: "S2 activate precedence is conflict, already_active, not_found, exhausted",
		async run(factory) {
			const { store, setCounters } = await factory.create();
			const stored = version(digestA);
			await store.saveVersion({ version: stored, audit: audit("s2-save", "policy.version_saved") });
			const conflict = await store.activate({
				digest: stored.digest,
				expectedGeneration: "9",
				activatedAt: now,
				activatedBy: actor,
				audit: audit("s2-conflict", "policy.activated"),
			});
			equal(
				conflict.status,
				"conflict",
				"a mismatched generation conflicts before any other outcome",
			);
			if (conflict.status === "conflict")
				equal(conflict.generation, "0", "conflict reports the current generation");
			const activated = await store.activate({
				digest: stored.digest,
				expectedGeneration: "0",
				activatedAt: now,
				activatedBy: actor,
				audit: audit("s2-activate", "policy.activated"),
			});
			equal(activated.status, "activated", "the matching generation activates");
			const again = await store.activate({
				digest: stored.digest,
				expectedGeneration: "1",
				activatedAt: now,
				activatedBy: actor,
				audit: audit("s2-again", "policy.activated"),
			});
			equal(again.status, "already_active", "the active digest is already active");
			const missing = await store.activate({
				digest: digestC,
				expectedGeneration: "1",
				activatedAt: now,
				activatedBy: actor,
				audit: audit("s2-missing", "policy.activated"),
			});
			equal(missing.status, "not_found", "an unknown digest is not found");
			await setCounters({ generation: MAX_POLICY_COUNTER.toString() });
			await store.saveVersion({
				version: version(digestB),
				audit: audit("s2-late", "policy.version_saved"),
			});
			const exhausted = await store.activate({
				digest: digestB,
				expectedGeneration: MAX_POLICY_COUNTER.toString(),
				activatedAt: now,
				activatedBy: actor,
				audit: audit("s2-exhausted", "policy.activated"),
			});
			equal(exhausted.status, "exhausted", "the maximum generation cannot advance");
			equal(
				(await store.readActivePointer()).generation,
				MAX_POLICY_COUNTER.toString(),
				"exhaustion leaves the pointer unchanged",
			);
		},
	},
	{
		name: "S3 versions are immutable",
		async run(factory) {
			const { store } = await factory.create();
			const stored = version(digestA, '{"resources":{},"roles":{"keep":true}}');
			equal(
				await store.saveVersion({
					version: stored,
					audit: audit("s3-save", "policy.version_saved"),
				}),
				"saved",
				"the version is stored once",
			);
			equal(
				await store.saveVersion({
					version: { ...stored, document: "{}" },
					audit: audit("s3-again", "policy.version_saved"),
				}),
				"exists",
				"a second save of the same digest does not replace the document",
			);
			equal(
				(await store.readVersion({ digest: stored.digest }))?.document,
				stored.document,
				"the original document is still stored",
			);
		},
	},
	{
		name: "S4 writeTenantRole check order",
		async run(factory) {
			const { store } = await factory.create();
			const role = (name: `custom:${string}`) => ({
				tenantId: "tenant_a",
				resourceType: "project",
				name,
				template: "viewer",
				rules: "[]",
				createdAt: now,
				createdBy: actor,
				updatedAt: now,
				updatedBy: actor,
			});
			await store.writeTenantRole({
				role: role("custom:gone"),
				expectedRevision: "0",
				expectedGeneration: "0",
				audit: audit("s4-define", "custom_role.defined"),
			});
			await store.deleteTenantRole({
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:gone",
				expectedRevision: "1",
				deletedAt: now,
				deletedBy: actor,
				audit: audit("s4-delete", "custom_role.deleted"),
			});
			equal(
				(
					await store.writeTenantRole({
						role: role("custom:gone"),
						expectedRevision: "0",
						expectedGeneration: "9",
						audit: audit("s4-retired", "custom_role.defined"),
					})
				).status,
				"retired",
				"a tombstone is retired before the generation or the revision is compared",
			);
			for (let index = 0; index < 32; index += 1) {
				const written = await store.writeTenantRole({
					role: role(`custom:r${index}`),
					expectedRevision: String(index + 2),
					expectedGeneration: "0",
					audit: audit(`s4-live-${index}`, "custom_role.defined"),
				});
				equal(written.status, "applied", `custom role ${index} is stored`);
			}
			equal(
				(
					await store.writeTenantRole({
						role: role("custom:overflow"),
						expectedRevision: "0",
						expectedGeneration: "9",
						audit: audit("s4-many", "custom_role.defined"),
					})
				).status,
				"too_many",
				"too many live roles is reported before a generation conflict",
			);
			equal(
				(
					await store.writeTenantRole({
						role: role("custom:r0"),
						expectedRevision: "0",
						expectedGeneration: "9",
						audit: audit("s4-generation", "custom_role.defined"),
					})
				).status,
				"generation_conflict",
				"the generation is compared before the revision",
			);
			equal(
				(
					await store.writeTenantRole({
						role: role("custom:r0"),
						expectedRevision: "0",
						expectedGeneration: "0",
						audit: audit("s4-revision", "custom_role.defined"),
					})
				).status,
				"conflict",
				"a stale revision conflicts after the earlier checks pass",
			);
		},
	},
	{
		name: "S5 deleteTenantRole of a missing role is not_found",
		async run(factory) {
			const { store } = await factory.create();
			equal(
				(
					await store.deleteTenantRole({
						tenantId: "tenant_a",
						resourceType: "project",
						name: "custom:missing",
						expectedRevision: "4",
						deletedAt: now,
						deletedBy: actor,
						audit: audit("s5-delete", "custom_role.deleted"),
					})
				).status,
				"not_found",
				"a missing role is not_found before the revision is compared",
			);
		},
	},
	{
		name: "S6 audit is atomic with the write",
		async run(factory) {
			const { store, failNextAudit } = await factory.create();
			const stored = version(digestA);
			await failNextAudit();
			let rejected = false;
			try {
				await store.saveVersion({
					version: stored,
					audit: audit("s6-save", "policy.version_saved"),
				});
			} catch {
				rejected = true;
			}
			equal(rejected, true, "a failing audit insert rejects the save");
			equal(
				await store.readVersion({ digest: stored.digest }),
				undefined,
				"the rejected save stores nothing",
			);
			equal(
				await store.saveVersion({
					version: stored,
					audit: audit("s6-saved", "policy.version_saved"),
				}),
				"saved",
				"a later save commits",
			);
			await failNextAudit();
			rejected = false;
			try {
				await store.activate({
					digest: stored.digest,
					expectedGeneration: "0",
					activatedAt: now,
					activatedBy: actor,
					audit: audit("s6-activate", "policy.activated"),
				});
			} catch {
				rejected = true;
			}
			equal(rejected, true, "a failing audit insert rejects the activation");
			equal(
				(await store.readActivePointer()).generation,
				"0",
				"the rejected activation writes nothing",
			);
			equal(
				(await store.listAudit({ limit: 10 })).events.length,
				1,
				"only the committed save is audited",
			);
		},
	},
	{
		name: "S7 tenant reads are exact",
		async run(factory) {
			const { store } = await factory.create();
			await store.writeTenantRole({
				role: {
					tenantId: "tenant_a",
					resourceType: "project",
					name: "custom:reader",
					template: "viewer",
					rules: "[]",
					createdAt: now,
					createdBy: actor,
					updatedAt: now,
					updatedBy: actor,
				},
				expectedRevision: "0",
				expectedGeneration: "0",
				audit: audit("s7-define", "custom_role.defined"),
			});
			const other = await store.readTenantRoles({ tenantId: "tenant_b" });
			equal(other.revision, "0", "another tenant has no revision");
			equal(other.roles.length, 0, "another tenant has no rows");
			const own = await store.readTenantRoles({ tenantId: "tenant_a" });
			equal(
				own.roles.map((role) => role.name).join(","),
				"custom:reader",
				"the tenant reads only its own rows",
			);
		},
	},
	{
		name: "S8 exhaustion writes nothing",
		async run(factory) {
			const { store, setCounters } = await factory.create();
			const stored = version(digestA);
			await store.saveVersion({ version: stored, audit: audit("s8-save", "policy.version_saved") });
			await setCounters({ generation: MAX_POLICY_COUNTER.toString() });
			const audits = (await store.listAudit({ limit: 10 })).events.length;
			equal(
				(
					await store.activate({
						digest: stored.digest,
						expectedGeneration: MAX_POLICY_COUNTER.toString(),
						activatedAt: now,
						activatedBy: actor,
						audit: audit("s8-activate", "policy.activated"),
					})
				).status,
				"exhausted",
				"activation at the maximum writes nothing",
			);
			equal((await store.readActivePointer()).digest, null, "the pointer stays empty");
			equal(
				(await store.listAudit({ limit: 10 })).events.length,
				audits,
				"exhaustion appends no audit",
			);
			await setCounters({ tenantRevisions: { tenant_a: MAX_POLICY_COUNTER.toString() } });
			const before = (await store.listAudit({ limit: 10 })).events.length;
			equal(
				(
					await store.writeTenantRole({
						role: {
							tenantId: "tenant_a",
							resourceType: "project",
							name: "custom:late",
							template: "viewer",
							rules: "[]",
							createdAt: now,
							createdBy: actor,
							updatedAt: now,
							updatedBy: actor,
						},
						expectedRevision: MAX_POLICY_COUNTER.toString(),
						expectedGeneration: MAX_POLICY_COUNTER.toString(),
						audit: audit("s8-role", "custom_role.defined"),
					})
				).status,
				"exhausted",
				"a tenant revision at the maximum writes nothing",
			);
			equal(
				await store.readTenantRolesRevision({ tenantId: "tenant_a" }),
				MAX_POLICY_COUNTER.toString(),
				"the tenant revision stays at the maximum",
			);
			equal(
				(await store.listAudit({ limit: 20 })).events.length,
				before,
				"the refused role appends no audit",
			);
		},
	},
	{
		name: "listAudit pages newest first",
		async run(factory) {
			const { store } = await factory.create();
			const stored = version(digestA);
			await store.saveVersion({
				version: stored,
				audit: audit("old", "policy.version_saved", new Date(1)),
			});
			await store.saveVersion({
				version: version(digestB),
				audit: audit("new", "policy.version_saved", new Date(2)),
			});
			const page = await store.listAudit({ limit: 1 });
			equal(page.events.map((event) => event.id).join(","), "new", "the newest event is first");
			if (page.nextCursor === undefined) throw new Error("listAudit omitted its cursor");
			const rest = await store.listAudit({ limit: 1, cursor: page.nextCursor });
			equal(
				rest.events.map((event) => event.id).join(","),
				"old",
				"the cursor continues with the older event",
			);
			let rejected = false;
			try {
				await store.listAudit({ limit: 0 });
			} catch (error) {
				rejected =
					error instanceof RangeError &&
					typeof error === "object" &&
					error !== null &&
					"code" in error &&
					error.code === "INVALID_LIMIT";
			}
			equal(rejected, true, "a limit of 0 is refused");
		},
	},
	{
		name: "admitted unicode identifiers page through audit and tenant cursors",
		async run(factory) {
			const { store } = await factory.create();
			const auditId = "漢".repeat(MAX_AUDIT_EVENT_ID_LENGTH);
			// 38 escapes and 218 three-byte characters fill both caps: 256 units, JSON text 448.
			// That mix is a longer UTF-8 cursor than 256 Han characters, and it is still admitted.
			const mixedAuditId = `${"\u0001".repeat(38)}${"漢".repeat(218)}`;
			const escapedTenant = "\u0001".repeat(MAX_OPAQUE_ID_LENGTH);
			const hanTenant = "漢".repeat(MAX_OPAQUE_ID_LENGTH);
			equal(mixedAuditId.length, MAX_AUDIT_EVENT_ID_LENGTH, "the mixed audit id is max length");
			equal(
				JSON.stringify(mixedAuditId).length,
				MAX_AUDIT_CURSOR_LENGTH - 64,
				"the mixed audit id fills the JSON text budget",
			);
			equal(validAuditEventId(mixedAuditId), true, "the mixed audit id is admitted");
			await store.saveVersion({
				version: version(digestA),
				audit: audit("older-audit", "policy.version_saved", new Date(1)),
			});
			await store.saveVersion({
				version: version(digestB),
				audit: audit(auditId, "policy.version_saved", new Date(2)),
			});
			await store.saveVersion({
				version: version(digestC),
				audit: audit(mixedAuditId, "policy.version_saved", new Date(3)),
			});
			const events = await store.listAudit({ limit: 1 });
			equal(events.events[0]?.id, mixedAuditId, "a mixed escaped and multibyte audit id is listed");
			if (events.nextCursor === undefined) throw new Error("listAudit omitted its cursor");
			const hanPage = await store.listAudit({ limit: 1, cursor: events.nextCursor });
			equal(hanPage.events[0]?.id, auditId, "the audit cursor continues after a mixed id");
			if (hanPage.nextCursor === undefined) throw new Error("listAudit omitted the next cursor");
			const older = await store.listAudit({ limit: 1, cursor: hanPage.nextCursor });
			equal(older.events[0]?.id, "older-audit", "the audit cursor continues after a unicode id");
			for (const tenantId of [escapedTenant, hanTenant]) {
				equal(
					(
						await store.writeTenantRole({
							role: {
								tenantId,
								resourceType: "project",
								name: "custom:reader",
								template: "viewer",
								rules: "[]",
								createdAt: now,
								createdBy: actor,
								updatedAt: now,
								updatedBy: actor,
							},
							expectedRevision: "0",
							expectedGeneration: "0",
							audit: audit(`tenant-${tenantId.codePointAt(0) ?? 0}`, "custom_role.defined"),
						})
					).status,
					"applied",
					"a max-length tenant id can hold a custom role",
				);
			}
			const first = await store.listTenantsWithCustomRoles({ limit: 1 });
			equal(first.tenantIds[0], escapedTenant, "a JSON-escaped tenant id is listed");
			if (first.nextCursor === undefined) throw new Error("tenant page omitted its cursor");
			const second = await store.listTenantsWithCustomRoles({
				limit: 1,
				cursor: first.nextCursor,
			});
			equal(second.tenantIds[0], hanTenant, "the tenant cursor continues after an escaped id");
		},
	},
	{
		name: "tenant ids longer than an opaque id are refused",
		async run(factory) {
			const { store } = await factory.create();
			const role = (tenantId: string) => ({
				tenantId,
				resourceType: "project",
				name: "custom:reader" as const,
				template: "viewer",
				rules: "[]",
				createdAt: now,
				createdBy: actor,
				updatedAt: now,
				updatedBy: actor,
			});
			for (const tenantId of ["", "z".repeat(MAX_OPAQUE_ID_LENGTH + 1), "\u0001".repeat(154)]) {
				let writeRefused = false;
				try {
					await store.writeTenantRole({
						role: role(tenantId),
						expectedRevision: "0",
						expectedGeneration: "0",
						audit: audit("tenant-too-long", "custom_role.defined"),
					});
				} catch (error) {
					writeRefused = administrationCode(error, "INVALID_TENANT");
				}
				equal(writeRefused, true, "writeTenantRole refuses a tenant id past the opaque-id limit");
				let deleteRefused = false;
				try {
					await store.deleteTenantRole({
						tenantId,
						resourceType: "project",
						name: "custom:reader",
						expectedRevision: "0",
						deletedAt: now,
						deletedBy: actor,
						audit: audit("tenant-delete-too-long", "custom_role.deleted"),
					});
				} catch (error) {
					deleteRefused = administrationCode(error, "INVALID_TENANT");
				}
				equal(deleteRefused, true, "deleteTenantRole refuses a tenant id past the opaque-id limit");
			}
			let auditRefused = false;
			try {
				await store.saveVersion({
					version: version(digestA),
					audit: {
						...audit("tenant-audit-too-long", "policy.version_saved"),
						tenantId: "\u0001".repeat(154),
					},
				});
			} catch (error) {
				auditRefused = administrationCode(error, "INVALID_TENANT");
			}
			equal(auditRefused, true, "an audit event refuses a tenant id past the opaque-id limit");
			const tenants = await store.listTenantsWithCustomRoles({ limit: 1 });
			equal(tenants.tenantIds.length, 0, "a refused tenant id is not stored");
			equal(tenants.nextCursor, undefined, "the empty tenant page has no cursor");
			equal(
				(await store.listVersions({ limit: 1 })).versions.length,
				0,
				"a refused audit tenant id stores no version",
			);
		},
	},
	{
		name: "a max-length mixed tenant id pages",
		async run(factory) {
			const { store } = await factory.create();
			// 64 escapes and 64 three-byte characters fill the 128-unit opaque-id limit.
			const mixedTenant = `${"\u0001".repeat(64)}${"漢".repeat(64)}`;
			const laterTenant = "z";
			equal(
				mixedTenant.length,
				MAX_OPAQUE_ID_LENGTH,
				"the mixed tenant id is the longest opaque id",
			);
			equal(mixedTenant.includes("\u0001"), true, "the mixed tenant id contains a JSON escape");
			equal(mixedTenant.includes("漢"), true, "the mixed tenant id contains a multibyte character");
			for (const tenantId of [mixedTenant, laterTenant]) {
				equal(
					(
						await store.writeTenantRole({
							role: {
								tenantId,
								resourceType: "project",
								name: "custom:reader",
								template: "viewer",
								rules: "[]",
								createdAt: now,
								createdBy: actor,
								updatedAt: now,
								updatedBy: actor,
							},
							expectedRevision: "0",
							expectedGeneration: "0",
							audit: audit(`mixed-${tenantId.length}`, "custom_role.defined"),
						})
					).status,
					"applied",
					"a max-length mixed tenant id is admitted",
				);
			}
			const first = await store.listTenantsWithCustomRoles({ limit: 1 });
			equal(first.tenantIds[0], mixedTenant, "the mixed tenant id is listed first");
			if (first.nextCursor === undefined) throw new Error("tenant page omitted its cursor");
			equal(
				first.nextCursor.length <= MAX_POLICY_CURSOR_LENGTH,
				true,
				"the mixed tenant cursor fits the policy cursor cap",
			);
			const second = await store.listTenantsWithCustomRoles({
				limit: 1,
				cursor: first.nextCursor,
			});
			equal(second.tenantIds[0], laterTenant, "the tenant cursor continues after a mixed id");
		},
	},
	{
		name: "audit ids and digests that cannot fit a policy cursor are refused",
		async run(factory) {
			const { store } = await factory.create();
			const overBudget = "\u0001".repeat(MAX_AUDIT_EVENT_ID_LENGTH);
			equal(overBudget.length, MAX_AUDIT_EVENT_ID_LENGTH, "the audit id is at the unit cap");
			equal(validAuditEventId(overBudget), false, "256 escapes exceed the audit cursor budget");
			let auditRefused = false;
			try {
				await store.saveVersion({
					version: version(digestA),
					audit: audit(overBudget, "policy.version_saved"),
				});
			} catch (error) {
				auditRefused = administrationCode(error, "INVALID_AUDIT_EVENT");
			}
			equal(auditRefused, true, "an audit id outside validAuditEventId is refused");
			let digestRefused = false;
			try {
				await store.saveVersion({
					version: version("not-a-digest"),
					audit: audit("bad-digest", "policy.version_saved"),
				});
			} catch (error) {
				digestRefused = administrationCode(error, "INVALID_DIGEST");
			}
			equal(digestRefused, true, "a digest that is not POLICY_DIGEST is refused");
			let activateRefused = false;
			try {
				await store.activate({
					digest: "not-a-digest",
					expectedGeneration: "0",
					activatedAt: now,
					activatedBy: actor,
					audit: audit("bad-activate", "policy.activated"),
				});
			} catch (error) {
				activateRefused = administrationCode(error, "INVALID_DIGEST");
			}
			equal(activateRefused, true, "activate refuses a digest that is not POLICY_DIGEST");
			equal(
				(await store.listVersions({ limit: 1 })).versions.length,
				0,
				"refused version writes store nothing",
			);
			equal(
				(await store.listAudit({ limit: 1 })).events.length,
				0,
				"refused audit ids are not stored",
			);
		},
	},
	...listMethods.map((method): PolicyStoreCase => ({
		name: `${method.name} refuses a cursor it did not issue, whatever the store holds`,
		async run(factory) {
			const { name, page } = method;
			const { store: empty } = await factory.create();
			const { store: populated } = await factory.create();
			await populate(populated);
			const first = await page(populated);
			if (first.nextCursor === undefined) throw new Error(`${name} omitted its cursor`);
			equal(
				(await page(populated, first.nextCursor)).items.length,
				1,
				"an issued cursor continues with the next row",
			);
			for (const [holding, store] of [
				["an empty store", empty],
				["a populated store", populated],
			] as const)
				for (const cursor of refusedCursors(method, first.nextCursor)) {
					const shown =
						typeof cursor === "string"
							? Buffer.from(cursor.slice(0, 200), "base64url").toString("utf8")
							: String(cursor);
					await rejectsWithInvalidCursor(
						() => page(store, cursor as string),
						`${name} on ${holding} with the cursor ${shown}`,
					);
				}
		},
	})),
];

function administrationCode(error: unknown, code: string): boolean {
	return (
		error instanceof RangeError &&
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		error.code === code
	);
}
