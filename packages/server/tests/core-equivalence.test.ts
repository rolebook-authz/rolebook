/**
 * D1 equivalence oracle for `@rolebook/server/core`, in two layers:
 *
 * 1. `core-equivalence.baseline.json` is a data-only observation of the UNMODIFIED post-C0
 *    `createSharingHandler` at 69e20005665a79ddef51202d4f0bc25e5234c2a3, captured before any source
 *    edit by a one-off harness (its provenance is inside the fixture). Every case is replayed through
 *    `core.run` and compared with that baseline exactly: status, body bytes, the three fixed headers,
 *    header names, reporter calls, and reason reads.
 * 2. The same inputs go through the refactored `createSharingHandler`, compared with the baseline and
 *    with `core.run`.
 *
 * Case inputs are rebuilt from each recorded spec by the interpreter block below, verbatim from the
 * capture harness. Nothing here is an expected-response table: expectations come only from the
 * captured fixture.
 */
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createResponseHeaders, createSharingCore } from "../src/core.js";

// <interpreter> — reused verbatim by core-equivalence.test.ts
import {
	AccessibleListingError,
	AccessListingUnavailableError,
	HierarchyUnavailableError,
	type InspectionAuditEvent,
	type ResourceSharing,
	type SharingResourceConfigurations,
	type TenantContext,
} from "@rolebook/sharing";
import { createFixture, editor, invitee, outsider, owner, viewer } from "./fixture.js";
import { operationUrl } from "./harness.js";

/** An error to inject: its class, constructor input, and how its `reason` reads. */
type ErrorSpec =
	| {
			readonly class: "HierarchyUnavailableError" | "AccessListingUnavailableError";
			readonly reason: string;
			/** plain: an own value. unreadable: the getter throws. flip: first read `reason`, then a sentinel. */
			readonly reasonMode?: "plain" | "unreadable" | "flip";
	  }
	| { readonly class: "AccessibleListingError"; readonly code: string; readonly message: string }
	| { readonly class: "Error"; readonly message: string };

type InjectionSpec =
	| { readonly kind: "none" }
	| { readonly kind: "tenantThrows"; readonly method: string; readonly error: ErrorSpec }
	| { readonly kind: "applyMutationThrows"; readonly error: ErrorSpec }
	| { readonly kind: "applyMutationReturns"; readonly value: unknown }
	| { readonly kind: "runConsistentPageThrows"; readonly error: ErrorSpec }
	/** A structural root with inspection enabled whose tenant `explain` returns `value` (as in explain.test). */
	| { readonly kind: "explainRootReturns"; readonly value: unknown };

interface CaseSpec {
	readonly id: string;
	readonly operation: string;
	readonly actor: "owner" | "editor" | "viewer" | "invitee" | "outsider";
	readonly headers: Readonly<Record<string, string>>;
	readonly bodyBase64: string;
	readonly fixture: {
		readonly inspection?: { readonly limited?: boolean; readonly auditFails?: boolean };
	};
	readonly maxBodyBytes?: number;
	readonly injection: InjectionSpec;
}

const ACTORS = { owner, editor, viewer, invitee, outsider } as const;
const FLIP_SENTINEL = "UNSAFE_REASON_SENTINEL";

function makeError(spec: ErrorSpec, observe: { reasonReads: number }): unknown {
	if (spec.class === "Error") return new Error(spec.message);
	if (spec.class === "AccessibleListingError")
		return new AccessibleListingError(spec.code as never, spec.message);
	const error =
		spec.class === "HierarchyUnavailableError"
			? new HierarchyUnavailableError(spec.reason as never)
			: new AccessListingUnavailableError(spec.reason as never);
	const mode = spec.reasonMode ?? "plain";
	if (mode === "unreadable")
		Object.defineProperty(error, "reason", {
			get() {
				observe.reasonReads += 1;
				throw new Error("reason getter failed");
			},
		});
	else if (mode === "flip")
		Object.defineProperty(error, "reason", {
			get() {
				observe.reasonReads += 1;
				return observe.reasonReads === 1 ? spec.reason : FLIP_SENTINEL;
			},
		});
	return error;
}

function inspectionFor(options: { readonly limited?: boolean; readonly auditFails?: boolean }) {
	return {
		limiter: {
			async acquire() {
				if (options.limited) return { allowed: false as const };
				return { allowed: true as const, release: () => {} };
			},
		},
		audit: {
			async append(_event: InspectionAuditEvent) {
				if (options.auditFails) throw new Error("audit failed");
			},
		},
	};
}

/**
 * Builds one case's inputs from its spec, freshly: the fixture (state is per case), the sharing
 * root (wrapped only for a tenantThrows injection), the context, a new Request with the exact
 * bytes and headers, and the injected error object (for reporter-argument identity).
 */
function buildCase(spec: CaseSpec) {
	const observe = { reasonReads: 0 };
	const fixture = createFixture(
		spec.fixture.inspection === undefined
			? {}
			: { inspection: inspectionFor(spec.fixture.inspection) as never },
	);
	let injected: unknown;
	let sharing: ResourceSharing<SharingResourceConfigurations> = fixture.sharing;
	const injection = spec.injection;
	if (injection.kind === "explainRootReturns") {
		const value = injection.value;
		sharing = {
			get inspectionEnabled() {
				return true;
			},
			forTenant: () => ({ explain: async () => structuredClone(value) }),
		} as unknown as typeof sharing;
	} else if (injection.kind === "tenantThrows") {
		injected = makeError(injection.error, observe);
		const base = fixture.sharing;
		sharing = {
			...base,
			forTenant(context: TenantContext) {
				const tenant = base.forTenant(context);
				return {
					...tenant,
					[injection.method]: async () => {
						throw injected;
					},
				} as typeof tenant;
			},
		} as typeof base;
	} else if (injection.kind === "applyMutationThrows") {
		injected = makeError(injection.error, observe);
		fixture.adapter.applyMutation = (async () => {
			throw injected;
		}) as typeof fixture.adapter.applyMutation;
	} else if (injection.kind === "applyMutationReturns") {
		const value = injection.value;
		fixture.adapter.applyMutation = (async () =>
			structuredClone(value)) as unknown as typeof fixture.adapter.applyMutation;
	} else if (injection.kind === "runConsistentPageThrows") {
		injected = makeError(injection.error, observe);
		fixture.adapter.runConsistentPage = (() => {
			throw injected;
		}) as NonNullable<typeof fixture.adapter.runConsistentPage>;
	}
	const context = fixture.context(ACTORS[spec.actor]);
	const request = () =>
		new Request(operationUrl(spec.operation), {
			method: "POST",
			headers: { ...spec.headers },
			body: Uint8Array.from(Buffer.from(spec.bodyBase64, "base64")),
		});
	return { fixture, sharing, context, request, injected, observe };
}

const FIXED_HEADERS = ["cache-control", "content-type", "x-content-type-options"] as const;

/** A stable, getter-free description of a reporter argument. */
function describeValue(value: unknown, injected: unknown, request: Request): unknown {
	if (value === injected && injected !== undefined) return { ref: "injected" };
	if (value === request) return { ref: "request" };
	if (value instanceof Request)
		return { ref: "other-request", method: value.method, url: value.url };
	if (value instanceof Error) {
		const message = Object.getOwnPropertyDescriptor(value, "message");
		const code = Object.getOwnPropertyDescriptor(value, "code");
		return {
			ref: "other-error",
			name: value.constructor.name,
			message: message && "value" in message ? message.value : null,
			code: code && "value" in code ? code.value : null,
		};
	}
	return { ref: "other", type: typeof value };
}

/** Everything observable about one response and the reporter calls it caused. */
async function observeResponse(
	response: Response,
	calls: readonly (readonly unknown[])[],
	injected: unknown,
	request: Request,
	observe: { reasonReads: number },
) {
	const bytes = new Uint8Array(await response.arrayBuffer());
	return {
		status: response.status,
		bodyBase64: Buffer.from(bytes).toString("base64"),
		fixedHeaders: Object.fromEntries(
			FIXED_HEADERS.map((name) => [name, response.headers.get(name)]),
		),
		headerNames: [...response.headers.keys()].sort(),
		reporter: calls.map((args) => args.map((arg) => describeValue(arg, injected, request))),
		reasonReads: observe.reasonReads,
	};
}
// </interpreter>

import { handlerFor } from "./harness.js";

function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value !== null && typeof value === "object")
		return `{${Object.keys(value)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
			.join(",")}}`;
	return JSON.stringify(value);
}

function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === "object") {
		for (const item of Object.values(value)) deepFreeze(item);
		Object.freeze(value);
	}
	return value;
}

interface BaselineCase {
	readonly input: CaseSpec;
	readonly inputHash: string;
	readonly observed: Awaited<ReturnType<typeof observeResponse>>;
}

/**
 * The approved capture's external identity: any rewrite of the fixture
 * or its provenance fails here. The file SHA-256 is computed from the raw bytes, before parsing.
 */
const APPROVED_CASE_COUNT = 215;
const APPROVED_MATRIX_INPUT_HASH =
	"0426b485fcf9c18090f0ebb95597cfafd50712475628844e9ba87872f47382c1";
const APPROVED_BASELINE_FILE_SHA256 =
	"41c707225430e4ec6bb452945f6dc47135cd961aec5998e21b32af8c475b9159";

const BASELINE_BYTES = new Uint8Array(
	await Bun.file(new URL("./core-equivalence.baseline.json", import.meta.url)).arrayBuffer(),
);
const BASELINE_FILE_SHA256 = createHash("sha256").update(BASELINE_BYTES).digest("hex");

const BASELINE = deepFreeze(
	JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(BASELINE_BYTES)) as {
		readonly format: string;
		readonly provenance: Readonly<Record<string, unknown>> & {
			readonly matrixInputHash: string;
			readonly caseCount: number;
		};
		readonly cases: readonly BaselineCase[];
	},
);

async function throughCore(spec: CaseSpec) {
	const built = buildCase(spec);
	const calls: unknown[][] = [];
	const core = createSharingCore({
		sharing: built.sharing,
		...(spec.maxBodyBytes === undefined ? {} : { maxBodyBytes: spec.maxBodyBytes }),
		onInternalError: (...args: unknown[]) => {
			calls.push(args);
		},
	});
	const request = built.request();
	const headers = createResponseHeaders();
	const response = await core.run({
		operation: spec.operation as never,
		request,
		context: built.context,
		headers,
	});
	return observeResponse(response, calls, built.injected, request, built.observe);
}

async function throughHandler(spec: CaseSpec) {
	const built = buildCase(spec);
	const calls: unknown[][] = [];
	const handler = handlerFor(built.fixture, {
		sharing: built.sharing,
		...(spec.maxBodyBytes === undefined ? {} : { maxBodyBytes: spec.maxBodyBytes }),
		onInternalError: (...args: unknown[]) => {
			calls.push(args);
		},
	});
	const request = built.request();
	const response = await handler(request);
	return observeResponse(response, calls, built.injected, request, built.observe);
}

test("the baseline fixture is the approved capture: raw-byte SHA-256, case count, and matrix hash", () => {
	expect(BASELINE_FILE_SHA256).toBe(APPROVED_BASELINE_FILE_SHA256);
	expect(BASELINE.cases.length).toBe(APPROVED_CASE_COUNT);
	expect(BASELINE.provenance.caseCount).toBe(APPROVED_CASE_COUNT);
	expect(BASELINE.provenance.matrixInputHash).toBe(APPROVED_MATRIX_INPUT_HASH);
	expect(
		createHash("sha256")
			.update(canonical(BASELINE.cases.map((c) => c.input)))
			.digest("hex"),
	).toBe(APPROVED_MATRIX_INPUT_HASH);
});

test("the baseline fixture is the recorded post-C0 capture and its inputs are intact", () => {
	expect(BASELINE.format).toBe("rolebook/d1-core-equivalence-baseline/v1");
	expect(BASELINE.provenance.baseCommit).toBe("69e20005665a79ddef51202d4f0bc25e5234c2a3");
	expect(BASELINE.cases.length).toBe(BASELINE.provenance.caseCount);
	expect(
		createHash("sha256")
			.update(canonical(BASELINE.cases.map((c) => c.input)))
			.digest("hex"),
	).toBe(BASELINE.provenance.matrixInputHash);
	for (const entry of BASELINE.cases)
		expect({
			id: entry.input.id,
			hash: createHash("sha256").update(canonical(entry.input)).digest("hex"),
		}).toEqual({
			id: entry.input.id,
			hash: entry.inputHash,
		});
});

for (const entry of BASELINE.cases) {
	test(`core.run and the refactored handler equal the post-C0 baseline: ${entry.input.id}`, async () => {
		const before = canonical(entry.input);
		const core = await throughCore(entry.input);
		expect(core).toEqual(entry.observed);
		const handler = await throughHandler(entry.input);
		expect(handler).toEqual(entry.observed);
		expect(handler).toEqual(core);
		// The frozen spec is unchanged by either run.
		expect(canonical(entry.input)).toBe(before);
	});
}

test("core.run writes only its own fresh header object and leaves another untouched", async () => {
	const entry = BASELINE.cases.find((c) => c.input.id === "success.authorize");
	if (!entry) throw new Error("missing success.authorize");
	const built = buildCase(entry.input);
	const core = createSharingCore({ sharing: built.sharing });
	const untouched = createResponseHeaders();
	const own = createResponseHeaders();
	await core.run({
		operation: "sharing.authorize",
		request: built.request(),
		context: built.context,
		headers: own,
	});
	expect([...untouched.entries()]).toEqual([...createResponseHeaders().entries()]);
	expect(own.get("content-type")).toBe("application/json; charset=utf-8");
});

test("core.run keeps the caller's own admission headers on the same Headers object and adds only JSON content-type", async () => {
	for (const id of [
		"success.authorize",
		"hierarchy.quarantined.authorize",
		"body.invalidJson.authorize",
	]) {
		const entry = BASELINE.cases.find((c) => c.input.id === id);
		if (!entry) throw new Error(`missing ${id}`);
		const built = buildCase(entry.input);
		const core = createSharingCore({ sharing: built.sharing });
		// One caller-owned object: the fixed non-CORS headers plus a host's admission (CORS) headers.
		const headers = createResponseHeaders();
		headers.set("access-control-allow-origin", "https://app.example.test");
		headers.set("vary", "Origin");
		headers.set("access-control-allow-credentials", "true");
		const response = await core.run({
			operation: entry.input.operation as never,
			request: built.request(),
			context: built.context,
			headers,
		});
		// The normal answer for this case: the captured status and body bytes.
		expect({ id, status: response.status }).toEqual({ id, status: entry.observed.status });
		expect(Buffer.from(new Uint8Array(await response.arrayBuffer())).toString("base64")).toBe(
			entry.observed.bodyBase64,
		);
		const expected: [string, string][] = [
			["access-control-allow-credentials", "true"],
			["access-control-allow-origin", "https://app.example.test"],
			["cache-control", "no-store"],
			["content-type", "application/json; charset=utf-8"],
			["vary", "Origin"],
			["x-content-type-options", "nosniff"],
		];
		// The passed object itself, and the response built on it.
		expect({ id, headers: [...headers.entries()] }).toEqual({ id, headers: expected });
		expect({ id, headers: [...response.headers.entries()] }).toEqual({ id, headers: expected });
	}
});

test("createSharingCore validates exactly the handler's three option checks and messages", () => {
	const sharing = createFixture().sharing;
	expect(() => createSharingCore({ sharing: {} as never })).toThrow(
		"sharing must be a ResourceSharing",
	);
	for (const maxBodyBytes of [0, 1_048_577, 1.5, Number.NaN])
		expect(() => createSharingCore({ sharing, maxBodyBytes })).toThrow(
			"maxBodyBytes must be an integer from 1 to 1048576",
		);
	expect(() => createSharingCore({ sharing, onInternalError: 1 as never })).toThrow(
		"onInternalError must be a function",
	);
	const core = createSharingCore({ sharing, maxBodyBytes: 1_048_576 });
	expect(core.maxBodyBytes).toBe(1_048_576);
	expect(createSharingCore({ sharing }).maxBodyBytes).toBe(65_536);
});

test("inspectionEnabled is captured once: only a literal true enables it, a throwing getter disables it", () => {
	const base = createFixture().sharing;
	let reads = 0;
	const flipping = {
		...base,
		get inspectionEnabled() {
			reads += 1;
			return reads === 1;
		},
	} as unknown as typeof base;
	const core = createSharingCore({ sharing: flipping });
	expect(core.inspectionEnabled).toBe(true);
	expect(core.inspectionEnabled).toBe(true);
	expect(reads).toBe(1);
	for (const value of [1, "true", {}, false, undefined])
		expect(
			createSharingCore({
				sharing: { ...base, inspectionEnabled: value } as unknown as typeof base,
			}).inspectionEnabled,
		).toBe(false);
	const throwing = {
		...base,
		get inspectionEnabled(): boolean {
			throw new Error("getter");
		},
	} as unknown as typeof base;
	expect(createSharingCore({ sharing: throwing }).inspectionEnabled).toBe(false);
});

test("a reporter that throws or rejects is ignored: run still answers the reported 500 and never rejects", async () => {
	const entry = BASELINE.cases.find((c) => c.input.id === "generic.authorize");
	if (!entry) throw new Error("missing generic.authorize");
	for (const reporter of [
		() => {
			throw new Error("reporter threw");
		},
		() => Promise.reject(new Error("reporter rejected")),
	]) {
		const built = buildCase(entry.input);
		let called = 0;
		const core = createSharingCore({
			sharing: built.sharing,
			onInternalError: (() => {
				called += 1;
				return reporter();
			}) as (error: unknown, request: Request) => void,
		});
		const response = await core.run({
			operation: "sharing.authorize",
			request: built.request(),
			context: built.context,
			headers: createResponseHeaders(),
		});
		expect(called).toBe(1);
		expect(response.status).toBe(entry.observed.status);
		expect(Buffer.from(new Uint8Array(await response.arrayBuffer())).toString("base64")).toBe(
			entry.observed.bodyBase64,
		);
	}
});
