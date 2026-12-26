import { afterEach, describe, expect, test } from "bun:test";
import { definePolicy } from "@rolebook/core";
import { compilePolicyV2 } from "@rolebook/core/typed";
import { createDecisionService } from "../src/index.js";
import type { DecisionServiceConfig, Registry } from "../src/index.js";
import {
	checkPath,
	cleanup,
	countingRandom,
	envelope,
	FakeClock,
	fakeVerifier,
	p1,
	POLICY_BYTES,
	POLICY_DOC,
	post,
	send,
	setup,
} from "./helpers.js";

afterEach(cleanup);

const harness = setup();
const provider = harness.provider;

function base(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		clock: new FakeClock(),
		randomBytes: countingRandom,
		credentialVerifier: fakeVerifier(),
		initialRegistry: harness.registry(),
		...overrides,
	};
}

function create(config: Record<string, unknown>): unknown {
	return createDecisionService(config as unknown as DecisionServiceConfig);
}

function scope(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return { ...harness.scope("acme"), ...overrides };
}

function grant(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		credentialId: "cred",
		actorId: "actor",
		scopeId: "acme",
		operations: ["check"],
		subjectSelector: { kind: "any_in_scope" },
		...overrides,
	};
}

function registry(grants: unknown[], scopes: unknown[] = [scope()]): Record<string, unknown> {
	return { grants, scopes };
}

/** The resources and roles of `POLICY_DOC` without its `where` rule: valid in both policy formats. */
const SHARED_POLICY = {
	resources: POLICY_DOC.resources,
	roles: {
		...POLICY_DOC.roles,
		workspace_editor: {
			...POLICY_DOC.roles.workspace_editor,
			rules: POLICY_DOC.roles.workspace_editor.rules.filter((rule) => !("where" in rule)),
		},
	},
};
const TYPED_POLICY = {
	...SHARED_POLICY,
	format: "rolebook-policy",
	version: 2,
	schema: {
		subject: {},
		context: {},
		resources: { organization: {}, workspace: {}, project: {} },
	},
	definitions: {},
};

describe("constructor configuration", () => {
	test("only its envelope makes the typed policy one this service refuses", () => {
		expect(compilePolicyV2(TYPED_POLICY)).toMatchObject({ ok: true });
		expect(() => definePolicy(TYPED_POLICY as never)).toThrow(
			"policy requires resources and roles",
		);
		const initialRegistry = registry([], [scope({ policyP1: p1(SHARED_POLICY) })]);
		const service = create(base({ initialRegistry })) as { close: () => Promise<void> };
		void service.close();
	});

	test("a valid configuration constructs a frozen service with no listener", () => {
		const service = create(base()) as Record<string, unknown>;
		expect(Object.isFrozen(service)).toBe(true);
		expect(Object.keys(service).sort()).toEqual([
			"close",
			"decisionTelemetryMetrics",
			"fetch",
			"replaceRegistry",
		]);
		void (service["close"] as () => Promise<void>)();
	});

	test("the closed config object rejects unknown, missing and mistyped fields", () => {
		const invalid: unknown[] = [
			null,
			[],
			base({ extra: 1 }),
			{ ...base(), clock: undefined },
			base({ clock: null }),
			base({ clock: "now" }),
			base({ clock: { wallNowMs: () => 1 } }),
			base({ clock: { wallNowMs: 1, monotonicNowMs: () => 1 } }),
			base({ randomBytes: "random" }),
			base({ credentialVerifier: {} }),
			base({ credentialVerifier: null }),
			base({ onDiagnostic: "log" }),
			base({ initialRegistry: null }),
			Object.create(base()),
			Object.defineProperty(base(), "clock", { get: () => new FakeClock(), enumerable: true }),
			{ ...base(), [Symbol("x")]: 1 },
			base({
				clock: Object.defineProperty({ monotonicNowMs: () => 1 }, "wallNowMs", {
					get() {
						throw new Error("getter");
					},
				}),
			}),
		];
		for (const config of invalid)
			expect(() => create(config as Record<string, unknown>)).toThrow(TypeError);
	});

	test("an explicitly undefined onDiagnostic is treated as absent", () => {
		const service = create(base({ onDiagnostic: undefined })) as { close(): Promise<void> };
		void service.close();
	});

	test("the clock must produce valid readings at construction", () => {
		for (const clock of [
			{ wallNowMs: () => -1, monotonicNowMs: () => 0 },
			{ wallNowMs: () => 1.5, monotonicNowMs: () => 0 },
			{ wallNowMs: () => 0, monotonicNowMs: () => Number.NaN },
			{ wallNowMs: () => 0, monotonicNowMs: () => -1 },
			{
				wallNowMs: () => 0,
				monotonicNowMs: () => {
					throw new Error("no clock");
				},
			},
		])
			expect(() => create(base({ clock }))).toThrow(/clock/);
		const ok = create(base({ clock: { wallNowMs: () => 0, monotonicNowMs: () => 0 } })) as {
			close(): Promise<void>;
		};
		void ok.close();
	});

	test("clock methods are called on their own object", async () => {
		class InstanceClock {
			readonly #start = 1_800_000_000_000;
			wallNowMs(): number {
				return this.#start;
			}
			monotonicNowMs(): number {
				return 5;
			}
		}
		const service = createDecisionService(
			base({ clock: new InstanceClock() }) as unknown as DecisionServiceConfig,
		);
		const response = await service.fetch(post(checkPath(), envelope()));
		expect(response.status).toBe(200);
		// No diagnostic sink is configured: refusals are still answered.
		expect((await service.fetch(post("/nowhere", envelope()))).status).toBe(404);
		await service.close();
	});
});

describe("registry validation", () => {
	const cases: [string, unknown][] = [
		["registry not an object", "registry"],
		["registry extra field", { ...registry([]), extra: [] }],
		["registry missing scopes", { grants: [] }],
		[
			"scopes behind a hostile proxy",
			{
				grants: [],
				scopes: new Proxy([scope()], {
					getPrototypeOf() {
						throw new Error("hostile trap");
					},
				}),
			},
		],
		["grants not an array", { grants: {}, scopes: [scope()] }],
		[
			"sparse scopes",
			{ grants: [], scopes: Object.assign(new Array<unknown>(3), { 0: scope(), 2: scope() }) },
		],
		[
			"scopes subclass array",
			{ grants: [], scopes: Object.setPrototypeOf([scope()], Object.create(Array.prototype)) },
		],
		// Configuration arrays are closed: only `length` and their indices.
		[
			"scopes with an extra named property",
			{ grants: [], scopes: Object.assign([scope()], { note: 1 }) },
		],
		[
			"scopes with a non-enumerable named property",
			{
				grants: [],
				scopes: Object.defineProperty([scope()], "note", { value: 1, enumerable: false }),
			},
		],
		[
			"scopes with a symbol property",
			{ grants: [], scopes: Object.assign([scope()], { [Symbol("x")]: 1 }) },
		],
		[
			"scopes with an accessor element",
			{
				grants: [],
				scopes: Object.defineProperty([], "0", { get: () => scope(), enumerable: true }),
			},
		],
		[
			"operations with an extra named property",
			registry([grant({ operations: Object.assign(["check"], { all: true }) })]),
		],
		["duplicate scope", registry([], [scope(), scope()])],
		["bad scope grammar", registry([], [scope({ scopeId: "-acme" })])],
		["scope id too long", registry([], [scope({ scopeId: "a".repeat(65) })])],
		["unknown scope field", registry([], [scope({ region: "eu" })])],
		["empty generation", registry([], [scope({ generation: "" })])],
		["non-ASCII model", registry([], [scope({ modelId: "modèle" })])],
		["long policy generation", registry([], [scope({ policyGeneration: "p".repeat(129) })])],
		["control character", registry([], [scope({ authorityProfileId: "a\nb" })])],
		["fractional max age", registry([], [scope({ maxFactAgeMs: 1.5 })])],
		["negative max age", registry([], [scope({ maxFactAgeMs: -1 })])],
		["max age too high", registry([], [scope({ maxFactAgeMs: 60001 })])],
		["max age as string", registry([], [scope({ maxFactAgeMs: "5000" })])],
		["provider missing load", registry([], [scope({ provider: {} })])],
		["provider null", registry([], [scope({ provider: null })])],
		["provider primitive", registry([], [scope({ provider: "p" })])],
		[
			"provider load getter throws",
			registry(
				[],
				[
					scope({
						provider: Object.defineProperty({}, "load", {
							get() {
								throw new Error("x");
							},
						}),
					}),
				],
			),
		],
		["policy not bytes", registry([], [scope({ policyP1: JSON.stringify(POLICY_DOC) })])],
		["policy too large", registry([], [scope({ policyP1: new Uint8Array(1024 * 1024 + 1) })])],
		["policy not P1", registry([], [scope({ policyP1: p1(POLICY_DOC).subarray(1) })])],
		[
			"policy invalid for Core",
			registry(
				[],
				[scope({ policyP1: p1({ resources: {}, roles: { r: { scope: "x", rules: [] } } }) })],
			),
		],
		[
			"typed policy envelope",
			registry(
				[],
				[
					scope({
						policyP1: p1(TYPED_POLICY),
					}),
				],
			),
		],
		[
			"policy with duplicate key",
			registry(
				[],
				[
					scope({
						policyP1: new TextEncoder().encode('{"resources":{},"resources":{},"roles":{}}'),
					}),
				],
			),
		],
		["grant to missing scope", registry([grant({ scopeId: "globex" })])],
		["duplicate grant", registry([grant(), grant({ operations: ["check_batch"] })])],
		["empty operations", registry([grant({ operations: [] })])],
		["repeated operation", registry([grant({ operations: ["check", "check"] })])],
		["unknown operation", registry([grant({ operations: ["explain"] })])],
		["unknown grant field", registry([grant({ tenant: "acme" })])],
		["empty credential", registry([grant({ credentialId: "" })])],
		["long actor", registry([grant({ actorId: "a".repeat(129) })])],
		["grant bad scope grammar", registry([grant({ scopeId: "acme/x" })])],
		["selector missing", registry([grant({ subjectSelector: undefined })])],
		["selector unknown kind", registry([grant({ subjectSelector: { kind: "anyone" } })])],
		[
			"any selector extra",
			registry([
				grant({ subjectSelector: { kind: "any_in_scope", subject: { type: "user", id: "a" } } }),
			]),
		],
		["bound selector without subject", registry([grant({ subjectSelector: { kind: "bound" } })])],
		[
			"bound selector bad ref",
			registry([grant({ subjectSelector: { kind: "bound", subject: { type: "user" } } })]),
		],
		[
			"bound selector unsafe type",
			registry([
				grant({ subjectSelector: { kind: "bound", subject: { type: "constructor", id: "a" } } }),
			]),
		],
		[
			"bound selector extra ref field",
			registry([
				grant({
					subjectSelector: { kind: "bound", subject: { type: "user", id: "a", role: "x" } },
				}),
			]),
		],
		[
			"bound selector ref not plain",
			registry([grant({ subjectSelector: { kind: "bound", subject: "user:a" } })]),
		],
	];
	for (const [name, value] of cases)
		test(`rejects: ${name}`, () => {
			expect(() => create(base({ initialRegistry: value }))).toThrow(TypeError);
		});

	test("conflicting duplicate grants never union", () => {
		expect(() =>
			create(
				base({
					initialRegistry: registry([
						grant({ subjectSelector: { kind: "bound", subject: { type: "user", id: "a" } } }),
						grant({ subjectSelector: { kind: "any_in_scope" } }),
					]),
				}),
			),
		).toThrow(/repeats another grant/);
	});

	test("the same credential may hold grants in two scopes, and a provider may be a function object", async () => {
		const loader = Object.assign(() => undefined, { load: provider.load });
		const service = create(
			base({
				initialRegistry: {
					grants: [grant(), grant({ scopeId: "globex" })],
					scopes: [scope(), { ...harness.scope("globex"), provider: loader }],
				},
			}),
		) as { close(): Promise<void> };
		await service.close();
	});

	test("policy bytes and arrays are copied at registration", async () => {
		const local = setup();
		const bytes = Uint8Array.from(POLICY_BYTES);
		const grants = [
			{
				credentialId: "cred-alice",
				actorId: "svc-alice",
				scopeId: "acme",
				operations: ["check" as const],
				subjectSelector: { kind: "any_in_scope" as const },
			},
		];
		const next: Registry = {
			grants,
			scopes: [local.scope("acme", { generation: "copy-gen", policyP1: bytes })],
		};
		local.service.replaceRegistry(next);
		bytes.fill(0x20);
		grants.length = 0;
		const { status } = await send(local, checkPath(), envelope());
		expect(status).toBe(200);
	});
});
