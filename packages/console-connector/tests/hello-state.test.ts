/** ROLEBOOK-103: what `hello` reports, how large it may grow, and tenant keys that must stay bounded. */
import { afterEach, describe, expect, test } from "bun:test";
import {
	type CommandParams,
	type Hello,
	MAX_FRAME_BYTES,
	MAX_FRAME_NODES,
	Hello as HelloSchema,
	parseFrame,
	withinJsonBounds,
} from "@rolebook/console-protocol";
import { sha256, tenantStateKey, TENANT_ROLES_PREFIX } from "../src/commands.js";
import { fitHello } from "../src/hello-size.js";
import { createMemoryConnectorStateStore } from "../src/index.js";
import { document, ENVIRONMENT, schema as appSchema, TENANT } from "./fixture.js";
import { scenario, until } from "./support.js";

type RoleSet = CommandParams<"tenantRoles.set">;
const signed = (set: Omit<RoleSet, "hash">): RoleSet => ({ ...set, hash: sha256(set.roles) });
const reader = {
	label: "custom:reader",
	resourceType: "project",
	name: "Reader",
	template: "viewer",
	rules: [{ effect: "allow" as const, permission: "project:read" }],
	revision: 1,
	expectedRevision: 0,
	available: true,
};
const OPERATOR = { type: "user", id: "usr_operator" };

let current: Awaited<ReturnType<typeof scenario>> | undefined;
afterEach(async () => {
	await current?.dispose();
	current = undefined;
});

async function restartedHello(s: Awaited<ReturnType<typeof scenario>>) {
	await s.connector.stop();
	const { connectorFor } = await import("./fixture.js");
	s.connector = connectorFor(s.harness, s.cloud.url, [s.key]);
	await s.connector.start();
	return s.cloud.nextFrame("hello", 3000);
}

describe("hello reconciles with Sharing's live state", () => {
	test("a local publish over the console's policy is not reported as the console's", async () => {
		current = await scenario();
		const s = current;
		const next = {
			...document,
			roles: {
				...document.roles,
				project_commenter: {
					label: "Commenter",
					scope: "project",
					rules: [{ effect: "allow" as const, permission: "project:read" }],
				},
			},
		};
		const hash = sha256(next);
		await s.cloud.signAndSend("policy.activate", { number: 3, hash, document: next });
		expect(await s.result()).toMatchObject({ ok: true, result: { number: 3, hash } });
		expect((await restartedHello(s)).activePolicy).toEqual({ number: 3, hash });

		// An operator publishes locally over it.
		const sharing = s.harness.sharing;
		const active = await sharing.refresh();
		const base = await sharing.policies.readVersion({ digest: active.digest });
		if (!base.ok) throw new Error("no base");
		const local = await sharing.policies.saveDraft({
			policy: {
				...base.policy,
				roles: {
					...base.policy.roles,
					project_local: {
						scope: "project",
						rules: [{ effect: "allow", permission: "project:read" }],
					},
				},
			} as never,
			label: "local fix",
			actor: OPERATOR,
		});
		if (!local.ok) throw new Error("no local draft");
		expect(
			await sharing.policies.publish({
				digest: local.digest,
				expectedGeneration: active.generation,
				actor: OPERATOR,
			}),
		).toMatchObject({ ok: true });

		// The console's policy 3 is superseded: hello reports none, not number 3.
		expect((await restartedHello(s)).activePolicy).toBeNull();
		await s.cloud.signAndSend("policy.activate", { number: 3, hash, document: next });
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "STALE", details: { code: "POLICY_CHANGED" } },
		});
	});

	test("a local custom-role change drops the tenant's set from the report", async () => {
		current = await scenario();
		const s = current;
		await s.cloud.signAndSend(
			"tenantRoles.set",
			signed({ tenantId: TENANT, revision: 1, roles: [reader] }),
		);
		expect(await s.result()).toMatchObject({ ok: true, result: { revision: 1 } });
		expect((await restartedHello(s)).tenantRoles[TENANT]).toEqual({
			revision: 1,
			hash: sha256([reader]),
		});

		const listed = await s.harness.sharing.customRoles.list({ tenantId: TENANT });
		if (!listed.ok) throw new Error("no roles");
		expect(
			await s.harness.sharing.customRoles.define({
				tenantId: TENANT,
				resourceType: "project",
				name: "custom:local",
				template: "viewer",
				rules: [{ effect: "allow", permission: "project:read" }],
				expectedRevision: listed.revision,
				actor: OPERATOR,
			}),
		).toMatchObject({ ok: true });

		const hello = await restartedHello(s);
		expect(Object.hasOwn(hello.tenantRoles, TENANT)).toBe(false);
		// Sending the set again finds it in place and refreshes the live revision via CAS, so the
		// next hello reports the tenant again.
		await s.cloud.signAndSend(
			"tenantRoles.set",
			signed({ tenantId: TENANT, revision: 1, roles: [reader] }),
		);
		expect(await s.result()).toMatchObject({ ok: true, result: { revision: 1 } });
		expect((await restartedHello(s)).tenantRoles[TENANT]).toEqual({
			revision: 1,
			hash: sha256([reader]),
		});
	});

	test("a failed newer role set preserves sharingRevision so local drift is still detected", async () => {
		current = await scenario();
		const s = current;
		await s.cloud.signAndSend(
			"tenantRoles.set",
			signed({ tenantId: TENANT, revision: 1, roles: [reader] }),
		);
		expect(await s.result()).toMatchObject({ ok: true, result: { revision: 1 } });

		// Attempt rev 2 with an invalid template: reserves, Sharing refuses, release() runs.
		const invalid = { ...reader, template: "no-such-template", revision: 2, expectedRevision: 1 };
		await s.cloud.signAndSend(
			"tenantRoles.set",
			signed({ tenantId: TENANT, revision: 2, roles: [invalid] }),
		);
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "POLICY_INVALID" } });

		// Mutate Sharing locally after the refused rev 2: hello must still detect drift and omit TENANT.
		const listed = await s.harness.sharing.customRoles.list({ tenantId: TENANT });
		if (!listed.ok) throw new Error("no roles");
		expect(
			await s.harness.sharing.customRoles.define({
				tenantId: TENANT,
				resourceType: "project",
				name: "custom:after_failed_v2",
				template: "viewer",
				rules: [{ effect: "allow", permission: "project:read" }],
				expectedRevision: listed.revision,
				actor: OPERATOR,
			}),
		).toMatchObject({ ok: true });
		expect(Object.hasOwn((await restartedHello(s)).tenantRoles, TENANT)).toBe(false);
	});

	test("completed-set replay fails closed if sharingRevision repair CAS fails without a superseding write", async () => {
		current = await scenario();
		const s = current;
		await s.cloud.signAndSend(
			"tenantRoles.set",
			signed({ tenantId: TENANT, revision: 1, roles: [reader] }),
		);
		expect(await s.result()).toMatchObject({ ok: true, result: { revision: 1 } });

		// Make an unrelated local custom role change so Sharing's revision advances while `reader` stays in place.
		const listed = await s.harness.sharing.customRoles.list({ tenantId: TENANT });
		if (!listed.ok) throw new Error("no roles");
		expect(
			await s.harness.sharing.customRoles.define({
				tenantId: TENANT,
				resourceType: "project",
				name: "custom:local_unrelated",
				template: "viewer",
				rules: [{ effect: "allow", permission: "project:read" }],
				expectedRevision: listed.revision,
				actor: OPERATOR,
			}),
		).toMatchObject({ ok: true });

		// Restart with a state store whose compareAndSet fails on the tenant-roles key so replay
		// cannot repair sharingRevision and must return retryable INTERNAL rather than claiming ok.
		await s.connector.stop();
		const { connectorFor } = await import("./fixture.js");
		const { createSqlConnectorStateStore } = await import("../src/index.js");
		const underlying = createSqlConnectorStateStore({
			executor: s.harness.executor,
			dialect: "sqlite",
			environmentId: ENVIRONMENT,
		});
		const key = tenantStateKey(TENANT_ROLES_PREFIX, TENANT);
		s.connector = connectorFor(s.harness, s.cloud.url, [s.key], {
			state: {
				...underlying,
				compareAndSet: async (k, expected, next) =>
					k === key ? false : underlying.compareAndSet(k, expected, next),
			},
		});
		await s.connector.start();
		await s.cloud.nextFrame("hello", 3000);
		await s.cloud.signAndSend(
			"tenantRoles.set",
			signed({ tenantId: TENANT, revision: 1, roles: [reader] }),
		);
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "INTERNAL", retryable: true },
		});
	});

	test("unavailable live-state readers suppress policy and role claims when stored evidence exists", async () => {
		current = await scenario();
		const s = current;
		const next = {
			...document,
			roles: {
				...document.roles,
				project_commenter: {
					label: "Commenter",
					scope: "project",
					rules: [{ effect: "allow" as const, permission: "project:read" }],
				},
			},
		};
		const hash = sha256(next);
		await s.cloud.signAndSend("policy.activate", { number: 3, hash, document: next });
		expect(await s.result()).toMatchObject({ ok: true });
		await s.cloud.signAndSend(
			"tenantRoles.set",
			signed({ tenantId: TENANT, revision: 1, roles: [reader] }),
		);
		expect(await s.result()).toMatchObject({ ok: true });

		// Restart with a Sharing instance whose live readers throw: hello succeeds, suppressing both claims.
		await s.connector.stop();
		const { connectorFor } = await import("./fixture.js");
		const failingSharing = {
			...s.harness.sharing,
			refresh: async () => {
				throw new Error("policy store down");
			},
			customRoles: {
				...s.harness.sharing.customRoles,
				list: async () => {
					throw new Error("role store down");
				},
			},
		};
		s.connector = connectorFor(s.harness, s.cloud.url, [s.key], {
			sharing: failingSharing as never,
		});
		await s.connector.start();
		const hello = await s.cloud.nextFrame("hello", 3000);
		expect(hello.activePolicy).toBeNull();
		expect(hello.tenantRoles).toEqual({});
	});
});

describe("hello stays within one frame", () => {
	const base: Hello = HelloSchema.parse({
		type: "hello",
		v: 1,
		environmentId: ENVIRONMENT,
		serviceKey: "sk",
		instanceId: "inst_1",
		connector: { name: "t", version: "0" },
		runtime: "Bun",
		capabilities: ["tenantRoles"],
		schema: appSchema,
		activePolicy: null,
		tenantRoles: {},
		highestAppliedSeq: 0,
		signingKids: ["sk_1"],
		clock: new Date(0).toISOString(),
	} as never);
	const state = { revision: 7, hash: "a".repeat(64) };
	const many = (count: number) =>
		Object.fromEntries(
			Array.from({ length: count }, (_, index) => [
				`tenant_${String(index).padStart(6, "0")}_${"x".repeat(100)}`,
				state,
			]),
		);

	test("a hello that fits is sent unchanged", () => {
		const small = { ...base, tenantRoles: many(10) };
		expect(fitHello(small)).toBe(small);
	});

	test("an oversized role-set report is cut in tenant order and marked truncated", () => {
		const roles = many(8000);
		// A tenant named `__proto__` is an own entry, as JSON decodes it.
		const big = {
			...base,
			tenantRoles: Object.fromEntries([["__proto__", state], ...Object.entries(roles)]),
		};
		expect(Buffer.byteLength(JSON.stringify(big))).toBeGreaterThan(MAX_FRAME_BYTES);
		const fitted = fitHello(big) as Hello;
		const text = JSON.stringify(fitted);
		expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_FRAME_BYTES);
		expect(fitted.tenantRolesTruncated).toBe(true);
		const kept = Object.keys(fitted.tenantRoles);
		expect(kept.length).toBeGreaterThan(1000);
		expect(kept.length).toBeLessThan(8001);
		// Ascending order: `__proto__` sorts before `tenant_…` and stays an own entry.
		expect(kept[0]).toBe("__proto__");
		expect(kept.slice(1)).toEqual(
			Object.keys(roles)
				.sort()
				.slice(0, kept.length - 1),
		);
		// The cut frame is a valid hello and one more tenant would not have fitted.
		expect(HelloSchema.safeParse(JSON.parse(text)).success).toBe(true);
		const next = Object.keys(roles).sort()[kept.length - 1] as string;
		const grown = { ...fitted, tenantRoles: { ...fitted.tenantRoles, [next]: state } };
		expect(Buffer.byteLength(JSON.stringify(grown))).toBeGreaterThan(MAX_FRAME_BYTES);
		// Exactly at the limit is allowed.
		expect(fitHello(big, Buffer.byteLength(text))).toEqual(fitted);
	});

	test("no hello fits: none is built", () => {
		expect(fitHello({ ...base, tenantRoles: many(3) }, 10)).toBeUndefined();
	});

	test("fitHello also enforces MAX_FRAME_NODES and MAX_FRAME_DEPTH", () => {
		// 11,500 valid tenants exceed MAX_FRAME_NODES (65,536) even when byte limit is relaxed, so
		// fitHello cuts tenantRoles to stay within MAX_FRAME_NODES and produce a parseable frame.
		const shortTenants = Object.fromEntries(
			Array.from({ length: 11_500 }, (_, index) => [`t${index}`, state]),
		);
		const overNodes: Hello = { ...base, tenantRoles: shortTenants };
		const raw = JSON.stringify(overNodes);
		expect(withinJsonBounds(raw)).toBe(false);
		const fitted = fitHello(overNodes, Buffer.byteLength(raw) + 1024) as Hello;
		expect(fitted).toBeDefined();
		expect(fitted.tenantRolesTruncated).toBe(true);
		const fittedText = JSON.stringify(fitted);
		expect(withinJsonBounds(fittedText)).toBe(true);
		expect(Object.keys(fitted.tenantRoles).length).toBeGreaterThan(5_000);
		expect(Object.keys(fitted.tenantRoles).length).toBeLessThan(11_500);
		expect(MAX_FRAME_NODES).toBe(65_536);
		// Deeply nested base hello exceeds MAX_FRAME_DEPTH and returns undefined (halting with 4400).
		let nested: unknown = "leaf";
		for (let index = 0; index < 70; index += 1) nested = { nested };
		const tooDeep = { ...base, schema: nested as never };
		expect(fitHello(tooDeep)).toBeUndefined();
		expect(HelloSchema.safeParse(JSON.parse(fittedText)).success).toBe(true);
		// Also verify a smaller byte-bounded fit passes full parseFrame().
		const parseable = fitHello(overNodes) as Hello;
		expect(() => parseFrame(JSON.stringify(parseable))).not.toThrow();
	});

	test("the connector sends a cut hello for many tenants instead of being refused forever", async () => {
		const store = createMemoryConnectorStateStore({ environmentId: ENVIRONMENT });
		for (const [tenantId, value] of Object.entries(many(6000)))
			await store.write(
				tenantStateKey(TENANT_ROLES_PREFIX, tenantId),
				JSON.stringify({ tenantId, ...value }),
			);
		current = await scenario({ overrides: { state: store, isTenantEnabled: () => true } });
		const s = current;
		await s.connector.stop();
		const { connectorFor } = await import("./fixture.js");
		s.connector = connectorFor(s.harness, s.cloud.url, [s.key], {
			state: store,
			isTenantEnabled: () => true,
		});
		await s.connector.start();
		const hello = await s.cloud.nextFrame("hello", 10_000);
		expect(hello.tenantRolesTruncated).toBe(true);
		expect(Object.keys(hello.tenantRoles).length).toBeGreaterThan(1000);
	}, 30_000);

	test("an application schema too large for any hello halts instead of reconnecting", async () => {
		const huge = { ...appSchema, app: { name: "x".repeat(MAX_FRAME_BYTES) } };
		current = await scenario();
		const s = current;
		await s.connector.stop();
		const { connectorFor } = await import("./fixture.js");
		const events: { type: string; code?: number }[] = [];
		s.connector = connectorFor(s.harness, s.cloud.url, [s.key], { schema: huge as never });
		for (const type of ["disconnected", "halted"] as const)
			s.connector.events.on(type, (event) => events.push(event));
		await s.connector.start();
		await until(() => events.some((event) => event.type === "halted"));
		expect(events).toEqual([
			{ type: "disconnected", code: 4400 },
			{ type: "halted", code: 4400 },
		]);
		// It does not try again.
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(events).toHaveLength(2);
	});
});

describe("tenant state keys stay within the store's bound", () => {
	test("a long non-ASCII tenant ID is stored under a hashed key", () => {
		const cjk = "租".repeat(56);
		expect(`${TENANT_ROLES_PREFIX}${encodeURIComponent(cjk)}`.length).toBeGreaterThan(512);
		const key = tenantStateKey(TENANT_ROLES_PREFIX, cjk);
		expect(key).toMatch(/^tenantRoles\/#[0-9a-f]{64}$/);
		// Every ID that fitted before keeps its key, and IDs never share one.
		expect(tenantStateKey(TENANT_ROLES_PREFIX, TENANT)).toBe(`tenantRoles/${TENANT}`);
		expect(tenantStateKey(TENANT_ROLES_PREFIX, "#x")).toBe("tenantRoles/%23x");
		expect(tenantStateKey(TENANT_ROLES_PREFIX, "租".repeat(57))).not.toBe(key);
		expect(tenantStateKey(TENANT_ROLES_PREFIX, "\ud800".repeat(60))).not.toBe(
			tenantStateKey(TENANT_ROLES_PREFIX, "\udc00".repeat(60)),
		);
		// The longest tenant ID, in four-byte characters, still fits.
		expect(tenantStateKey(TENANT_ROLES_PREFIX, "😀".repeat(64)).length).toBeLessThanOrEqual(512);
	});

	test("tenantRoles.set for a 56-character CJK tenant ID applies and is reported", async () => {
		const cjk = "租".repeat(56);
		current = await scenario({
			overrides: { isTenantEnabled: (tenantId) => tenantId === cjk || tenantId === TENANT },
		});
		const s = current;
		await s.connector.stop();
		const { connectorFor } = await import("./fixture.js");
		const enabled = (tenantId: string) => tenantId === cjk || tenantId === TENANT;
		s.connector = connectorFor(s.harness, s.cloud.url, [s.key], { isTenantEnabled: enabled });
		await s.connector.start();
		await s.cloud.nextFrame("hello", 3000);
		await s.cloud.signAndSend(
			"tenantRoles.set",
			signed({ tenantId: cjk, revision: 1, roles: [reader] }),
		);
		expect(await s.result()).toMatchObject({ ok: true, result: { tenantId: cjk, revision: 1 } });
		await s.connector.stop();
		s.connector = connectorFor(s.harness, s.cloud.url, [s.key], { isTenantEnabled: enabled });
		await s.connector.start();
		const hello = await s.cloud.nextFrame("hello", 3000);
		expect(hello.tenantRoles[cjk]).toEqual({ revision: 1, hash: sha256([reader]) });
		// A repeat is confirmed from the same record.
		await s.cloud.signAndSend(
			"tenantRoles.set",
			signed({ tenantId: cjk, revision: 1, roles: [reader] }),
		);
		expect(await s.result()).toMatchObject({ ok: true, result: { revision: 1 } });
	});

	test("a hashed record whose tenant does not hash to its key is not reported", async () => {
		const store = createMemoryConnectorStateStore({ environmentId: ENVIRONMENT });
		const cjk = "租".repeat(56);
		await store.write(
			tenantStateKey(TENANT_ROLES_PREFIX, cjk),
			JSON.stringify({ tenantId: TENANT, revision: 1, hash: "a".repeat(64) }),
		);
		current = await scenario();
		const s = current;
		await s.connector.stop();
		const { connectorFor } = await import("./fixture.js");
		s.connector = connectorFor(s.harness, s.cloud.url, [s.key], {
			state: store,
			isTenantEnabled: () => true,
		});
		await s.connector.start();
		const hello = await s.cloud.nextFrame("hello", 3000);
		expect(hello.tenantRoles).toEqual({});
	});
});

describe("default hello identity", () => {
	test("reports @rolebook/console-connector by default and honors an override", async () => {
		current = await scenario();
		const s = current;
		expect((await restartedHello(s)).connector).toEqual({
			name: "@rolebook/console-connector",
			version: "1.0.0",
		});

		await s.connector.stop();
		const { connectorFor } = await import("./fixture.js");
		s.connector = connectorFor(s.harness, s.cloud.url, [s.key], {
			connector: { name: "@rolebook/connector", version: "1.0.0" },
		});
		await s.connector.start();
		expect((await s.cloud.nextFrame("hello", 3000)).connector).toEqual({
			name: "@rolebook/connector",
			version: "1.0.0",
		});
	});
});
