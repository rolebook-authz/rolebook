import { describe, expect, test } from "bun:test";
import {
	canonicalCheckpointFloors,
	captureCheckpointContext,
	captureCheckpointPayload,
	checkpointCompatibility,
	checkpointFloorKey,
	checkpointLimits,
	CheckpointContractError,
	compareCheckpointFloors,
	createCheckpointObservationRegistry,
	type CheckpointContext,
	type CheckpointFloor,
	type CheckpointPayload,
	type CheckpointObservationRegistry,
	type CheckpointProducerRegistration,
	type CheckpointSnapshot,
} from "../src/checkpoint-contract.js";

function context(): CheckpointContext {
	return {
		issuer: "issuer",
		audience: "service",
		authority: {
			application: "app",
			environment: "prod",
			tenant: "tenant",
			authoritySet: "authority",
			restoreEpoch: "epoch",
		},
		principal: { type: "user", id: "alice" },
		operationScope: {
			kind: "resource",
			resourceType: "document",
			resourceId: "doc",
			incarnation: "inc",
		},
		profile: "local-authority-v1",
	};
}
function projection(projection = "local", revision = "1"): CheckpointFloor {
	return {
		domain: "identityProjection",
		scope: { kind: "principalProjection", projection, principalType: "user", principalId: "alice" },
		revision,
	};
}
function payload(): CheckpointPayload {
	return {
		...context(),
		schema: 1,
		checkpointId: "AAAAAAAAAAAAAAAAAAAAAA",
		issuedAtMs: 1000,
		expiresAtMs: 2000,
		floors: canonicalCheckpointFloors([
			{ domain: "policy", scope: { kind: "authorityPolicy" }, revision: "9007199254740993" },
			{ domain: "tenantRoles", scope: { kind: "tenantRoles" }, revision: "0" },
			{
				domain: "sharing",
				scope: {
					kind: "resourceSharing",
					resourceType: "document",
					resourceId: "doc",
					incarnation: "inc",
				},
				revision: "9223372036854775807",
			},
			projection(),
		]),
	};
}
function setup(p = payload()) {
	const c = context();
	const registrations = p.floors.map(({ domain, scope }) => ({
		producerId: `producer-${domain}`,
		domain,
		scope,
	})) as CheckpointProducerRegistration[];
	const registry = createCheckpointObservationRegistry(c, registrations);
	const snapshot: CheckpointSnapshot = {
		context: c,
		mode: "consistentLocalSnapshot",
		snapshotId: "snapshot-opaque",
		observedAtMs: 1100,
		validUntilMs: 1900,
		observations: p.floors.map((floor) => ({ producerId: `producer-${floor.domain}`, floor })),
	};
	return { p, c, registrations, registry, snapshot };
}
const error = (f: () => unknown) => expect(f).toThrow(CheckpointContractError);
const unsupported = { status: "unavailable", reason: "unsupported_mode" } as const;
const incompatible = { status: "unavailable", reason: "incompatible_checkpoint" } as const;
const missing = { status: "unavailable", reason: "dependency_unavailable" } as const;
const expired = { status: "unavailable", reason: "projection_expired" } as const;

test("capture detaches and deeply freezes bounded payloads and contexts", () => {
	const p = structuredClone(payload()),
		captured = captureCheckpointPayload(p);
	expect(captured).toEqual(p);
	expect(captured).not.toBe(p);
	for (const o of [
		captured,
		captured.authority,
		captured.operationScope,
		captured.principal,
		captured.floors,
		...captured.floors,
		...captured.floors.map((f) => f.scope),
	])
		expect(Object.isFrozen(o)).toBe(true);
	(p.authority as { tenant: string }).tenant = "changed";
	expect(captured.authority.tenant).toBe("tenant");
	expect(Object.isFrozen(captureCheckpointContext(context()))).toBe(true);
	expect(Object.isFrozen(checkpointLimits)).toBe(true);
});
test.each([
	"00",
	"01",
	"-1",
	"+1",
	"1.0",
	"1e2",
	" 1",
	"1 ",
	"",
	"9223372036854775808",
	"10000000000000000000",
	"opaque-etag",
	"１２",
	1,
	1n,
	Number.NaN,
])("reject noncanonical or overflowing revision %p", (revision) => {
	error(() =>
		canonicalCheckpointFloors([
			{ domain: "policy", scope: { kind: "authorityPolicy" }, revision } as CheckpointFloor,
		]),
	);
});
test.each(["0", "1", "9007199254740992", "9007199254740993", "9223372036854775807"])(
	"accept exact canonical revision %s",
	(revision) => {
		expect(
			canonicalCheckpointFloors([
				{ domain: "policy", scope: { kind: "authorityPolicy" }, revision },
			])[0]?.revision,
		).toBe(revision);
	},
);
test("canonical ordering is domain then UTF8 scope bytes, with no normalization", () => {
	const a = projection("\u{10000}"),
		b = projection("\ue000");
	const sorted = canonicalCheckpointFloors([a, b]);
	expect(sorted).toEqual([b, a]);
	const p = { ...payload(), floors: [a, b] };
	error(() => captureCheckpointPayload(p));
	expect(captureCheckpointPayload({ ...p, floors: sorted }).floors).toEqual(sorted);
	expect(checkpointFloorKey(projection("é"))).not.toBe(checkpointFloorKey(projection("e\u0301")));
});
test("duplicate identities reject even at different revisions and object key order", () => {
	const a = projection();
	error(() => canonicalCheckpointFloors([a, { ...a, revision: "2" }]));
	error(() =>
		checkpointFloorKey({ ...a, scope: { ...a.scope, extra: true } } as unknown as CheckpointFloor),
	);
	error(() => canonicalCheckpointFloors([]));
	const many = Array.from({ length: 64 }, (_, i) => projection(String(i)));
	expect(canonicalCheckpointFloors(many)).toHaveLength(64);
	error(() => canonicalCheckpointFloors([...many, projection("65")]));
});
test("every nested object is closed and primitives never coerce", () => {
	const p = payload();
	for (const bad of [
		{ ...p, extra: 1 },
		{ ...p, schema: "1" },
		{ ...p, issuer: 1 },
		{ ...p, profile: "other" },
		{ ...p, authority: { ...p.authority, extra: 1 } },
		{ ...p, principal: { ...p.principal, roles: [] } },
		{ ...p, operationScope: { ...p.operationScope, extra: 1 } },
		{ ...p, floors: p.floors.map((f) => ({ ...f, extra: true })) },
		{ ...p, floors: [{ domain: "unknown", scope: { kind: "authorityPolicy" }, revision: "1" }] },
		{ ...p, floors: [{ domain: "policy", scope: { kind: "tenantRoles" }, revision: "1" }] },
	])
		error(() => captureCheckpointPayload(bad));
	for (const bad of [null, [], true, 1, "json", undefined])
		error(() => captureCheckpointPayload(bad));
});
test("own data capture does not invoke getters or serialize custom objects", () => {
	let reads = 0;
	const p = payload();
	const getter = { ...p };
	Object.defineProperty(getter, "issuer", {
		enumerable: true,
		get() {
			reads++;
			return "issuer";
		},
	});
	error(() => captureCheckpointPayload(getter));
	expect(reads).toBe(0);
	const symbol = { ...p, [Symbol("extra")]: 1 };
	error(() => captureCheckpointPayload(symbol));
	const hidden = { ...p };
	Object.defineProperty(hidden, "hidden", { value: 1 });
	error(() => captureCheckpointPayload(hidden));
	error(() => captureCheckpointPayload(Object.assign(Object.create({}), p)));
	const circular: Record<string, unknown> = { ...p };
	circular.authority = circular;
	error(() => captureCheckpointPayload(circular));
	const extraArray = [...p.floors];
	Object.assign(extraArray, { extra: 1 });
	error(() => captureCheckpointPayload({ ...p, floors: extraArray }));
	error(() => captureCheckpointPayload({ ...p, floors: new Array(2) }));
	error(() => captureCheckpointPayload({ ...p, issuer: new String("issuer") }));
	error(() => captureCheckpointPayload({ ...p, authority: { ...p.authority, tenant: undefined } }));
	let deep: unknown = "value";
	for (let i = 0; i < 10; i++) deep = { a: deep };
	error(() => captureCheckpointPayload(deep));
});
test("identifier byte bounds intersect existing Core opaque ID code-unit limit", () => {
	const c = context();
	expect(captureCheckpointContext({ ...c, issuer: "é".repeat(64) }).issuer).toHaveLength(64);
	error(() => captureCheckpointContext({ ...c, issuer: "é".repeat(65) }));
	expect(
		captureCheckpointContext({ ...c, principal: { type: "user", id: "é".repeat(128) } }).principal
			.id,
	).toHaveLength(128);
	error(() => captureCheckpointContext({ ...c, principal: { type: "user", id: "a".repeat(129) } }));
	error(() => captureCheckpointContext({ ...c, principal: { type: "user", id: "界".repeat(86) } }));
	for (const invalid of ["", "a\0b", "a\nb", "a\u0085b", "\ud800", "\udc00"])
		error(() => captureCheckpointContext({ ...c, issuer: invalid }));
	for (const type of [
		"_x",
		"1user",
		"constructor",
		"prototype",
		"__proto__",
		"user:admin",
		"é",
		"a".repeat(129),
	])
		error(() => captureCheckpointContext({ ...c, principal: { type, id: "a" } }));
});
test("scope has an independent 512 UTF8-byte ceiling", () => {
	const scope = {
		kind: "groupMember" as const,
		projection: "p",
		groupType: "group",
		groupId: "é".repeat(128),
		memberType: "user",
		memberId: "a",
	};
	const base = new TextEncoder().encode(JSON.stringify(scope)).length;
	const fill = 512 - base;
	const floor: CheckpointFloor = {
		domain: "groupMembership",
		scope: { ...scope, memberId: "a".repeat(128), projection: "p".repeat(fill - 126) },
		revision: "0",
	};
	expect(new TextEncoder().encode(JSON.stringify(floor.scope)).length).toBe(512);
	expect(canonicalCheckpointFloors([floor])).toHaveLength(1);
	error(() =>
		canonicalCheckpointFloors([
			{ ...floor, scope: { ...floor.scope, projection: "p".repeat(fill - 125) } },
		]),
	);
});
test("payload aggregate size is bounded independently of entry count", () => {
	const floors = canonicalCheckpointFloors(
		Array.from({ length: 64 }, (_, i) => projection(`projection-${i}-${"x".repeat(60)}`)),
	);
	error(() => captureCheckpointPayload({ ...payload(), floors }));
	error(() => captureCheckpointPayload({ ...payload(), issuer: "a".repeat(8193) }));
});
test("checkpoint IDs reject noncanonical trailing bits and timestamps are structurally bounded", () => {
	for (const last of ["A", "Q", "g", "w"])
		expect(
			captureCheckpointPayload({ ...payload(), checkpointId: `${"a".repeat(21)}${last}` })
				.checkpointId,
		).toHaveLength(22);
	for (const checkpointId of [
		"",
		"a".repeat(22),
		`${"a".repeat(21)}=`,
		`${"a".repeat(21)}/`,
		"a".repeat(23),
	])
		error(() => captureCheckpointPayload({ ...payload(), checkpointId }));
	for (const issuedAtMs of [-1, -0, 0.1, Number.NaN, Infinity, "1000", Number.MAX_SAFE_INTEGER])
		error(() => captureCheckpointPayload({ ...payload(), issuedAtMs }));
	error(() => captureCheckpointPayload({ ...payload(), expiresAtMs: 1000 }));
	error(() => captureCheckpointPayload({ ...payload(), expiresAtMs: 301001 }));
	expect(
		captureCheckpointPayload({ ...payload(), issuedAtMs: 0, expiresAtMs: 300000 }).expiresAtMs,
	).toBe(300000);
	expect(
		captureCheckpointPayload({
			...payload(),
			issuedAtMs: checkpointLimits.maxUnixMs - 1,
			expiresAtMs: checkpointLimits.maxUnixMs,
		}).expiresAtMs,
	).toBe(checkpointLimits.maxUnixMs);
	error(() =>
		captureCheckpointPayload({
			...payload(),
			issuedAtMs: checkpointLimits.maxUnixMs,
			expiresAtMs: checkpointLimits.maxUnixMs + 1,
		}),
	);
});
test("repeated floor bindings must match principal and resource incarnation", () => {
	const p = payload();
	for (const floor of [
		{
			...projection(),
			scope: {
				kind: "principalProjection",
				projection: "p",
				principalType: "user",
				principalId: "other",
			},
		},
		{
			domain: "sharing",
			scope: {
				kind: "resourceSharing",
				resourceType: "document",
				resourceId: "doc",
				incarnation: "old",
			},
			revision: "1",
		},
		{
			domain: "groupMembership",
			scope: {
				kind: "groupMember",
				projection: "p",
				groupType: "team",
				groupId: "t",
				memberType: "service",
				memberId: "alice",
			},
			revision: "1",
		},
	])
		error(() => captureCheckpointPayload({ ...p, floors: [floor] }));
});
test("context matching covers every authority/principal/operation/issuer/audience binding", () => {
	const p = payload(),
		c = context();
	expect(checkpointCompatibility(p, c)).toBe("compatible");
	for (const key of [
		"application",
		"environment",
		"tenant",
		"authoritySet",
		"restoreEpoch",
	] as const)
		expect(
			checkpointCompatibility(p, { ...c, authority: { ...c.authority, [key]: "other" } }),
		).toBe("incompatible_checkpoint");
	for (const key of ["type", "id"] as const)
		expect(
			checkpointCompatibility(p, { ...c, principal: { ...c.principal, [key]: "other" } }),
		).toBe("incompatible_checkpoint");
	for (const key of ["resourceType", "resourceId", "incarnation"])
		expect(
			checkpointCompatibility(p, {
				...c,
				operationScope: { ...c.operationScope, [key]: "other" },
			} as CheckpointContext),
		).toBe("incompatible_checkpoint");
	for (const key of ["issuer", "audience"] as const)
		expect(checkpointCompatibility(p, { ...c, [key]: "other" })).toBe("incompatible_checkpoint");
});
test("reserved list/group shapes parse but matching runtime use is unsupported", () => {
	const p = payload(),
		list: CheckpointPayload = {
			...p,
			operationScope: { kind: "tenantList", resourceType: "document", listingDomain: "list" },
			floors: [{ domain: "policy", scope: { kind: "authorityPolicy" }, revision: "0" }],
		};
	const c: CheckpointContext = { ...context(), operationScope: list.operationScope };
	expect(captureCheckpointPayload(list).operationScope.kind).toBe("tenantList");
	expect(checkpointCompatibility(list, c)).toBe("unsupported_mode");
	expect(checkpointCompatibility(list, context())).toBe("incompatible_checkpoint");
	expect(checkpointCompatibility(p, c)).toBe("incompatible_checkpoint");
	const group: CheckpointFloor = {
		domain: "groupMembership",
		scope: {
			kind: "groupMember",
			projection: "p",
			groupType: "team",
			groupId: "t",
			memberType: "user",
			memberId: "alice",
		},
		revision: "1",
	};
	const g = { ...p, floors: [group] };
	expect(checkpointCompatibility(g, context())).toBe("unsupported_mode");
	error(() =>
		createCheckpointObservationRegistry(c, [
			{ producerId: "p", domain: "policy", scope: { kind: "authorityPolicy" } },
		]),
	);
	error(() =>
		createCheckpointObservationRegistry(context(), [
			{ producerId: "p", domain: group.domain, scope: group.scope },
		] as unknown as CheckpointProducerRegistration[]),
	);
});
describe("trusted registered floor comparison", () => {
	test("exact high generations compare without Number loss; higher is allowed", () => {
		const { p, c, registry, snapshot } = setup();
		expect(compareCheckpointFloors(p, c, registry, snapshot, 1200)).toEqual({ status: "met" });
		for (const [revision, status] of [
			["9007199254740992", "unmet"],
			["9007199254740993", "met"],
			["9007199254740994", "met"],
		] as const) {
			const s = {
				...snapshot,
				observations: snapshot.observations.map((o) =>
					o.floor.domain === "policy"
						? { ...o, floor: { ...o.floor, revision: revision as string } }
						: o,
				),
			};
			expect(compareCheckpointFloors(p, c, registry, s, 1200)).toEqual({ status });
		}
	});
	test("registry factory identity is required and captures trusted configuration", () => {
		const { p, c, registry, snapshot, registrations } = setup();
		error(() => compareCheckpointFloors(p, c, {} as CheckpointObservationRegistry, snapshot, 1200));
		error(() => compareCheckpointFloors(p, c, Object.create(registry), snapshot, 1200));
		(registrations[0] as { producerId: string }).producerId = "changed";
		expect(compareCheckpointFloors(p, c, registry, snapshot, 1200)).toEqual({ status: "met" });
		error(() => createCheckpointObservationRegistry(c, []));
		error(() => createCheckpointObservationRegistry(c, [...registrations, ...registrations]));
	});
	test("unmet cannot mask unsupported scope or missing/misattributed observation", () => {
		const { p, c, registry, snapshot, registrations } = setup();
		const low = snapshot.observations.map((o) => ({ ...o, floor: { ...o.floor, revision: "0" } }));
		const limited = createCheckpointObservationRegistry(c, registrations.slice(1));
		expect(
			compareCheckpointFloors(p, c, limited, { ...snapshot, observations: low.slice(1) }, 1200),
		).toEqual(unsupported);
		expect(
			compareCheckpointFloors(p, c, registry, { ...snapshot, observations: low.slice(1) }, 1200),
		).toEqual(missing);
		expect(
			compareCheckpointFloors(
				p,
				c,
				registry,
				{
					...snapshot,
					observations: low.map((o, i) => (i === 0 ? { ...o, producerId: "wrong" } : o)),
				},
				1200,
			),
		).toEqual(missing);
		expect(
			compareCheckpointFloors(p, c, registry, { ...snapshot, observations: [] }, 1200),
		).toEqual(missing);
	});
	test("every extra observation must be registered, valid and uniquely scoped", () => {
		const { p, c, registry, snapshot, registrations } = setup();
		const extra = { producerId: "p2", floor: projection("extra") };
		expect(
			compareCheckpointFloors(
				p,
				c,
				registry,
				{ ...snapshot, observations: [...snapshot.observations, extra] },
				1200,
			),
		).toEqual(unsupported);
		const expanded = createCheckpointObservationRegistry(c, [
			...registrations,
			{
				producerId: "p2",
				domain: "identityProjection",
				scope: {
					kind: "principalProjection",
					projection: "extra",
					principalType: "user",
					principalId: "alice",
				},
			},
		]);
		expect(
			compareCheckpointFloors(
				p,
				c,
				expanded,
				{ ...snapshot, observations: [...snapshot.observations, extra] },
				1200,
			),
		).toEqual({ status: "met" });
		error(() =>
			compareCheckpointFloors(
				p,
				c,
				registry,
				{ ...snapshot, observations: [...snapshot.observations, ...snapshot.observations] },
				1200,
			),
		);
	});
	test("context/epoch differences cannot combine trusted snapshots", () => {
		const { p, c, registry, snapshot, registrations } = setup();
		const other = { ...c, authority: { ...c.authority, restoreEpoch: "new" } };
		expect(compareCheckpointFloors(p, c, registry, { ...snapshot, context: other }, 1200)).toEqual(
			incompatible,
		);
		expect(
			compareCheckpointFloors(
				p,
				c,
				createCheckpointObservationRegistry(other, registrations),
				snapshot,
				1200,
			),
		).toEqual(incompatible);
		error(() =>
			compareCheckpointFloors(
				p,
				c,
				registry,
				{
					...snapshot,
					observations: snapshot.observations.map((o) => ({ ...o, snapshotId: "separate" })),
				} as CheckpointSnapshot,
				1200,
			),
		);
	});
	test("time and local snapshot evidence fail closed without skew extension", () => {
		const { p, c, registry, snapshot } = setup();
		expect(compareCheckpointFloors(p, c, registry, snapshot, 1099)).toEqual(missing);
		expect(compareCheckpointFloors(p, c, registry, snapshot, 1100)).toEqual({ status: "met" });
		expect(compareCheckpointFloors(p, c, registry, snapshot, 1899)).toEqual({ status: "met" });
		expect(compareCheckpointFloors(p, c, registry, snapshot, 1900)).toEqual(expired);
		error(() => compareCheckpointFloors(p, c, registry, snapshot, Number.NaN));
		error(() =>
			compareCheckpointFloors(
				p,
				c,
				registry,
				{ ...snapshot, mode: "boundedStale" } as unknown as CheckpointSnapshot,
				1200,
			),
		);
		error(() => compareCheckpointFloors(p, c, registry, { ...snapshot, snapshotId: "" }, 1200));
		error(() => compareCheckpointFloors(p, c, registry, { ...snapshot, validUntilMs: 1100 }, 1200));
	});
	test("comparison does not authenticate tokens or validate their clock lifetime", () => {
		const { p, c, registry, snapshot } = setup();
		const old = { ...p, issuedAtMs: 0, expiresAtMs: 1 };
		expect(compareCheckpointFloors(old, c, registry, snapshot, 1200)).toEqual({ status: "met" });
	});
});
