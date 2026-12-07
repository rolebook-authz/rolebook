import {
	MAX_CUSTOM_ROLES_PER_TENANT,
	MAX_POLICY_COUNTER,
	type PolicyAuditEvent,
	type PolicyStore,
	type TenantRoleSetWrite,
} from "@rolebook/sharing";
import type { PolicyStoreContractFixture } from "../policy-fixtures.js";
import { equal } from "../support.js";
import type { PolicyStoreCase } from "./policy-store.js";

/* `PolicyStore.writeTenantRoleSet`: several role changes as one atomic write. */

const actor = Object.freeze({ type: "user", id: "owner" });
const now = new Date("2025-01-01T00:00:00.000Z");
const later = new Date("2025-01-02T00:00:00.000Z");
const tenantId = "tenant_a";

type Label = `custom:${string}`;

function event(id: string, action: PolicyAuditEvent["action"], roleName: Label): PolicyAuditEvent {
	return Object.freeze({
		id,
		tenantId,
		action,
		resourceType: "project",
		roleName,
		generation: "0",
		actor,
		occurredAt: now,
	});
}

function role(name: Label, rules = '[{"effect":"allow","permission":"project:read"}]') {
	return Object.freeze({
		tenantId,
		resourceType: "project",
		name,
		template: "viewer",
		rules,
		createdAt: now,
		createdBy: actor,
		updatedAt: now,
		updatedBy: actor,
	});
}

function write(
	prefix: string,
	input: {
		readonly define?: readonly Label[];
		readonly remove?: readonly Label[];
		readonly expectedRevision: string;
		readonly expectedGeneration?: string;
	},
): TenantRoleSetWrite {
	const define = input.define ?? [];
	const remove = input.remove ?? [];
	return {
		tenantId,
		define: define.map((name) => role(name)),
		remove: remove.map((name) => ({ resourceType: "project", name })),
		expectedRevision: input.expectedRevision,
		expectedGeneration: input.expectedGeneration ?? "0",
		removedAt: later,
		removedBy: actor,
		audit: [
			...define.map((name) => event(`${prefix}-d-${name}`, "custom_role.defined", name)),
			...remove.map((name) => event(`${prefix}-r-${name}`, "custom_role.deleted", name)),
		],
	};
}

function setOf(store: PolicyStore) {
	const writeSet = store.writeTenantRoleSet;
	if (typeof writeSet !== "function")
		throw new Error("the policy store must implement writeTenantRoleSet");
	return (input: TenantRoleSetWrite) => writeSet.call(store, input);
}

/**
 * What a refused or failed write must not move: the whole store when the fixture can enumerate
 * it, otherwise the tenant's revision, rows and audit.
 */
async function snapshot(store: PolicyStore, fixture?: PolicyStoreContractFixture): Promise<string> {
	if (fixture?.storeSnapshot) return fixture.storeSnapshot();
	const roles = await store.readTenantRoles({ tenantId });
	const audit = await store.listAudit({ limit: 100, tenantId });
	return JSON.stringify([roles, audit.events.map((item) => item.id)]);
}

/** An otherwise valid event with one field that is not what `PolicyAuditEvent` declares. */
function badEventFields(valid: PolicyAuditEvent): readonly (readonly [string, PolicyAuditEvent])[] {
	return [
		["no actor", { ...valid, actor: undefined as never }],
		["an actor with an empty id", { ...valid, actor: { type: "user", id: "" } }],
		["an occurredAt that is not a Date", { ...valid, occurredAt: "2025-01-01" as never }],
		["an invalid occurredAt", { ...valid, occurredAt: new Date(Number.NaN) }],
		["a digest that is not a policy digest", { ...valid, digest: "sha256:nope" }],
		["a generation that is not a counter", { ...valid, generation: "01" }],
		["a generation that is a number", { ...valid, generation: 0 as never }],
		[
			"a generation above MAX_POLICY_COUNTER",
			{ ...valid, generation: (MAX_POLICY_COUNTER + 1n).toString() },
		],
	];
}

async function rejects(operation: () => Promise<unknown>): Promise<unknown> {
	try {
		await operation();
	} catch (error) {
		return error;
	}
	return undefined;
}

export const policyStoreRoleSetCases: readonly PolicyStoreCase[] = [
	{
		name: "S9 writeTenantRoleSet applies every change with one revision bump",
		async run(factory) {
			const fixture = await factory.create();
			const { store } = fixture;
			const set = setOf(store);
			const first = await set(
				write("s9-a", { define: ["custom:a", "custom:b", "custom:c"], expectedRevision: "0" }),
			);
			equal(first.status, "applied", "three definitions apply together");
			if (first.status !== "applied") return;
			equal(first.revision, "1", "three definitions move the revision once");
			const second = await set({
				...write("s9-b", {
					define: ["custom:d"],
					remove: ["custom:a", "custom:b"],
					expectedRevision: "1",
				}),
				define: [{ ...role("custom:d"), template: "editor" }],
			});
			equal(second.status, "applied", "a definition and two removals apply together");
			if (second.status !== "applied") return;
			equal(second.revision, "2", "and move the revision once");
			const stored = await store.readTenantRoles({ tenantId });
			equal(stored.revision, "2", "the read revision is the written one");
			const rows = new Map(
				stored.roles.map((row) => [row.name, row as Exclude<typeof row, { undecodable: true }>]),
			);
			equal(rows.get("custom:a")?.deletedAt?.getTime(), later.getTime(), "a is tombstoned");
			equal(rows.get("custom:b")?.deletedAt?.getTime(), later.getTime(), "b is tombstoned");
			equal(rows.get("custom:a")?.definedAtRevision, "1", "a removed role keeps its own revision");
			equal(rows.get("custom:c")?.deletedAt, undefined, "c, not named, is left live");
			equal(rows.get("custom:c")?.definedAtRevision, "1", "c keeps its own revision");
			equal(rows.get("custom:d")?.definedAtRevision, "2", "d carries the new revision");
			equal(rows.get("custom:d")?.template, "editor", "d is stored as given");
			const audit = await store.listAudit({ limit: 100, tenantId });
			equal(audit.events.length, 6, "every change is audited, one event each");
		},
	},
	{
		name: "S10 writeTenantRoleSet compares the generation, then the revision, before anything else",
		async run(factory) {
			const fixture = await factory.create();
			const { store } = fixture;
			const set = setOf(store);
			await set(write("s10-seed", { define: ["custom:gone"], expectedRevision: "0" }));
			await set(write("s10-retire", { remove: ["custom:gone"], expectedRevision: "1" }));
			const before = await snapshot(store, fixture);
			equal(
				(
					await set(
						write("s10-g", {
							define: ["custom:gone"],
							remove: ["custom:missing"],
							expectedRevision: "0",
							expectedGeneration: "9",
						}),
					)
				).status,
				"generation_conflict",
				"a stale generation answers first, even beside a stale revision and a retired name",
			);
			equal(
				(
					await set(
						write("s10-r", {
							define: ["custom:gone"],
							remove: ["custom:missing"],
							expectedRevision: "0",
						}),
					)
				).status,
				"conflict",
				"a stale revision answers before a retired name or a missing removal",
			);
			equal(
				(await set(write("s10-ret", { define: ["custom:gone"], expectedRevision: "2" }))).status,
				"retired",
				"a definition of a tombstone is retired",
			);
			equal(
				(
					await set(
						write("s10-nf", {
							define: ["custom:fresh"],
							remove: ["custom:missing"],
							expectedRevision: "2",
						}),
					)
				).status,
				"not_found",
				"a removal of no live role is not_found, and its definitions do not apply",
			);
			equal(
				(
					await set(
						write("s10-gone", {
							define: ["custom:fresh"],
							remove: ["custom:gone"],
							expectedRevision: "2",
						}),
					)
				).status,
				"not_found",
				"a removal of a tombstone is not_found",
			);
			equal(
				await snapshot(store, fixture),
				before,
				"no refused write changed rows, revision or audit",
			);
		},
	},
	{
		name: "S11 writeTenantRoleSet counts the limits on the result",
		async run(factory) {
			const fixture = await factory.create();
			const { store } = fixture;
			const set = setOf(store);
			const names = Array.from(
				{ length: MAX_CUSTOM_ROLES_PER_TENANT },
				(_, index) => `custom:r${index}` as Label,
			);
			equal(
				(await set(write("s11-fill", { define: names, expectedRevision: "0" }))).status,
				"applied",
				"a set of exactly the live limit applies",
			);
			const before = await snapshot(store, fixture);
			equal(
				(await set(write("s11-over", { define: ["custom:over"], expectedRevision: "1" }))).status,
				"too_many",
				"one role over the live limit is too_many",
			);
			equal(await snapshot(store, fixture), before, "a too_many write changes nothing");
			const swapped = await set(
				write("s11-swap", {
					define: ["custom:over"],
					remove: ["custom:r0"],
					expectedRevision: "1",
				}),
			);
			equal(swapped.status, "applied", "a removal makes room for a definition in the same write");
		},
	},
	{
		name: "S12 writeTenantRoleSet commits nothing when an audit insert fails",
		async run(factory) {
			const fixture = await factory.create();
			const { store, failNextAudit } = fixture;
			const set = setOf(store);
			await set(write("s12-seed", { define: ["custom:a"], expectedRevision: "0" }));
			const before = await snapshot(store, fixture);
			await failNextAudit();
			const error = await rejects(() =>
				set(
					write("s12-fail", { define: ["custom:b"], remove: ["custom:a"], expectedRevision: "1" }),
				),
			);
			equal(error !== undefined, true, "a failing audit insert rejects the write");
			equal(
				await snapshot(store, fixture),
				before,
				"the rejected write leaves rows, revision and audit",
			);
			equal(
				(
					await set(
						write("s12-ok", { define: ["custom:b"], remove: ["custom:a"], expectedRevision: "1" }),
					)
				).status,
				"applied",
				"the same write then commits",
			);
		},
	},
	{
		name: "S13 writeTenantRoleSet at an exhausted revision writes nothing",
		async run(factory) {
			const fixture = await factory.create();
			const { store, setCounters } = fixture;
			const set = setOf(store);
			const max = MAX_POLICY_COUNTER.toString();
			await setCounters({ tenantRevisions: { [tenantId]: max } });
			const before = await snapshot(store, fixture);
			equal(
				(await set(write("s13", { define: ["custom:late"], expectedRevision: max }))).status,
				"exhausted",
				"a write at the counter limit is exhausted",
			);
			equal(await snapshot(store, fixture), before, "an exhausted write changes nothing");
		},
	},
	{
		name: "S14 writeTenantRoleSet refuses malformed input before any write",
		async run(factory) {
			const fixture = await factory.create();
			const { store } = fixture;
			const set = setOf(store);
			const before = await snapshot(store, fixture);
			const valid = write("s14", { define: ["custom:a"], expectedRevision: "0" });
			const two = write("s14-two", { define: ["custom:a", "custom:b"], expectedRevision: "0" });
			const first = two.audit[0] as PolicyAuditEvent;
			// Each input breaks one rule only, with one audit event per change otherwise.
			const malformed: readonly (readonly [string, TenantRoleSetWrite])[] = [
				["no change", { ...valid, define: [], audit: [] }],
				[
					"a role defined twice",
					write("s14-dup", { define: ["custom:a", "custom:a"], expectedRevision: "0" }),
				],
				[
					"a role defined and removed",
					write("s14-both", { define: ["custom:a"], remove: ["custom:a"], expectedRevision: "0" }),
				],
				["no audit event", { ...valid, audit: [] }],
				[
					"two events for one role and none for another",
					{ ...two, audit: [first, { ...first, id: "s14-again" }] },
				],
				[
					"an event with the wrong action",
					{
						...valid,
						audit: [{ ...(valid.audit[0] as PolicyAuditEvent), action: "custom_role.deleted" }],
					},
				],
				[
					"an event for another role, with no action (a JavaScript caller)",
					{
						...valid,
						audit: [
							{
								...(valid.audit[0] as PolicyAuditEvent),
								roleName: "custom:z",
								action: undefined as never,
							},
						],
					},
				],
				[
					"an event for another resource type",
					{ ...valid, audit: [{ ...(valid.audit[0] as PolicyAuditEvent), resourceType: "other" }] },
				],
				[
					"a role in another tenant",
					{ ...valid, define: [{ ...role("custom:a"), tenantId: "tenant_c" }] },
				],
				[
					"an event in another tenant",
					{ ...valid, audit: [{ ...(valid.audit[0] as PolicyAuditEvent), tenantId: "tenant_c" }] },
				],
				["an invalid role name", { ...valid, define: [role("custom:A" as Label)] }],
				...badEventFields(valid.audit[0] as PolicyAuditEvent).map(
					([what, bad]) => [`an event with ${what}`, { ...valid, audit: [bad] }] as const,
				),
				["an invalid tenant", { ...valid, tenantId: "" }],
			];
			for (const [what, input] of malformed) {
				const error = await rejects(() => set(input));
				equal(error !== undefined, true, `${what} is refused`);
			}
			equal(await snapshot(store, fixture), before, "no malformed input wrote anything");
			// The guards refuse only malformed input: the well-formed write beside them applies.
			equal((await set(two)).status, "applied", "a well-formed write applies");
		},
	},
	{
		name: "S16 writeTenantRole and deleteTenantRole refuse an audit event with an invalid field",
		async run(factory) {
			const fixture = await factory.create();
			const { store } = fixture;
			const defined = event("s16-d", "custom_role.defined", "custom:a");
			equal(
				(
					await store.writeTenantRole({
						role: role("custom:a"),
						expectedRevision: "0",
						expectedGeneration: "0",
						audit: defined,
					})
				).status,
				"applied",
				"a well-formed write applies",
			);
			const before = await snapshot(store, fixture);
			for (const [what, bad] of badEventFields({ ...defined, id: "s16-w" })) {
				const error = await rejects(() =>
					store.writeTenantRole({
						role: role("custom:b"),
						expectedRevision: "1",
						expectedGeneration: "0",
						audit: bad,
					}),
				);
				equal(error !== undefined, true, `a write with ${what} is refused`);
			}
			const deleted = event("s16-r", "custom_role.deleted", "custom:a");
			for (const [what, bad] of badEventFields(deleted)) {
				const error = await rejects(() =>
					store.deleteTenantRole({
						tenantId,
						resourceType: "project",
						name: "custom:a",
						expectedRevision: "1",
						deletedAt: later,
						deletedBy: actor,
						audit: bad,
					}),
				);
				equal(error !== undefined, true, `a delete with ${what} is refused`);
			}
			equal(await snapshot(store, fixture), before, "no refused event wrote anything");
			equal(
				(
					await store.deleteTenantRole({
						tenantId,
						resourceType: "project",
						name: "custom:a",
						expectedRevision: "1",
						deletedAt: later,
						deletedBy: actor,
						audit: deleted,
					})
				).status,
				"applied",
				"a well-formed delete applies",
			);
		},
	},
	{
		name: "S15 writeTenantRoleSet refusals for a tenant with no rows leave the store unchanged",
		async run(factory) {
			const fixture = await factory.create();
			const { store } = fixture;
			const set = setOf(store);
			const before = await snapshot(store, fixture);
			equal(
				(
					await set(
						write("s15-g", {
							define: ["custom:a"],
							expectedRevision: "0",
							expectedGeneration: "9",
						}),
					)
				).status,
				"generation_conflict",
				"a stale generation",
			);
			equal(
				(await set(write("s15-c", { define: ["custom:a"], expectedRevision: "1" }))).status,
				"conflict",
				"a revision the tenant never had",
			);
			equal(
				(await set(write("s15-n", { remove: ["custom:missing"], expectedRevision: "0" }))).status,
				"not_found",
				"a removal of no role",
			);
			const names = Array.from(
				{ length: MAX_CUSTOM_ROLES_PER_TENANT + 1 },
				(_, index) => `custom:r${index}` as Label,
			);
			equal(
				(await set(write("s15-t", { define: names, expectedRevision: "0" }))).status,
				"too_many",
				"more live roles than the limit",
			);
			equal(await snapshot(store, fixture), before, "no refusal left anything in the store");
		},
	},
];
