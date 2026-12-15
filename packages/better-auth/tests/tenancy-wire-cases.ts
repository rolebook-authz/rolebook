/**
 * Frozen wire vectors of the tenancy work (architecture §5, "Wire"), shared by the server bridge
 * (2A) and the client and React bindings (2B), which consume them without editing them.
 * `tests/tenancy-kit.test.ts` checks every vector against `src/tenancy-wire.ts`.
 *
 * Each body vector has a `make()` returning a fresh value (exotic shapes such as accessors and
 * symbol keys cannot be shared safely) and, where the body is JSON, its exact `json` text. The
 * expected outcome is `decoded`: the exact decoded value, or `undefined` for a refusal.
 *
 * Every export is deeply frozen (`deepFreeze`): no consumer can change a vector another reads.
 * `make()` still returns a fresh, mutable value each time.
 */

/** Freeze `value` and everything reachable through its own data properties. */
function deepFreeze<T>(value: T): T {
	const seen = new Set<object>();
	const visit = (current: unknown) => {
		if ((typeof current !== "object" && typeof current !== "function") || current === null) return;
		if (seen.has(current)) return;
		seen.add(current);
		for (const key of Reflect.ownKeys(current)) {
			const descriptor = Object.getOwnPropertyDescriptor(current, key);
			if (descriptor !== undefined && "value" in descriptor) visit(descriptor.value);
		}
		Object.freeze(current);
	};
	visit(value);
	return value;
}

/** A valid server scope. */
export const READY_SCOPE = deepFreeze({
	actor: "user_01",
	tenant: "org_01",
	policy: "static:policy-label",
});

/** A valid scope at every upper bound: 128, 128 and 512 code units. */
export const MAX_SCOPE = deepFreeze({
	actor: "a".repeat(128),
	tenant: "t".repeat(128),
	policy: "p".repeat(512),
});

type Decoded =
	| { readonly kind: "ready"; readonly scope: typeof READY_SCOPE | typeof MAX_SCOPE }
	| { readonly kind: "no_active_organization" }
	| undefined;

export interface ScopeBodyCase {
	readonly name: string;
	readonly make: () => unknown;
	/** The exact JSON text of the body, when it is JSON. */
	readonly json?: string;
	readonly decoded: Decoded;
}

const scopeBody = (name: string, value: unknown, decoded: Decoded): ScopeBodyCase =>
	deepFreeze({
		name,
		make: () => JSON.parse(JSON.stringify(value)) as unknown,
		json: JSON.stringify(value),
		decoded,
	});

const exotic = (name: string, make: () => unknown): ScopeBodyCase =>
	deepFreeze({ name, make, decoded: undefined });

const ready = (scope: object) => ({ status: "ready", scope });

/** Discovery bodies: the two accepted shapes and the refused ones. */
export const SCOPE_BODY_CASES: readonly ScopeBodyCase[] = deepFreeze([
	scopeBody("ready", ready(READY_SCOPE), { kind: "ready", scope: READY_SCOPE }),
	scopeBody("ready at every bound", ready(MAX_SCOPE), { kind: "ready", scope: MAX_SCOPE }),
	scopeBody(
		"ready, keys in another order",
		{
			scope: { policy: READY_SCOPE.policy, tenant: READY_SCOPE.tenant, actor: READY_SCOPE.actor },
			status: "ready",
		},
		{ kind: "ready", scope: READY_SCOPE },
	),
	scopeBody(
		"no_active_organization",
		{ status: "no_active_organization" },
		{ kind: "no_active_organization" },
	),
	deepFreeze<ScopeBodyCase>({
		name: "ready, null prototypes",
		make: () =>
			Object.assign(Object.create(null), {
				status: "ready",
				scope: Object.assign(Object.create(null), READY_SCOPE),
			}) as unknown,
		decoded: { kind: "ready", scope: READY_SCOPE },
	}),
	deepFreeze<ScopeBodyCase>({
		name: "no_active_organization, null prototype",
		make: () => Object.assign(Object.create(null), { status: "no_active_organization" }) as unknown,
		decoded: { kind: "no_active_organization" },
	}),
	scopeBody("null", null, undefined),
	scopeBody("array", [ready(READY_SCOPE)], undefined),
	scopeBody("string", "ready", undefined),
	scopeBody("number", 200, undefined),
	scopeBody("empty object", {}, undefined),
	scopeBody("ready without scope", { status: "ready" }, undefined),
	scopeBody("ready with null scope", { status: "ready", scope: null }, undefined),
	scopeBody("ready with array scope", { status: "ready", scope: [READY_SCOPE] }, undefined),
	scopeBody("unknown status", { status: "signed_out" }, undefined),
	scopeBody("status in another case", { status: "Ready", scope: READY_SCOPE }, undefined),
	scopeBody(
		"no_active_organization with a scope",
		{ status: "no_active_organization", scope: READY_SCOPE },
		undefined,
	),
	scopeBody("ready with mode", { ...ready(READY_SCOPE), mode: "single" }, undefined),
	scopeBody(
		"no_active_organization with mode",
		{ status: "no_active_organization", mode: "membership-table" },
		undefined,
	),
	scopeBody("scope with generation", ready({ ...READY_SCOPE, generation: "1" }), undefined),
	scopeBody("scope with role", ready({ ...READY_SCOPE, role: "owner" }), undefined),
	scopeBody("scope with binding", ready({ ...READY_SCOPE, binding: "active" }), undefined),
	scopeBody("scope without policy", ready({ actor: "user_01", tenant: "org_01" }), undefined),
	scopeBody("scope without tenant", ready({ actor: "user_01", policy: "p" }), undefined),
	scopeBody("empty actor", ready({ ...READY_SCOPE, actor: "" }), undefined),
	scopeBody("empty tenant", ready({ ...READY_SCOPE, tenant: "" }), undefined),
	scopeBody("empty policy", ready({ ...READY_SCOPE, policy: "" }), undefined),
	scopeBody("actor of 129", ready({ ...READY_SCOPE, actor: "a".repeat(129) }), undefined),
	scopeBody("tenant of 129", ready({ ...READY_SCOPE, tenant: "t".repeat(129) }), undefined),
	scopeBody("policy of 513", ready({ ...READY_SCOPE, policy: "p".repeat(513) }), undefined),
	scopeBody("numeric actor", ready({ ...READY_SCOPE, actor: 1 }), undefined),
	scopeBody("null tenant", ready({ ...READY_SCOPE, tenant: null }), undefined),
	exotic("class instance body", () => {
		class Body {
			readonly status = "no_active_organization";
		}
		return new Body();
	}),
	exotic("inherited status", () => Object.create({ status: "no_active_organization" }) as unknown),
	exotic("custom prototype scope", () => ({
		status: "ready",
		scope: Object.assign(Object.create({ extra: 1 }), READY_SCOPE),
	})),
	exotic("accessor status", () =>
		Object.defineProperty({}, "status", { enumerable: true, get: () => "no_active_organization" }),
	),
	exotic("accessor actor", () => ({
		status: "ready",
		scope: Object.defineProperty(
			{ tenant: READY_SCOPE.tenant, policy: READY_SCOPE.policy },
			"actor",
			{ enumerable: true, get: () => READY_SCOPE.actor },
		),
	})),
	exotic("non-enumerable status", () =>
		Object.defineProperty({}, "status", { enumerable: false, value: "no_active_organization" }),
	),
	exotic("non-enumerable policy", () => ({
		status: "ready",
		scope: Object.defineProperty({ actor: "user_01", tenant: "org_01" }, "policy", {
			enumerable: false,
			value: "p",
		}),
	})),
	exotic("enumerable symbol key on the body", () => ({
		status: "no_active_organization",
		[Symbol("extra")]: true,
	})),
	exotic("enumerable symbol key on the scope", () => ({
		status: "ready",
		scope: { ...READY_SCOPE, [Symbol.for("generation")]: 1 },
	})),
]);

export interface HeaderUnsafeScopeCase {
	readonly name: string;
	/** The exact JSON text of a discovery body the wire refuses. */
	readonly json: string;
}

const unsafe = (name: string, scope: object): HeaderUnsafeScopeCase =>
	deepFreeze({ name, json: JSON.stringify(ready({ ...READY_SCOPE, ...scope })) });

/**
 * The client transport accepts these labels by length. The server requires header-safe ASCII
 * even for Latin-1 obs-text permitted by Fetch but inconsistently preserved across runtimes.
 */
export const HEADER_UNSAFE_SCOPE_CASES: readonly HeaderUnsafeScopeCase[] = deepFreeze([
	unsafe("non-Latin-1 actor", { actor: "\u96ea" }),
	unsafe("supplementary-plane tenant", { tenant: "\u{1F600}" }),
	unsafe("Latin-1 (obs-text) actor", { actor: "caf\u00e9" }),
	unsafe("actor with a leading space", { actor: " user_01" }),
	unsafe("tenant with a trailing space", { tenant: "org_01 " }),
	unsafe("actor with an interior tab", { actor: "user\t01" }),
	unsafe("actor with a line feed", { actor: "user\n01" }),
	unsafe("tenant with NUL", { tenant: "org\u000001" }),
	unsafe("actor with DEL", { actor: "user\u007f" }),
]);

/** The two refusal headers. Never a header named after the expected scope itself. */
export const EXPECTED_HEADERS = deepFreeze({
	actor: "x-rolebook-actor",
	tenant: "x-rolebook-tenant",
});

export interface ExpectedScopeCase {
	readonly name: string;
	readonly expected: { readonly actor: string | null; readonly tenant: string | null };
	readonly current: { readonly actor: string; readonly tenant: string };
	/** `false` is `401 UNAUTHENTICATED` ("Session scope changed") before dispatch. */
	readonly admits: boolean;
}

const current = deepFreeze({ actor: READY_SCOPE.actor, tenant: READY_SCOPE.tenant });
const headerCase = (
	name: string,
	actor: string | null,
	tenant: string | null,
	admits: boolean,
): ExpectedScopeCase => deepFreeze({ name, expected: { actor, tenant }, current, admits });

/**
 * Operation refusal-header checks. Discovery ignores both headers. Every value survives a WHATWG
 * Fetch `Headers` round trip unchanged (no leading or trailing whitespace, no code unit above
 * 0xFF), so 2A can replay each vector directly over `Request` and `Headers`.
 */
export const EXPECTED_SCOPE_CASES: readonly ExpectedScopeCase[] = deepFreeze([
	headerCase("both absent", null, null, true),
	headerCase("both match", current.actor, current.tenant, true),
	headerCase("actor only, matching", current.actor, null, true),
	headerCase("tenant only, matching", null, current.tenant, true),
	headerCase("actor mismatch", "user_02", current.tenant, false),
	headerCase("tenant mismatch", current.actor, "org_02", false),
	headerCase("empty actor", "", current.tenant, false),
	headerCase("empty tenant", current.actor, "", false),
	headerCase("actor in another case", current.actor.toUpperCase(), null, false),
	headerCase("actor with interior whitespace", "user 01", null, false),
	headerCase("tenant with interior whitespace", null, "org 01", false),
	headerCase("repeated actor header combined", `${current.actor}, ${current.actor}`, null, false),
	headerCase("tenant prefix", null, current.tenant.slice(0, -1), false),
]);

/**
 * Function-level comparisons only (`expectedScopeAdmits`), never replayable over HTTP: Fetch
 * `Headers` strips leading and trailing spaces and tabs, so these values cannot arrive as sent.
 */
export const RAW_HEADER_COMPARISON_CASES: readonly ExpectedScopeCase[] = deepFreeze([
	headerCase("actor with a leading space", ` ${current.actor}`, null, false),
	headerCase("tenant with a trailing space", null, `${current.tenant} `, false),
	headerCase("actor with a leading tab", `\t${current.actor}`, null, false),
	headerCase("tenant with a trailing tab", null, `${current.tenant}\t`, false),
]);

export interface ErrorEnvelopeCase {
	readonly name: string;
	readonly status: number;
	readonly json: string;
}

const envelope = (name: string, status: number, code: string, message: string) =>
	deepFreeze({ name, status, json: JSON.stringify({ error: { code, message } }) });

/** The exact refusal envelopes the plugin answers, by `WIRE_REFUSALS` name. */
export const ERROR_ENVELOPE_CASES: readonly ErrorEnvelopeCase[] = deepFreeze([
	envelope("invalidRequest", 400, "INVALID_REQUEST", "An HTTP request is required"),
	envelope("noSession", 401, "UNAUTHENTICATED", "No authenticated session"),
	envelope("noTenantContext", 401, "UNAUTHENTICATED", "No authenticated tenant context"),
	envelope("scopeChanged", 401, "UNAUTHENTICATED", "Session scope changed"),
	envelope("csrf", 403, "CSRF", "Cross-site request refused"),
	envelope(
		"unsupportedMediaType",
		415,
		"UNSUPPORTED_MEDIA_TYPE",
		"Content-Type must be application/json",
	),
	envelope("internal", 500, "INTERNAL", "Internal error"),
	envelope("schemaUnavailable", 503, "SHARING_SCHEMA_UNAVAILABLE", "Sharing schema unavailable"),
]);

/** Error bodies a client must refuse to classify by code. */
export const MALFORMED_ERROR_BODIES: readonly {
	readonly name: string;
	readonly make: () => unknown;
}[] = deepFreeze([
	{ name: "null", make: () => null },
	{ name: "no error", make: () => ({}) },
	{
		name: "extra top-level key",
		make: () => ({ error: { code: "INTERNAL", message: "x" }, status: 500 }),
	},
	{ name: "lowercase code", make: () => ({ error: { code: "internal", message: "x" } }) },
	{ name: "code of 65", make: () => ({ error: { code: `A${"B".repeat(64)}`, message: "x" } }) },
	{ name: "missing message", make: () => ({ error: { code: "INTERNAL" } }) },
	{
		name: "extra error key",
		make: () => ({ error: { code: "INTERNAL", message: "x", tenant: "t" } }),
	},
	{
		name: "issues not an array",
		make: () => ({ error: { code: "INVALID_REQUEST", message: "x", issues: {} } }),
	},
	{
		name: "issue without message",
		make: () => ({ error: { code: "INVALID_REQUEST", message: "x", issues: [{ path: "a" }] } }),
	},
	{
		name: "issue without path",
		make: () => ({ error: { code: "INVALID_REQUEST", message: "x", issues: [{ message: "m" }] } }),
	},
	{
		name: "issue with an extra key",
		make: () => ({
			error: {
				code: "INVALID_REQUEST",
				message: "x",
				issues: [{ path: "a", message: "m", code: "c" }],
			},
		}),
	},
	{
		name: "issue with a numeric path",
		make: () => ({
			error: { code: "INVALID_REQUEST", message: "x", issues: [{ path: 1, message: "m" }] },
		}),
	},
	{
		name: "issue that is a string",
		make: () => ({ error: { code: "INVALID_REQUEST", message: "x", issues: ["a"] } }),
	},
	{
		name: "sparse issues",
		make: () => ({ error: { code: "INVALID_REQUEST", message: "x", issues: new Array(1) } }),
	},
	{
		name: "ordinary code with a reason",
		make: () => ({ error: { code: "INTERNAL", message: "x", reason: "changed" } }),
	},
	{
		name: "hierarchy unavailable without a reason",
		make: () => ({ error: { code: "HIERARCHY_UNAVAILABLE", message: "x" } }),
	},
	{
		name: "hierarchy unavailable with an invented reason",
		make: () => ({ error: { code: "HIERARCHY_UNAVAILABLE", message: "x", reason: "stale" } }),
	},
	{
		name: "hierarchy unavailable with a numeric reason",
		make: () => ({ error: { code: "HIERARCHY_UNAVAILABLE", message: "x", reason: 1 } }),
	},
	{
		name: "hierarchy unavailable with issues",
		make: () => ({
			error: { code: "HIERARCHY_UNAVAILABLE", message: "x", reason: "corrupt", issues: [] },
		}),
	},
	{
		name: "listing unavailable with a hierarchy reason",
		make: () => ({
			error: { code: "ACCESS_LISTING_UNAVAILABLE", message: "x", reason: "not_enrolled" },
		}),
	},
	{
		name: "listing unavailable without a reason",
		make: () => ({ error: { code: "ACCESS_LISTING_UNAVAILABLE", message: "x" } }),
	},
	{
		name: "accessor code",
		make: () => ({
			error: Object.defineProperty({ message: "x" }, "code", {
				enumerable: true,
				get: () => "INTERNAL",
			}),
		}),
	},
	{
		name: "symbol key",
		make: () => ({ error: { code: "INTERNAL", message: "x", [Symbol("s")]: 1 } }),
	},
	{
		name: "message with a lone high surrogate",
		make: () => ({ error: { code: "INTERNAL", message: "\ud800" } }),
	},
	{
		name: "message with a lone low surrogate",
		make: () => ({ error: { code: "INTERNAL", message: "a\udc00" } }),
	},
	{
		name: "issue path with a lone surrogate",
		make: () => ({
			error: { code: "INVALID_REQUEST", message: "x", issues: [{ path: "\udc00", message: "m" }] },
		}),
	},
	{
		name: "issue message with a lone surrogate",
		make: () => ({
			error: { code: "INVALID_REQUEST", message: "x", issues: [{ path: "a", message: "\ud800" }] },
		}),
	},
	{
		name: "hierarchy unavailable whose message has a lone surrogate",
		make: () => ({
			error: { code: "HIERARCHY_UNAVAILABLE", message: "\ud800", reason: "corrupt" },
		}),
	},
	{
		name: "listing unavailable whose message has a lone surrogate",
		make: () => ({
			error: { code: "ACCESS_LISTING_UNAVAILABLE", message: "\udfff", reason: "changed" },
		}),
	},
]);

/** Error bodies with the optional fields, accepted. */
export const OPTIONAL_ERROR_BODIES: readonly { readonly name: string; readonly json: string }[] =
	deepFreeze([
		{
			name: "issues",
			json: JSON.stringify({
				error: { code: "INVALID_REQUEST", message: "bad", issues: [{ path: "a", message: "m" }] },
			}),
		},
		{
			name: "empty issues",
			json: JSON.stringify({ error: { code: "INVALID_REQUEST", message: "bad", issues: [] } }),
		},
		{
			name: "surrogate pairs and an empty message",
			json: JSON.stringify({
				error: {
					code: "INVALID_REQUEST",
					message: "",
					issues: [{ path: "\u{1F600}", message: "\ud83d\ude00" }],
				},
			}),
		},
		{
			name: "hierarchy unavailable reason",
			json: JSON.stringify({
				error: { code: "HIERARCHY_UNAVAILABLE", message: "h", reason: "not_enrolled" },
			}),
		},
		{
			name: "listing unavailable reason",
			json: JSON.stringify({
				error: { code: "ACCESS_LISTING_UNAVAILABLE", message: "l", reason: "changed" },
			}),
		},
	]);

export interface BoundLabelCase {
	readonly parts: {
		readonly policy: string;
		readonly deploymentId: string;
		readonly generation: string;
	};
	/** The exact framed input, hex. */
	readonly inputHex: string;
	/** `formatBoundPolicyLabel(sha256(input))`. */
	readonly label: string;
}

/** Bound policy labels over SHA-256, computed independently with Bun's hasher. */
export const BOUND_LABEL_CASES: readonly BoundLabelCase[] = deepFreeze([
	{
		parts: { policy: "static:abc", deploymentId: "dep-1", generation: "1" },
		inputHex:
			"00000026726f6c65626f6f6b2f74656e616e63792f626f756e642d73636f70652d706f6c6963792f76310000000a7374617469633a616263000000056465702d310000000131",
		label: "rb-bound-scope.v1.ZrWeKicqD585G4vzx9We4uAJim4Gm80QPhGr4twSuag",
	},
	{
		parts: { policy: "static:abc", deploymentId: "dep-1", generation: "2" },
		inputHex:
			"00000026726f6c65626f6f6b2f74656e616e63792f626f756e642d73636f70652d706f6c6963792f76310000000a7374617469633a616263000000056465702d310000000132",
		label: "rb-bound-scope.v1.kxTgb7qP7AS4LzJuQwS0NiTZaPOJpYOz-Ikun5nAbR4",
	},
	{
		parts: { policy: "static:abc", deploymentId: "dep-1", generation: "9223372036854775807" },
		inputHex:
			"00000026726f6c65626f6f6b2f74656e616e63792f626f756e642d73636f70652d706f6c6963792f76310000000a7374617469633a616263000000056465702d310000001339323233333732303336383534373735383037",
		label: "rb-bound-scope.v1.OuDxcCuqa-TfnmHw0LM03o0ieVz94z2W7QCdO8Bq5z8",
	},
]);

/** Fixed digests and their labels. */
export const BOUND_LABEL_DIGESTS = deepFreeze([
	{ byte: 0x00, label: `rb-bound-scope.v1.${"A".repeat(43)}` },
	{ byte: 0xff, label: `rb-bound-scope.v1.${"_".repeat(42)}8` },
]);

/** Strings that are not bound labels of this version. */
export const INVALID_BOUND_LABELS: readonly string[] = deepFreeze([
	"",
	"rb-bound-scope.v1.",
	`rb-bound-scope.v1.${"A".repeat(42)}`,
	`rb-bound-scope.v1.${"A".repeat(44)}`,
	`rb-bound-scope.v1.${"A".repeat(42)}B`,
	`rb-bound-scope.v1.${"A".repeat(42)}=`,
	`rb-bound-scope.v1.${"A".repeat(41)}+A`,
	`rb-bound-scope.v2.${"A".repeat(43)}`,
	`RB-BOUND-SCOPE.V1.${"A".repeat(43)}`,
	`rb-bound-scope.v1.${"A".repeat(43)}\n`,
	"static:policy-label",
]);

/** Label parts the input encoder refuses. */
export const INVALID_LABEL_PARTS: readonly {
	readonly name: string;
	readonly parts: Record<string, unknown>;
}[] = deepFreeze([
	{ name: "empty policy", parts: { policy: "", deploymentId: "d", generation: "1" } },
	{ name: "policy of 513", parts: { policy: "p".repeat(513), deploymentId: "d", generation: "1" } },
	{
		name: "lone surrogate policy",
		parts: { policy: "\uD800", deploymentId: "d", generation: "1" },
	},
	{ name: "empty deployment", parts: { policy: "p", deploymentId: "", generation: "1" } },
	{
		name: "deployment of 129",
		parts: { policy: "p", deploymentId: "d".repeat(129), generation: "1" },
	},
	{
		name: "lone surrogate deployment",
		parts: { policy: "p", deploymentId: "\uDC00", generation: "1" },
	},
	{ name: "zero generation", parts: { policy: "p", deploymentId: "d", generation: "0" } },
	{ name: "leading zero", parts: { policy: "p", deploymentId: "d", generation: "01" } },
	{ name: "negative generation", parts: { policy: "p", deploymentId: "d", generation: "-1" } },
	{
		name: "int8 overflow",
		parts: { policy: "p", deploymentId: "d", generation: "9223372036854775808" },
	},
	{ name: "numeric generation", parts: { policy: "p", deploymentId: "d", generation: 1 } },
	{
		name: "twenty digits",
		parts: { policy: "p", deploymentId: "d", generation: "10000000000000000000" },
	},
]);
