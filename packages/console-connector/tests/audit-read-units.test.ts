/** The parts of `audit.list` that need no database: options, lookup, codec, rate, instants, failures. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateSigningKeyPair } from "@rolebook/console-protocol";
import {
	type AuditReadPosition,
	type AuditReadRow,
	registerSharingAuditReader,
	SharingAuditReadError,
	unsupportedAuditStore,
} from "@rolebook/sharing/internal/transaction-runtime";
import * as sharingRuntime from "@rolebook/sharing/internal/transaction-runtime";
import {
	auditList,
	auditReaders,
	classifyAuditFailure,
	createAuditPage,
	createAuditRate,
	decodeAuditCursor,
	encodeAuditCursor,
	instantMs,
	lookbackFailure,
	type SharingPort,
} from "../src/audit-read.js";
import { CallTimedOut } from "../src/bound.js";
import { capabilities, type CommandFailure, seal, unseal } from "../src/commands.js";
import {
	AUDIT_READ_BURST,
	AUDIT_READ_INTERVAL_MS,
	AUDIT_WORK_BUDGET_MS,
	type ConsoleConnectorOptions,
	createConsoleConnector,
	createMemoryConnectorStateStore,
	MAX_AUDIT_PAGE_BYTES,
	MAX_AUDIT_READER_CALLS,
	MAX_CONCURRENT_AUDIT_READS,
} from "../src/index.js";
import { resolveOptions } from "../src/options.js";
import {
	openSqliteWorld,
	RANGE,
	resourceConfiguration,
	type SqliteWorld,
	staticSharing,
	T0,
} from "./audit-read-fixture.js";
import { CONSOLE, ENVIRONMENT, schema, SERVICE_KEY, TENANT } from "./fixture.js";

let world: SqliteWorld;
let base: ConsoleConnectorOptions;
beforeAll(async () => {
	world = await openSqliteWorld();
	base = {
		url: "ws://127.0.0.1:1/none",
		environmentId: ENVIRONMENT,
		serviceKey: SERVICE_KEY,
		signingKeys: [await generateSigningKeyPair()],
		sharing: world.sharing,
		consolePrincipal: CONSOLE,
		isTenantEnabled: () => true,
		schema,
		state: createMemoryConnectorStateStore({ environmentId: ENVIRONMENT }),
	};
});
afterAll(() => world.close());

const authorize = () => true;
const resolve = (auditRead: unknown, more: object = {}) =>
	resolveOptions({ ...base, ...more, auditRead } as ConsoleConnectorOptions);
/** A Sharing instance whose resource types have these adapters, as an older or other port shows it. */
const portOf = (resources: Record<string, { adapter: unknown }>): SharingPort => ({
	...sharingRuntime,
	getStaticTransactionRuntime: (() => ({ access: { resources } })) as never,
});
const registered = (resourceType: string) => {
	const adapter = {};
	registerSharingAuditReader(adapter, { resourceType, scan: async () => [] });
	return adapter;
};

describe("the auditRead option", () => {
	// Test 3, and the option edges of test 77.
	test.each([
		["a boolean", () => true],
		["null", () => null],
		["an array", () => []],
		["a function", () => () => true],
		[
			"a class instance",
			() =>
				new (class {
					authorize = authorize;
				})(),
		],
		["a misspelled limit", () => ({ authorize, maxLookBackMs: 1_000 })],
		["a symbol key", () => ({ authorize, [Symbol("x")]: 1 })],
		[
			"an accessor",
			() => ({
				get authorize() {
					return authorize;
				},
			}),
		],
		["an inherited authorize", () => Object.create({ authorize })],
	])("refuses %s", (_name, auditRead) => {
		expect(() => resolve(auditRead())).toThrow(new TypeError("Invalid auditRead options"));
	});

	test.each([{}, { authorize: 1 }, { authorize: undefined }, { maxLookbackMs: 1_000 }])(
		"refuses %p without a callback",
		(auditRead) => {
			expect(() => resolve(auditRead)).toThrow(new TypeError("Invalid auditRead authorize"));
		},
	);

	// Test 4.
	test.each([999, 0, -1, 1.5, Number.NaN, "1", "2000", null, 2 ** 53])(
		"refuses maxLookbackMs %p",
		(maxLookbackMs) => {
			expect(() => resolve({ authorize, maxLookbackMs })).toThrow(
				new TypeError("Invalid audit lookback"),
			);
		},
	);
	test("takes any whole limit from a second up, and none", () => {
		for (const maxLookbackMs of [1_000, Number.MAX_SAFE_INTEGER, undefined])
			expect(resolve({ authorize, maxLookbackMs }).auditReadSettings).toMatchObject({
				authorize,
				maxLookbackMs,
			});
		const nullPrototype = Object.assign(Object.create(null), { authorize });
		expect(resolve(nullPrototype).auditReadSettings?.maxLookbackMs).toBeUndefined();
	});

	test("captures the principal, the raw tenant gate and the readers, all frozen", () => {
		const isTenantEnabled = () => true;
		const resolved = resolve({ authorize }, { isTenantEnabled });
		const settings = resolved.auditReadSettings;
		expect(settings?.isTenantEnabled).toBe(isTenantEnabled);
		expect(resolved.isTenantEnabled).not.toBe(isTenantEnabled);
		expect(settings?.principal).toEqual(CONSOLE);
		expect(settings?.principal).not.toBe(CONSOLE);
		expect([...(settings?.readers.keys() ?? [])]).toEqual(["project"]);
		for (const value of [settings, settings?.principal, settings?.readers])
			expect(Object.isFrozen(value)).toBe(true);
	});

	/** Options whose shared values come from getters, and how often each was read. */
	const counted = (values: Record<string, (read: number) => unknown>) => {
		const reads: Record<string, number> = {};
		const options: object = Object.defineProperties(
			{ ...base },
			Object.fromEntries(
				Object.entries(values).map(([name, value]) => [
					name,
					{
						enumerable: true,
						get: () => {
							reads[name] = (reads[name] ?? 0) + 1;
							return value(reads[name]);
						},
					},
				]),
			),
		);
		return { options: options as ConsoleConnectorOptions, reads };
	};

	test("reads what audit reads share with other commands once", () => {
		let ids = 0;
		let types = 0;
		const principal = {
			get type() {
				return ++types === 1 ? CONSOLE.type : "not a type";
			},
			get id() {
				return ++ids === 1 ? CONSOLE.id : "not an ID";
			},
		};
		const first = (value: unknown) => (read: number) => {
			if (read > 1) throw new Error("read twice");
			return value;
		};
		const { options, reads } = counted({
			auditRead: first({ authorize }),
			consolePrincipal: first(principal),
			isTenantEnabled: first(() => true),
			sharing: first(world.sharing),
		});
		const resolved = resolveOptions(options);
		expect(reads).toEqual({ auditRead: 1, consolePrincipal: 1, isTenantEnabled: 1, sharing: 1 });
		expect([types, ids]).toEqual([1, 1]);
		expect(resolved.auditReadSettings?.principal).toEqual(CONSOLE);
		// The same copy, which no later read of the caller's object can change.
		expect(resolved.consolePrincipal).toBe(resolved.auditReadSettings?.principal as never);
		expect(resolved.sharing).toBe(world.sharing);
	});

	test("uses the values it checked, with audit reads on and off", () => {
		for (const auditRead of [undefined, { authorize }]) {
			const other = counted({
				environmentId: (read) => (read === 1 ? "env_other" : ENVIRONMENT),
				auditRead: () => auditRead,
			});
			expect(() => resolveOptions(other.options)).toThrow(
				new TypeError("State store belongs to another environment"),
			);
			expect(other.reads.environmentId).toBe(1);

			const address = counted({
				url: (read) => (read === 1 ? "invalid" : base.url),
				auditRead: () => auditRead,
			});
			expect(() => resolveOptions(address.options)).toThrow(new TypeError("Invalid console URL"));
			expect(address.reads.url).toBe(1);
		}
	});

	test("reads every option once, wherever its getter is", () => {
		const call = () => undefined;
		const values: Record<keyof ConsoleConnectorOptions, unknown> = {
			...base,
			directory: {},
			inspection: true,
			audit: {
				outbox: { claim: call, acknowledge: call, retry: call, quarantine: call },
				toEvent: call,
			},
			auditRead: { authorize },
			enableDecisionEvents: true,
			guardrails: undefined,
			authorizeAdministration: authorize,
			exportInvitationTokens: true,
			accessRead: true,
			readDetails: true,
			policyPreview: true,
			previewSample: () => [],
			delegatedGrants: call,
			connector: { name: "app", version: "2" },
			instanceId: "instance",
			clock: () => new Date(),
			random: () => 0,
			WebSocket,
			idleTimeoutMs: 5_000,
			commandTimeoutMs: 200,
			maxPendingBytes: 2_048,
		};
		const kept = Object.keys(values).filter(
			(name) =>
				// Copied, wrapped or replaced by the settings; the other tests cover those.
				![
					"audit",
					"auditRead",
					"authorizeAdministration",
					"connector",
					"consolePrincipal",
					"guardrails",
					"isTenantEnabled",
					"schema",
					"signingKeys",
					"state",
				].includes(name),
		);
		for (const place of ["own", "not enumerable", "inherited"]) {
			const reads: Record<string, number> = {};
			const holder: object = Object.defineProperties(
				{},
				Object.fromEntries(
					Object.entries(values).map(([name, value]) => [
						name,
						{
							enumerable: place === "own",
							get: () => {
								reads[name] = (reads[name] ?? 0) + 1;
								if (reads[name] > 1) throw new Error(`${name} read twice`);
								return value;
							},
						},
					]),
				),
			);
			const options = place === "inherited" ? (Object.create(holder) as object) : holder;
			const resolved = resolveOptions(options as ConsoleConnectorOptions);
			expect(reads).toEqual(Object.fromEntries(Object.keys(values).map((name) => [name, 1])));
			for (const name of kept as (keyof ConsoleConnectorOptions)[])
				expect(resolved[name]).toBe(values[name] as never);
			for (const name of ["schema", "connector"] as const)
				expect(resolved[name]).toEqual(values[name] as never);
			expect(resolved.auditReadSettings?.authorize).toBe(authorize);
			expect(resolved.auditSettings).toBeDefined();
		}
	});

	test("reads the properties of audit and connector once, and keeps what it checked", () => {
		const call = () => undefined;
		const outbox = { claim: call, acknowledge: call, retry: call, quarantine: call };
		const receivers: unknown[] = [];
		const given = {
			audit: {
				outbox,
				toEvent(this: unknown) {
					receivers.push(this);
				},
				batchSize: 7,
				leaseMs: 5_000,
				pollMs: 300,
			},
			connector: { name: "app", version: "2" },
		};
		const reads: Record<string, number> = {};
		const once = (path: string, values: object, inherited: boolean) => {
			const holder: object = Object.defineProperties(
				{},
				Object.fromEntries(
					Object.entries(values).map(([name, value]) => [
						name,
						{
							get: () => {
								const key = `${path}.${name}`;
								reads[key] = (reads[key] ?? 0) + 1;
								if (reads[key] > 1) throw new Error(`${key} read twice`);
								return value;
							},
						},
					]),
				),
			);
			return inherited ? (Object.create(holder) as object) : holder;
		};
		for (const inherited of [false, true]) {
			for (const key of Object.keys(reads)) delete reads[key];
			const audit = once("audit", given.audit, inherited);
			const resolved = resolveOptions({
				...base,
				audit,
				connector: once("connector", given.connector, inherited),
			} as ConsoleConnectorOptions);
			expect(resolved.connector).toEqual(given.connector);
			expect(resolved.auditSettings).toEqual({ batchSize: 7, leaseMs: 5_000, pollMs: 300 });
			for (const _use of [1, 2]) {
				// A service of the caller, held as it is.
				expect(resolved.audit?.outbox).toBe(outbox as never);
				resolved.audit?.toEvent({} as never);
				expect(receivers.pop()).toBe(audit);
			}
			expect(reads).toEqual({
				"audit.outbox": 1,
				"audit.toEvent": 1,
				"audit.batchSize": 1,
				"audit.leaseMs": 1,
				"audit.pollMs": 1,
				"connector.name": 1,
				"connector.version": 1,
			});
		}
	});

	test("replacing a property later changes no captured value, and toEvent sees the live audit object", () => {
		const call = () => undefined;
		const outbox = { claim: call, acknowledge: call, retry: call, quarantine: call };
		const mapped: unknown[] = [];
		const audit = {
			outbox,
			toEvent(this: { readonly batchSize: number }) {
				mapped.push(["first", this.batchSize]);
			},
			batchSize: 7,
		};
		const connector = { name: "app", version: "2" };
		const changed = structuredClone(schema) as { app: { name: string }; policyResources: object };
		const resolved = resolveOptions({
			...base,
			audit,
			connector,
			schema: changed,
		} as unknown as ConsoleConnectorOptions);
		audit.outbox = { ...outbox };
		audit.toEvent = () => void mapped.push("second");
		audit.batchSize = 9;
		connector.name = "other";
		changed.app.name = "other";
		changed.policyResources = "not a schema" as never;
		resolved.audit?.toEvent({} as never);
		// The captured callback, on the caller's own object as it is now.
		expect(mapped).toEqual([["first", 9]]);
		expect(resolved.audit?.batchSize).toBe(7);
		expect(resolved.auditSettings?.batchSize).toBe(7);
		expect(resolved.audit?.outbox).toBe(outbox as never);
		expect(resolved.connector).toEqual({ name: "app", version: "2" });
		expect(resolved.schema).toEqual(schema);
	});

	test("the default connector name is reported without the option", () => {
		expect(resolve(undefined).connector).toEqual({
			name: "@rolebook/console-connector",
			version: "1.0.0",
		});
	});

	test("uses the store environment and the signing keys it checked", async () => {
		let environments = 0;
		const state = Object.create(base.state, {
			environmentId: { get: () => (++environments === 1 ? ENVIRONMENT : "env_other") },
		}) as ConsoleConnectorOptions["state"];
		expect(resolve({ authorize }, { state }).state.environmentId).toBe(ENVIRONMENT);
		expect(environments).toBe(1);

		const [good] = base.signingKeys as [ConsoleConnectorOptions["signingKeys"][number]];
		const other = await generateSigningKeyPair();
		const reads = { kid: 0, publicKey: 0 };
		const key = {
			get kid() {
				return ++reads.kid === 1 ? good.kid : other.kid;
			},
			get publicKey() {
				return ++reads.publicKey === 1 ? good.publicKey : other.publicKey;
			},
		};
		const { signingKeys } = resolve({ authorize }, { signingKeys: [key] });
		expect(signingKeys).toEqual([{ kid: good.kid, publicKey: good.publicKey }]);
		expect(reads).toEqual({ kid: 1, publicKey: 1 });
		for (const signingKeys of [[null], [undefined], ["key"], [{}], Array(1), [], null])
			expect(() => resolve({ authorize }, { signingKeys })).toThrow(
				new TypeError("Invalid signing keys"),
			);
	});

	test.each([
		["nothing", 0],
		["nine keys", 9],
		["another key", 1],
	])("takes signing keys by index when the iterator yields %s", async (_, count) => {
		const [good] = base.signingKeys as [ConsoleConnectorOptions["signingKeys"][number]];
		const others = await Promise.all(Array.from({ length: 9 }, () => generateSigningKeyPair()));
		const signingKeys = Object.assign([good], {
			*[Symbol.iterator]() {
				yield* others.slice(0, count);
			},
		});
		expect(resolveOptions({ ...base, signingKeys }).signingKeys).toEqual([
			{ kid: good.kid, publicKey: good.publicKey },
		]);
	});

	test("refuses a signing key that is not an object", () => {
		const [good] = base.signingKeys as [ConsoleConnectorOptions["signingKeys"][number]];
		const callable = Object.assign(() => {}, { kid: good.kid, publicKey: good.publicKey });
		expect(() => resolveOptions({ ...base, signingKeys: [callable] })).toThrow(
			new TypeError("Invalid signing keys"),
		);
	});

	test("stops at the first invalid signing key", () => {
		const throwing = {
			get kid(): string {
				throw new Error("later getter");
			},
		};
		const signingKeys = [null, throwing] as unknown as ConsoleConnectorOptions["signingKeys"];
		expect(() => resolveOptions({ ...base, signingKeys })).toThrow(
			new TypeError("Invalid signing keys"),
		);
	});

	test("refuses a hole in the signing keys", () => {
		expect(() => resolveOptions({ ...base, signingKeys: Array(1) })).toThrow(
			new TypeError("Invalid signing keys"),
		);
	});

	test("asks the same tenant gate as every other command", async () => {
		for (const enabled of [1, 2, 3, 4]) {
			const { options } = counted({
				auditRead: () => ({ authorize }),
				isTenantEnabled: (read) => () => read === enabled,
			});
			const resolved = resolveOptions(options);
			const ordinary = await resolved.isTenantEnabled(TENANT);
			expect(resolved.auditReadSettings?.isTenantEnabled(TENANT)).toBe(ordinary);
			const { from, to } = RANGE;
			const outcome = await auditList(
				resolved,
				{ tenantId: TENANT, resourceType: "project", range: { from, to } },
				Date.now() + 15_000,
				Date.now(),
				performance.now(),
			);
			expect(outcome.ok).toBe(ordinary);
		}
	});

	test("looks its readers up on the instance other commands use", () => {
		const wrapper = { ...world.sharing, forTenant: world.sharing.forTenant };
		const { options } = counted({
			auditRead: () => ({ authorize }),
			sharing: (read) => (read === 1 ? wrapper : world.sharing),
		});
		expect(() => resolveOptions(options)).toThrow("auditRead needs the Sharing instance");
	});

	test("is not turned on by a property that only looks like its result", () => {
		const settings = resolve({ authorize }).auditReadSettings;
		const resolved = resolveOptions({
			...base,
			auditReadSettings: settings,
		} as ConsoleConnectorOptions);
		expect(resolved.auditReadSettings).toBeUndefined();
		expect(capabilities(resolved)).not.toContain("audit.read");
		expect(capabilities(resolve({ authorize }))).toContain("audit.read");
	});

	test("exports the limits it enforces", () => {
		expect({
			AUDIT_READ_BURST,
			AUDIT_READ_INTERVAL_MS,
			AUDIT_WORK_BUDGET_MS,
			MAX_AUDIT_PAGE_BYTES,
			MAX_AUDIT_READER_CALLS,
			MAX_CONCURRENT_AUDIT_READS,
		}).toEqual({
			AUDIT_READ_BURST: 10,
			AUDIT_READ_INTERVAL_MS: 1_000,
			AUDIT_WORK_BUDGET_MS: 15_000,
			MAX_AUDIT_PAGE_BYTES: 524_288,
			MAX_AUDIT_READER_CALLS: 5,
			MAX_CONCURRENT_AUDIT_READS: 1,
		});
	});
});

describe("the readers of a Sharing instance", () => {
	// Test 5; the PostgreSQL adapter is in audit-read-postgres.test.ts.
	test("are found on a versioned and on a static instance, not on a wrapper", () => {
		const adapter = world.harness.adapter;
		for (const sharing of [
			world.sharing,
			staticSharing({ project: resourceConfiguration(adapter) }),
		])
			expect(auditReaders(sharing).get("project")).toBe(
				sharingRuntime.sharingAuditReader(adapter) as never,
			);
		const wrapper = { ...world.sharing, forTenant: world.sharing.forTenant };
		expect(() =>
			createConsoleConnector({ ...base, sharing: wrapper, auditRead: { authorize } }),
		).toThrow(
			new TypeError(
				"auditRead needs the Sharing instance createSharing or createVersionedSharing returned",
			),
		);
	});

	// Test 6, and the lookup cases of test 77.
	test("are complete, or the option is refused by the type that has none", () => {
		const project = registered("project");
		const missing = (type: string) =>
			new TypeError(`No Sharing audit reader for resource type ${type}`);
		const lookup = (resources: Record<string, { adapter: unknown }>) => () =>
			auditReaders({}, portOf(resources));
		expect(lookup({ project: { adapter: {} } })).toThrow(missing("project"));
		expect(lookup({ folder: { adapter: project } })).toThrow(missing("folder"));
		expect(lookup({ project: { adapter: project }, folder: { adapter: {} } })).toThrow(
			missing("folder"),
		);
		expect(lookup({})).toThrow(new TypeError("auditRead has no resource type to read"));
		const both = lookup({
			project: { adapter: project },
			folder: { adapter: registered("folder") },
		});
		expect([...both().keys()]).toEqual(["project", "folder"]);
	});

	test("are only those the imported Sharing registered", () => {
		// A second copy of the module knows its own adapters only.
		const theirs = new WeakMap<object, unknown>();
		const adapter = {};
		theirs.set(adapter, { resourceType: "project" });
		expect(() => auditReaders({}, portOf({ project: { adapter } }))).toThrow(
			new TypeError("No Sharing audit reader for resource type project"),
		);
	});

	// Test 94, the lookup.
	test("need a Sharing release that has them", () => {
		const { sharingAuditReader: _, ...withoutReader } = sharingRuntime;
		const { isSharingAuditReadError: __, ...withoutError } = sharingRuntime;
		const old = new TypeError("auditRead needs a @rolebook/sharing release with the audit reader");
		for (const port of [withoutReader, withoutError, {}])
			expect(() => auditReaders(world.sharing, port)).toThrow(old);
		// Unset, the port is not looked at.
		expect(resolve(undefined).auditReadSettings).toBeUndefined();
		const { isUnsupportedAuditStore: ___, ...withoutMark } = sharingRuntime;
		expect(auditReaders(world.sharing, withoutMark).size).toBe(1);
	});
});

const position = (values: Partial<AuditReadPosition> = {}): AuditReadPosition => ({
	occurredAt: "2026-01-02T03:04:05.123456Z",
	resourceId: "prj_1",
	eventId: "event_1",
	...values,
});

// Test 69.
describe("a cursor", () => {
	const positions = {
		plain: position(),
		"a leading byte order mark": position({ resourceId: "\uFEFFa", eventId: "\uFEFFb" }),
		"a NUL": position({ resourceId: "a\u0000", eventId: "\u0000\u0000" }),
		"astral characters": position({ resourceId: "\u{1F600}", eventId: "\u{1F600}".repeat(128) }),
		"the longest IDs": position({
			resourceId: "\uFF5E".repeat(128),
			eventId: "\uFF5E".repeat(256),
		}),
		"the shortest IDs": position({ resourceId: "1", eventId: "2" }),
	};
	test.each(Object.entries(positions))("keeps %s, at one length", (_name, value) => {
		const plaintext = encodeAuditCursor(value);
		expect(Buffer.byteLength(plaintext)).toBe(1_185);
		expect(decodeAuditCursor(plaintext)).toEqual(value);
		const options = resolve({ authorize });
		const sealed = seal(options, plaintext, "scope");
		expect(sealed).toMatch(/^[A-Za-z0-9_-]{1618}$/);
		expect(decodeAuditCursor(unseal(options, sealed, "scope"))).toEqual(value);
		expect(() => unseal(options, sealed, "other scope")).toThrow();
	});

	/** A plaintext of the right size around any body. */
	const filled = (body: string, fill = "\u0000") =>
		body + fill.repeat(1_185 - Buffer.byteLength(body));
	const instant = "2026-01-02T03:04:05.123456Z";
	test("has bounds that are included", () => {
		for (const [resource, event] of [
			[1, 1],
			[128, 256],
		] as const) {
			const sized = (length: number) => `${String(length).padStart(3, "0")}${"x".repeat(length)}`;
			expect(decodeAuditCursor(filled(`${instant}${sized(resource)}${sized(event)}`))).toEqual(
				position({ resourceId: "x".repeat(resource), eventId: "x".repeat(event) }),
			);
		}
	});
	const good = `${instant}001a001b`;
	test.each([
		["resource length 000", filled(`${instant}000001b`)],
		["resource length 129", filled(`${instant}129${"x".repeat(129)}001b`)],
		["resource length -01", filled(`${instant}-01a001b`)],
		["resource length with a space", filled(`${instant} 12${"x".repeat(12)}001b`)],
		["resource length 12a", filled(`${instant}12a${"x".repeat(12)}001b`)],
		["event length 000", filled(`${instant}001a000`)],
		["event length 257", filled(`${instant}001a257${"x".repeat(257)}`)],
		["event length past the end", filled(`${instant}001a256b`).slice(0, 40)],
		["one byte short", filled(good).slice(0, -1)],
		["one byte long", `${filled(good)}\u0000`],
		["other padding", filled(good, " ")],
		["text after the event ID", filled(`${good}c`)],
		["half a surrogate pair", filled(`${instant}001\u{1F600}001b`)],
		["an empty text", ""],
		// Test 100, the codec.
		["an instant with an offset", filled("2026-01-02T03:04:05.12+01:00001a001b")],
		["an instant of milliseconds", filled("2026-01-02T03:04:05.123Z   001a001b")],
		["a space for the T", filled("2026-01-02 03:04:05.123456Z001a001b")],
	])("is refused with %s", (_name, plaintext) => {
		expect(decodeAuditCursor(plaintext)).toBeUndefined();
	});
});

// Test 70.
describe("the rate", () => {
	const drained = (at = 0) => {
		const rate = createAuditRate();
		for (let i = 0; i < 10; i++) expect(rate.take(at)).toBe(0);
		return rate;
	};
	test("admits ten at once, then says how long to wait, in whole milliseconds", () => {
		const rate = drained();
		expect(rate.take(0)).toBe(1_000);
		expect(rate.take(1)).toBe(999);
		expect(rate.take(999)).toBe(1);
		expect(rate.take(1_000)).toBe(0);
		expect(rate.take(1_000)).toBe(1_000);
	});
	test("ten samples 100 ms apart earn exactly one", () => {
		const rate = drained();
		const waits = Array.from({ length: 10 }, (_, i) => rate.take((i + 1) * 100));
		expect(waits).toEqual([900, 800, 700, 600, 500, 400, 300, 200, 100, 0]);
		expect(rate.take(1_000)).toBe(1_000);
	});
	test("never holds more than the burst", () => {
		const rate = drained();
		for (let i = 0; i < 10; i++) expect(rate.take(3_600_000)).toBe(0);
		expect(rate.take(3_600_000)).toBe(1_000);
	});
	test("a clock set back earns nothing, and the time it repeats earns nothing twice", () => {
		const rate = drained(5_000);
		expect(rate.take(1_000)).toBe(1_000);
		expect(rate.take(5_000)).toBe(1_000);
		expect(rate.take(5_400)).toBe(600);
		expect(rate.take(4_000)).toBe(600);
		expect(rate.take(6_000)).toBe(0);
	});
});

// Test 84.
describe("the lookback", () => {
	const DAY = Date.parse("2026-01-02T00:00:00.000Z");
	test.each([
		["2026-01-02T00:00:00Z", DAY],
		["2026-01-02T00:00:00.1Z", DAY + 100],
		["2026-01-02T00:00:00.05Z", DAY + 50],
		["2026-01-02T00:00:00.0509999999999Z", DAY + 50],
		["2026-01-02T05:30:00.5+05:30", DAY + 500],
		["2026-01-01T19:00:00-05:00", DAY],
		["1969-12-31T23:59:59.999999Z", -1],
		["1969-12-31T23:59:59Z", -1_000],
		["2026-02-30T00:00:00Z", undefined],
		["2026-01-02T24:00:00Z", undefined],
		["2026-01-02T00:00:00+24:00", undefined],
		["2026-01-02T00:00:00+00:60", undefined],
		["2026-01-02", undefined],
	])("reads %s", (text, expected) => {
		expect(instantMs(text)).toBe(expected);
	});

	const judge = (from: string, floor: number, limit = 1_000) => {
		const failure = lookbackFailure(floor + limit, limit, instantMs(from));
		return (
			failure && { code: failure.code, retryable: failure.retryable, details: failure.details }
		);
	};
	const refusal = (earliestFrom?: string) => ({
		code: "INVALID_PARAMS" as const,
		retryable: false,
		details: { code: "LOOKBACK", ...(earliestFrom ? { earliestFrom } : {}) },
	});
	test("compares instants, and the floor itself is allowed", () => {
		const floor = DAY + 50;
		expect(judge("2026-01-02T00:00:00.049999Z", floor)).toEqual(
			refusal("2026-01-02T00:00:00.050Z"),
		);
		expect(judge("2026-01-02T00:00:00.050000Z", floor)).toBeUndefined();
		expect(judge("2026-01-02T00:00:00.050001Z", floor)).toBeUndefined();
	});
	test("a floor before year 1 refuses nothing and formats nothing", () => {
		const first = Date.parse("0001-01-01T00:00:00.000Z");
		for (const from of ["0000-01-01T00:00:00Z", "0001-01-01T00:00:00Z"]) {
			expect(judge(from, T0 - Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)).toBeUndefined();
			expect(judge(from, Date.parse("0000-06-01T00:00:00.000Z"))).toBeUndefined();
			expect(judge(from, first)).toBeUndefined();
			expect(judge(from, first + 1)).toEqual(refusal("0001-01-01T00:00:00.001Z"));
		}
		// A clock before 1970 takes the subtraction out of the whole numbers a double can tell apart.
		expect(
			lookbackFailure(-62_000_000_000_000, Number.MAX_SAFE_INTEGER, instantMs(RANGE.from)),
		).toBeUndefined();
	});
	test("a floor past year 9999 is refused without an instant nobody could send", () => {
		const last = Date.parse("9999-12-31T23:59:59.999Z");
		expect(judge(RANGE.from, last)).toEqual(refusal("9999-12-31T23:59:59.999Z"));
		expect(judge(RANGE.from, last + 1)).toEqual(refusal());
	});
	test("something that is not an instant is not a range", () => {
		expect(lookbackFailure(T0, 1_000, undefined)).toMatchObject({
			code: "INVALID_PARAMS",
			details: undefined,
		});
	});
});

// Test 41.
test("the first event of a page is kept whatever its size, a second one is not", () => {
	const row = { event: { id: "evt_1" }, position: position(), otherTenantIds: [] };
	const page = createAuditPage(1);
	expect(page.add(row as unknown as AuditReadRow)).toBe(true);
	expect(page.add(row as unknown as AuditReadRow)).toBe(false);
	expect(page.rows).toHaveLength(1);
});

test("a page counts bytes, not characters, and the comma after each event", () => {
	const row = (id: string) =>
		({ event: { id }, position: position(), otherTenantIds: [] }) as unknown as AuditReadRow;
	const size = Buffer.byteLength(JSON.stringify({ id: "\uFF5E" })) + 1;
	for (const [room, second] of [
		[2 * size, true],
		[2 * size - 1, false],
	] as const) {
		const page = createAuditPage(2_200 + room);
		expect(page.add(row("\uFF5E"))).toBe(true);
		expect(page.add(row("\uFF5E"))).toBe(second);
	}
});

describe("a rejection is classified", () => {
	const busyMetadata = { errcode: 5, extendedCode: 261, cause: { code: "SQLITE_BUSY" } };
	const branded = (code: ConstructorParameters<typeof SharingAuditReadError>[0]) =>
		new SharingAuditReadError(code);
	// Test 75, and the classification of tests 48 and 94.
	test.each([
		[
			"a refused request",
			Object.assign(branded("INVALID_REQUEST"), busyMetadata),
			"invalid_request",
		],
		["a bad row", Object.assign(branded("INVALID_AUDIT_ROW"), busyMetadata), "invalid_row"],
		["a broken contract", Object.assign(branded("READER_CONTRACT"), busyMetadata), "contract"],
		["a code of a later Sharing", branded("LATER" as never), "contract"],
		[
			"a marked store",
			Object.assign(unsupportedAuditStore(new Error("x")), { code: "SQLITE_BUSY" }),
			"unsupported",
		],
		["a timeout", Object.assign(new CallTimedOut(), { code: "40001" }), "timeout"],
		["a lost race", { code: "40001" }, "race"],
		["a busy cause", { cause: { code: "SQLITE_BUSY" } }, "race"],
		["an unmarked refusal", new Error("needs UTF-8"), "other"],
		["an executor's own refusal", { code: "QUERY_CONFIGURATION_INVALID" }, "other"],
		["a stolen code", { code: "INVALID_AUDIT_ROW" }, "other"],
		["nothing", undefined, "other"],
		["a symbol", Symbol("x"), "other"],
	] as const)("%s", (_name, error, expected) => {
		expect(classifyAuditFailure(error)).toBe(expected);
	});

	test("a code that cannot be read is a broken contract", () => {
		const error = branded("INVALID_AUDIT_ROW");
		Object.defineProperty(error, "code", {
			get() {
				throw new Error("trap");
			},
		});
		expect(classifyAuditFailure(error)).toBe("contract");
	});

	test("without Sharing's mark, a marked refusal is an ordinary failure", () => {
		const { isUnsupportedAuditStore: _, ...older } = sharingRuntime;
		const error = unsupportedAuditStore(new Error("needs UTF-8"));
		expect(classifyAuditFailure(error, older)).toBe("other");
		expect(classifyAuditFailure(error)).toBe("unsupported");
	});
});

// Test 95, the admission sample.
test.each([undefined, Number.NaN])(
	"an admission sample of %p is refused after the tenant gate, before the clock is read",
	async (admittedAt) => {
		const asked: string[] = [];
		let samples = 0;
		let enabled = true;
		const options = resolve(
			{ authorize },
			{
				isTenantEnabled(tenant: string) {
					asked.push(tenant);
					return enabled;
				},
				clock() {
					samples++;
					return new Date(T0);
				},
			},
		);
		const run = () =>
			auditList(
				options,
				{ tenantId: TENANT, resourceType: "project", range: RANGE },
				T0 + 15_000,
				admittedAt,
				performance.now(),
			);
		const outcome = await run();
		expect(outcome).toMatchObject({ ok: false, failure: { code: "CLOCK_SKEW", retryable: false } });
		expect(asked).toEqual([TENANT]);
		expect(samples).toBe(0);
		expect(outcome.close()).toEqual({ at: T0 });
		enabled = false;
		expect(await run()).toMatchObject({ failure: { code: "TENANT_NOT_ENABLED" } });
	},
);

test("a defect in the handler itself answers a fixed failure", async () => {
	const outcome = await auditList(resolve({ authorize }), "not parameters", T0, T0, 0);
	expect(outcome).toMatchObject({ ok: false, diagnostic: "read_failed" });
	expect((outcome as { failure: CommandFailure }).failure).toMatchObject({
		code: "INTERNAL",
		retryable: true,
		message: "INTERNAL",
		details: undefined,
	});
});
