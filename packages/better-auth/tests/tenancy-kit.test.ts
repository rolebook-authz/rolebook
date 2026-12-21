import { describe, expect, mock, test } from "bun:test";
/**
 * The Phase 1C pure leaves: the browser-safe wire contract (`src/tenancy-wire.ts`), its frozen
 * fixtures (`tests/tenancy-wire-cases.ts`) and the private tenancy input capture
 * (`src/tenancy-options.ts`). No database is opened: driver objects are opaque stand-ins kept by
 * identity, and the derived verifier input is planned here by the real `captureBinding`, exactly as
 * the kit builder will call it.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { definePolicy } from "@rolebook/core";
import {
	matchesSchema,
	SHARING_OPERATIONS,
	WIRE_ACCESS_LISTING_UNAVAILABLE_REASONS,
	WIRE_ERROR_CODES,
	WIRE_HIERARCHY_UNAVAILABLE_REASONS,
} from "@rolebook/http";
import { generateListingCursorKey, type InvitationTokenProtector } from "@rolebook/sharing";
import { captureInspectionOptions } from "../../sharing/dist/inspection.js";
import type { ScopeState } from "../src/client/controller.js";
import * as transport from "../src/client/transport.js";
import { RolebookConfigurationError } from "../src/errors.js";
import { captureBinding } from "../src/membership-binding-config.js";
import type { BindingVerifierOptions } from "../src/membership-binding.js";
import { EXPECTED_ACTOR_HEADER, EXPECTED_TENANT_HEADER } from "../src/plugin.js";
import { resolveTables } from "../src/tables.js";
import {
	assertOrganizationOnlyOptions,
	assertOrganizationOnlySnapshot,
	type CapturedBoundTenancy,
	captureTenancyOptions,
	MAX_BOUND_FAMILIES,
	MAX_LISTING_CURSOR_KEYS,
	type PostgresBoundOptions,
	type Single,
	type SqliteBoundOptions,
	type Table,
	type TenancyOptions,
} from "../src/tenancy-options.js";
import * as wire from "../src/tenancy-wire.js";
import {
	BOUND_LABEL_CASES,
	BOUND_LABEL_DIGESTS,
	ERROR_ENVELOPE_CASES,
	EXPECTED_HEADERS,
	EXPECTED_SCOPE_CASES,
	HEADER_UNSAFE_SCOPE_CASES,
	INVALID_BOUND_LABELS,
	INVALID_LABEL_PARTS,
	MALFORMED_ERROR_BODIES,
	MAX_SCOPE,
	OPTIONAL_ERROR_BODIES,
	RAW_HEADER_COMPARISON_CASES,
	READY_SCOPE,
	SCOPE_BODY_CASES,
} from "./tenancy-wire-cases.js";
import * as wireCases from "./tenancy-wire-cases.js";

const SRC = resolve(import.meta.dir, "../src");
const WIRE = join(SRC, "tenancy-wire.ts");
const OPTIONS = join(SRC, "tenancy-options.ts");

type Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const sameServerScope: Equal<wire.ServerScope, transport.ServerScope> = true;
const sameScopeRead: Equal<wire.ScopeRead, transport.ScopeRead> = true;
const sameStatuses: Equal<wire.ScopeStateStatus, ScopeState["status"]> = true;
const sameKinds: Equal<wire.ScopeReadKind, transport.ScopeRead["kind"]> = true;

/** Every import specifier a module names (static, dynamic, re-export, side effect, require). */
function specifiers(source: string): string[] {
	const found = new Set<string>();
	for (const pattern of [
		/\bfrom\s*["']([^"']+)["']/g,
		/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
		/\bimport\s*["']([^"']+)["']/g,
		/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
	])
		for (const match of source.matchAll(pattern)) if (match[1]) found.add(match[1]);
	return [...found];
}

/** `source` without its type-only import and export statements, which the build erases. */
function withoutTypeImports(source: string): string {
	return source.replace(/^(import|export) type\b[\s\S]*?;$/gm, "");
}

/**
 * The transitive relative import closure of `entry`, and every bare specifier it reaches; with
 * `runtime`, only edges that survive the build.
 */
function closure(entry: string, runtime = false): { files: Set<string>; bare: Set<string> } {
	const files = new Set<string>();
	const bare = new Set<string>();
	const visit = (file: string) => {
		if (files.has(file)) return;
		files.add(file);
		const source = readFileSync(file, "utf8");
		for (const specifier of specifiers(runtime ? withoutTypeImports(source) : source)) {
			if (!specifier.startsWith(".")) {
				bare.add(specifier);
				continue;
			}
			visit(resolve(dirname(file), specifier.replace(/\.js$/, ".ts")));
		}
	};
	visit(entry);
	return { files, bare };
}

const SERVER_IMPORT =
	/^(node:|bun:|pg$|pg\/|kysely|drizzle|@prisma|prisma|better-auth|@rolebook\/(server|sharing|sharing-postgres|sharing-sqlite|sharing-better-auth|teams|http)(\/|$)|fs$|path$|crypto$|util$)/;

describe("tenancy-wire: browser-safe leaf", () => {
	test("type-level agreement with the client transport and controller", () => {
		expect([sameServerScope, sameScopeRead, sameStatuses, sameKinds]).toEqual([
			true,
			true,
			true,
			true,
		]);
	});

	test("the source imports nothing at all, statically or transitively", () => {
		const source = readFileSync(WIRE, "utf8");
		expect(specifiers(source)).toEqual([]);
		expect(source).not.toMatch(/\bimport\b[^.(]/);
		expect(source).not.toMatch(/\brequire\s*\(/);
		const { files, bare } = closure(WIRE);
		expect([...files]).toEqual([WIRE]);
		expect([...bare]).toEqual([]);
	});

	test("the forbidden-import rule catches server, SQL and ORM modules (negative control)", () => {
		for (const specifier of [
			"node:util/types",
			"bun:sqlite",
			"pg",
			"kysely",
			"drizzle-orm",
			"@prisma/client",
			"better-auth/api",
			"@rolebook/server/core",
			"@rolebook/sharing",
			"@rolebook/http",
		])
			expect(SERVER_IMPORT.test(specifier)).toBe(true);
		// The options module is a server module: its runtime closure reaches a node: built-in.
		const { bare } = closure(OPTIONS, true);
		expect([...bare].some((specifier) => SERVER_IMPORT.test(specifier))).toBe(true);
	});

	test("a browser bundle of the leaf has one input, no import and runs standalone", async () => {
		const built = await Bun.build({ entrypoints: [WIRE], target: "browser", metafile: true });
		expect(built.success).toBe(true);
		expect(built.outputs.length).toBe(1);
		const inputs = (built.metafile as { inputs: Record<string, { imports: unknown[] }> }).inputs;
		expect(Object.keys(inputs).length).toBe(1);
		for (const input of Object.values(inputs)) expect(input.imports).toEqual([]);
		const [output] = built.outputs;
		if (output === undefined) throw new Error("no output");
		const code = await output.text();
		expect(specifiers(code)).toEqual([]);
		expect(code).not.toMatch(/\bimport\b/);
		expect(code).not.toMatch(/\b(process|Buffer|Bun|require)\b/);
		// The bundle runs in its own process, never imported here: a module this test process loads
		// would be measured by the coverage run (and held to its per-file thresholds).
		const directory = mkdtempSync(join(tmpdir(), "rolebook-wire-"));
		try {
			writeFileSync(join(directory, "wire.mjs"), code);
			const runner = join(directory, "run.mjs");
			writeFileSync(
				runner,
				[
					'const wire = await import("./wire.mjs");',
					"console.log(JSON.stringify({",
					"\tscopePath: wire.SCOPE_PATH,",
					'\tnone: wire.decodeServerScopeBody({ status: "no_active_organization" }),',
					"\tlabel: wire.formatBoundPolicyLabel(new Uint8Array(32)),",
					"\tenvelope: wire.errorEnvelope(wire.WIRE_REFUSALS.internal),",
					'\tloneSurrogate: wire.decodeErrorEnvelope({ error: { code: "INTERNAL", message: "\\ud800" } }) ?? null,',
					"}));",
				].join("\n"),
			);
			const child = Bun.spawn([process.execPath, runner], {
				cwd: directory,
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
			expect(JSON.parse(stdout)).toEqual({
				scopePath: "/rolebook/scope",
				none: { kind: "no_active_organization" },
				label: BOUND_LABEL_DIGESTS[0]?.label as string,
				envelope: { error: { code: "INTERNAL", message: "Internal error" } },
				loneSurrogate: null,
			});
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	test("paths, methods, media types and headers equal the plugin and transport", () => {
		expect(wire.SCOPE_PATH).toBe("/rolebook/scope");
		expect(wire.SCOPE_METHOD).toBe("GET");
		expect(wire.OPERATION_PATH_PREFIX).toBe("/rolebook/v1/");
		expect(wire.OPERATION_METHOD).toBe("POST");
		expect(wire.REQUEST_MEDIA_TYPE).toBe("application/json");
		expect(wire.RESPONSE_CONTENT_TYPE).toBe("application/json; charset=utf-8");
		expect(wire.EXPECTED_ACTOR_HEADER).toBe(EXPECTED_ACTOR_HEADER);
		expect(wire.EXPECTED_TENANT_HEADER).toBe(EXPECTED_TENANT_HEADER);
		expect([wire.EXPECTED_ACTOR_HEADER, wire.EXPECTED_TENANT_HEADER]).toEqual([
			EXPECTED_HEADERS.actor,
			EXPECTED_HEADERS.tenant,
		]);
		// Never a header named after the expected scope itself.
		for (const value of Object.values(wire))
			if (typeof value === "string") expect(value.toLowerCase()).not.toContain("expected-scope");
		const plugin = readFileSync(join(SRC, "plugin.ts"), "utf8");
		expect(plugin).toContain(`"${wire.SCOPE_PATH}"`);
		expect(plugin).toContain(["`/rolebook/v1/$", "{operation}`"].join(""));
		const client = readFileSync(join(SRC, "client/transport.ts"), "utf8");
		expect(client).toContain(`const SCOPE_PATH = "${wire.SCOPE_PATH}";`);
		expect(client).toContain(`"${wire.EXPECTED_ACTOR_HEADER}": server.actor`);
		expect(client).toContain(`"${wire.EXPECTED_TENANT_HEADER}": server.tenant`);
	});

	test("the ten direct operation keys are exactly the plugin's and the protocol's", () => {
		expect(wire.DIRECT_OPERATIONS.length).toBe(10);
		expect(Object.isFrozen(wire.DIRECT_OPERATIONS)).toBe(true);
		const plugin = readFileSync(join(SRC, "plugin.ts"), "utf8");
		const block = plugin.slice(
			plugin.indexOf("const OPERATION_KEYS"),
			plugin.indexOf("});", plugin.indexOf("const OPERATION_KEYS")),
		);
		const keys = [...block.matchAll(/"(sharing\.[A-Za-z]+)":/g)].map((match) => match[1]);
		expect(keys).toEqual([...wire.DIRECT_OPERATIONS]);
		expect([...wire.DIRECT_OPERATIONS].sort() as string[]).toEqual(
			SHARING_OPERATIONS.filter((operation) => !operation.startsWith("sharing.delegated.")).sort(),
		);
		for (const operation of wire.DIRECT_OPERATIONS) {
			expect(wire.isDirectOperation(operation)).toBe(true);
			expect(wire.operationPath(operation)).toBe(`/rolebook/v1/${operation}`);
		}
		for (const other of ["sharing.delegated.check", "authorize", "", "SHARING.AUTHORIZE", 1, null])
			expect(wire.isDirectOperation(other)).toBe(false);
		expect(() => wire.operationPath("sharing.delegated.check" as wire.DirectOperation)).toThrow(
			TypeError,
		);
	});

	test("length bounds are UTF-16 code units: 1..128, 1..128, 1..512", () => {
		expect([wire.MAX_ACTOR_LENGTH, wire.MAX_TENANT_LENGTH, wire.MAX_POLICY_LENGTH]).toEqual([
			128, 128, 512,
		]);
		expect(wire.isScopeActor("a".repeat(128))).toBe(true);
		expect(wire.isScopeActor("a".repeat(129))).toBe(false);
		expect(wire.isScopeTenant("t".repeat(128))).toBe(true);
		expect(wire.isScopeTenant("t".repeat(129))).toBe(false);
		expect(wire.isScopePolicy("p".repeat(512))).toBe(true);
		expect(wire.isScopePolicy("p".repeat(513))).toBe(false);
		// The policy is counted in code units: 256 supplementary-plane characters are 512 units.
		const supplementaryPlane = "\u{1F600}".repeat(256);
		expect(supplementaryPlane.length).toBe(512);
		expect(wire.isScopePolicy(supplementaryPlane)).toBe(true);
		expect(wire.isScopePolicy(`${supplementaryPlane}x`)).toBe(false);
		// The actor and tenant are refusal-header values: visible ASCII, interior spaces only.
		for (const check of [wire.isScopeActor, wire.isScopeTenant]) {
			expect(check("user 01")).toBe(true);
			expect(check("!~")).toBe(true);
			for (const unsafe of [
				"\u{1F600}",
				"\u96ea",
				"caf\u00e9",
				" a",
				"a ",
				"a\tb",
				"a\nb",
				"a\u0000b",
				"a\u007f",
				" ",
			])
				expect(check(unsafe)).toBe(false);
		}
		for (const check of [wire.isScopeActor, wire.isScopeTenant, wire.isScopePolicy]) {
			expect(check("")).toBe(false);
			expect(check(1)).toBe(false);
			expect(check(null)).toBe(false);
		}
	});

	test("every discovery body vector decodes exactly as pinned", () => {
		for (const vector of SCOPE_BODY_CASES) {
			const decoded = wire.decodeServerScopeBody(vector.make());
			expect({ name: vector.name, decoded }).toEqual({
				name: vector.name,
				decoded: vector.decoded,
			});
			expect(wire.isScopeBody(vector.make())).toBe(vector.decoded !== undefined);
			if (decoded !== undefined) {
				expect(Object.isFrozen(decoded)).toBe(true);
				if (decoded.kind === "ready") expect(Object.isFrozen(decoded.scope)).toBe(true);
			}
		}
	});

	test("on JSON bodies the decoder agrees with the client transport's decodeScope", () => {
		let compared = 0;
		for (const vector of SCOPE_BODY_CASES) {
			if (vector.json === undefined) continue;
			const body: unknown = JSON.parse(vector.json);
			expect({ name: vector.name, decoded: wire.decodeServerScopeBody(body) }).toEqual({
				name: vector.name,
				decoded: transport.decodeScope(body),
			});
			compared++;
		}
		expect(compared).toBeGreaterThan(25);
	});

	test("decoding never runs a getter", () => {
		let reads = 0;
		const body = Object.defineProperty({ status: "ready" }, "scope", {
			enumerable: true,
			get: () => {
				reads++;
				return READY_SCOPE;
			},
		});
		expect(wire.decodeServerScopeBody(body)).toBeUndefined();
		expect(reads).toBe(0);
	});

	test("body constructors produce exactly the pinned bodies", () => {
		const body = wire.readyScopeBody(READY_SCOPE);
		expect(JSON.stringify(body)).toBe(SCOPE_BODY_CASES[0]?.json as string);
		expect(Object.isFrozen(body) && Object.isFrozen(body.scope)).toBe(true);
		const extended = { ...MAX_SCOPE, generation: "1" } as wire.ServerScope;
		expect(Object.keys(wire.readyScopeBody(extended).scope)).toEqual(["actor", "tenant", "policy"]);
		expect(JSON.stringify(wire.noActiveOrganizationBody())).toBe(
			'{"status":"no_active_organization"}',
		);
		expect(wire.noActiveOrganizationBody()).toBe(wire.noActiveOrganizationBody());
		for (const bad of [
			{ ...READY_SCOPE, actor: "" },
			{ ...READY_SCOPE, tenant: "t".repeat(129) },
			{ ...READY_SCOPE, policy: "p".repeat(513) },
		])
			expect(() => wire.readyScopeBody(bad)).toThrow(TypeError);
	});

	test("the discriminant lists are frozen and complete", () => {
		expect([...wire.SCOPE_STATE_STATUSES]).toEqual([
			"inert",
			"verifying",
			"ready",
			"signed_out",
			"no_active_organization",
			"unavailable",
		]);
		expect([...wire.SCOPE_READ_KINDS]).toEqual([
			"ready",
			"no_active_organization",
			"signed_out",
			"unavailable",
		]);
		expect(
			Object.isFrozen(wire.SCOPE_STATE_STATUSES) && Object.isFrozen(wire.SCOPE_READ_KINDS),
		).toBe(true);
	});

	test("expected-scope refusal vectors, compared by exact code units", () => {
		for (const vector of EXPECTED_SCOPE_CASES) {
			expect({
				name: vector.name,
				admits: wire.expectedScopeAdmits(vector.expected, vector.current),
			}).toEqual({
				name: vector.name,
				admits: vector.admits,
			});
			// The plugin's own comparison, as written in plugin.ts.
			const plugin =
				!(vector.expected.actor !== null && vector.expected.actor !== vector.current.actor) &&
				!(vector.expected.tenant !== null && vector.expected.tenant !== vector.current.tenant);
			expect(plugin).toBe(vector.admits);
		}
		for (const vector of RAW_HEADER_COMPARISON_CASES)
			expect({
				name: vector.name,
				admits: wire.expectedScopeAdmits(vector.expected, vector.current),
			}).toEqual({ name: vector.name, admits: vector.admits });
		expect(wire.expectedHeaderAdmits(undefined, "a")).toBe(true);
		expect(wire.expectedHeaderAdmits(1 as unknown as string, "1")).toBe(false);
		// Canonically equivalent but different code units refuse.
		expect(wire.expectedHeaderAdmits("é", "é")).toBe(false);
	});

	test("expected-scope headers emit the exact values validated on the first read", () => {
		let actors = 0;
		let tenants = 0;
		const headers = wire.expectedScopeHeaders({
			get actor() {
				return ++actors === 1 ? "actor-1" : " actor-2";
			},
			get tenant() {
				return ++tenants === 1 ? "tenant-1" : " tenant-2";
			},
		});
		expect([actors, tenants]).toEqual([1, 1]);
		expect(headers).toEqual({
			[EXPECTED_ACTOR_HEADER]: "actor-1",
			[EXPECTED_TENANT_HEADER]: "tenant-1",
		});
	});

	test("expected-scope headers are exactly actor and tenant", () => {
		const headers = wire.expectedScopeHeaders(READY_SCOPE);
		expect(headers).toEqual({
			"x-rolebook-actor": READY_SCOPE.actor,
			"x-rolebook-tenant": READY_SCOPE.tenant,
		});
		expect(Object.isFrozen(headers)).toBe(true);
		expect(() => wire.expectedScopeHeaders({ actor: "", tenant: "t" })).toThrow(TypeError);
		expect(() => wire.expectedScopeHeaders({ actor: "a", tenant: "t".repeat(129) })).toThrow(
			TypeError,
		);
	});

	test("every HTTP vector replays over Fetch Request and Headers unchanged", () => {
		for (const vector of EXPECTED_SCOPE_CASES) {
			const headers: Record<string, string> = {};
			if (vector.expected.actor !== null)
				headers[wire.EXPECTED_ACTOR_HEADER] = vector.expected.actor;
			if (vector.expected.tenant !== null)
				headers[wire.EXPECTED_TENANT_HEADER] = vector.expected.tenant;
			const request = new Request(`https://app.test${wire.operationPath("sharing.authorize")}`, {
				method: wire.OPERATION_METHOD,
				headers,
			});
			const received = {
				actor: request.headers.get(wire.EXPECTED_ACTOR_HEADER),
				tenant: request.headers.get(wire.EXPECTED_TENANT_HEADER),
			};
			expect({ name: vector.name, received }).toEqual({
				name: vector.name,
				received: vector.expected,
			});
			expect({
				name: vector.name,
				admits: wire.expectedScopeAdmits(received, vector.current),
			}).toEqual({ name: vector.name, admits: vector.admits });
		}
		// A repeated header arrives combined, exactly as the combined vector spells it.
		const repeated = new Headers();
		repeated.append(wire.EXPECTED_ACTOR_HEADER, READY_SCOPE.actor);
		repeated.append(wire.EXPECTED_ACTOR_HEADER, READY_SCOPE.actor);
		expect(
			EXPECTED_SCOPE_CASES.some(
				({ expected }) => expected.actor === repeated.get(wire.EXPECTED_ACTOR_HEADER),
			),
		).toBe(true);
		// The raw vectors are function-level only: Fetch normalizes their whitespace away.
		for (const vector of RAW_HEADER_COMPARISON_CASES) {
			const raw = (vector.expected.actor ?? vector.expected.tenant) as string;
			expect(new Headers({ v: raw }).get("v")).not.toBe(raw);
		}
	});

	test("no accepted ready scope can fail to send its refusal headers", () => {
		const scopes = [
			READY_SCOPE,
			MAX_SCOPE,
			{ actor: "user 01", tenant: "org 01", policy: "p" },
			...SCOPE_BODY_CASES.flatMap(({ decoded }) =>
				decoded?.kind === "ready" ? [decoded.scope] : [],
			),
		];
		for (const scope of scopes) {
			const body = wire.readyScopeBody(scope);
			const headers = new Headers(wire.expectedScopeHeaders(body.scope));
			expect(headers.get(wire.EXPECTED_ACTOR_HEADER)).toBe(scope.actor);
			expect(headers.get(wire.EXPECTED_TENANT_HEADER)).toBe(scope.tenant);
		}
		for (let code = 0; code <= 0xff; code++) {
			const actor = `a${String.fromCharCode(code)}b`;
			if (!wire.isScopeActor(actor)) continue;
			expect(
				new Headers(wire.expectedScopeHeaders({ actor, tenant: actor })).get(
					wire.EXPECTED_ACTOR_HEADER,
				),
			).toBe(actor);
		}
		// Header-unsafe scopes: the wire refuses them; the current transport, length-only, does not.
		for (const { name, json } of HEADER_UNSAFE_SCOPE_CASES) {
			const body: unknown = JSON.parse(json);
			expect({ name, decoded: wire.decodeServerScopeBody(body) }).toEqual({
				name,
				decoded: undefined,
			});
			const accepted = transport.decodeScope(body);
			expect({ name, transport: accepted?.kind }).toEqual({ name, transport: "ready" });
			if (accepted?.kind !== "ready") continue;
			const { actor, tenant } = accepted.scope;
			expect(() => wire.expectedScopeHeaders({ actor, tenant }), name).toThrow(TypeError);
			let survives: boolean;
			try {
				const headers = new Headers({ a: actor, t: tenant });
				survives = headers.get("a") === actor && headers.get("t") === tenant;
			} catch {
				survives = false;
			}
			const latin1 = [...actor, ...tenant].every((char) => (char.codePointAt(0) as number) <= 0xff);
			// Only obs-text, an interior tab or DEL survive Fetch; the wire still refuses them.
			if (survives) expect({ name, latin1 }).toEqual({ name, latin1: true });
		}
	});

	test("error envelopes equal the plugin's refusals byte for byte", async () => {
		const names = Object.keys(wire.WIRE_REFUSALS);
		expect(names.sort()).toEqual(ERROR_ENVELOPE_CASES.map(({ name }) => name).sort());
		const { errorResponse } = await import("@rolebook/server/core");
		const plugin = readFileSync(join(SRC, "plugin.ts"), "utf8");
		for (const vector of ERROR_ENVELOPE_CASES) {
			const refusal = wire.WIRE_REFUSALS[vector.name as wire.WireRefusalName];
			expect(refusal.status).toBe(vector.status as typeof refusal.status);
			expect(JSON.stringify(wire.errorEnvelope(refusal))).toBe(vector.json);
			const response = errorResponse(refusal.status, refusal.code, refusal.message, new Headers());
			expect(response.status).toBe(vector.status);
			expect(response.headers.get("content-type")).toBe(wire.RESPONSE_CONTENT_TYPE);
			expect(await response.text()).toBe(vector.json);
			expect(plugin).toContain(`"${refusal.code}"`);
			expect(plugin).toContain(`"${refusal.message}"`);
			expect(wire.decodeErrorEnvelope(JSON.parse(vector.json))).toEqual(JSON.parse(vector.json));
		}
		expect(() =>
			wire.errorEnvelope({ status: 500, code: "bad", message: "x" } as unknown as wire.WireRefusal),
		).toThrow(TypeError);
	});

	test("every constructed refusal is an envelope the decoder accepts, reasons included", () => {
		const hierarchy = wire.errorEnvelope({
			status: 503,
			code: "HIERARCHY_UNAVAILABLE",
			message: "Hierarchy unavailable",
			reason: "corrupt",
		});
		expect(JSON.stringify(hierarchy)).toBe(
			'{"error":{"code":"HIERARCHY_UNAVAILABLE","message":"Hierarchy unavailable","reason":"corrupt"}}',
		);
		expect(Object.isFrozen(hierarchy) && Object.isFrozen(hierarchy.error)).toBe(true);
		const listing = wire.errorEnvelope({
			status: 503,
			code: "ACCESS_LISTING_UNAVAILABLE",
			message: "m",
			reason: "changed",
		});
		expect(wire.decodeErrorEnvelope(JSON.parse(JSON.stringify(listing)))).toEqual(listing);
		expect(matchesSchema("Error", JSON.parse(JSON.stringify(listing)))).toBe(true);
		for (const name of Object.keys(wire.WIRE_REFUSALS) as wire.WireRefusalName[]) {
			const envelope = wire.errorEnvelope(wire.WIRE_REFUSALS[name]);
			expect(wire.decodeErrorEnvelope(JSON.parse(JSON.stringify(envelope)))).toEqual(envelope);
		}
		// At runtime too, for codes only known as strings: a missing, unlisted or misplaced reason,
		// and a message with a lone surrogate, never become an envelope.
		const refused: unknown[] = [
			{ status: 503, code: "HIERARCHY_UNAVAILABLE", message: "m" },
			{ status: 503, code: "ACCESS_LISTING_UNAVAILABLE", message: "m" },
			{
				status: 503,
				code: "ACCESS_LISTING_UNAVAILABLE",
				message: "m",
				reason: "not_enrolled",
			},
			{ status: 500, code: "INTERNAL", message: "m", reason: "changed" },
			{ status: 500, code: "INTERNAL", message: "\ud800" },
			{
				status: 503,
				code: "HIERARCHY_UNAVAILABLE",
				message: "\udc00",
				reason: "corrupt",
			},
		];
		for (const refusal of refused)
			expect(() => wire.errorEnvelope(refusal as wire.WireRefusal)).toThrow(
				"not a valid Rolebook wire refusal",
			);
		// The type requires the reason of exactly the literal code, and no reason on any other.
		const _missing = () =>
			// @ts-expect-error An unavailability needs its reason.
			wire.errorEnvelope({ status: 503, code: "HIERARCHY_UNAVAILABLE", message: "m" });
		const _wrong = () =>
			// @ts-expect-error A hierarchy reason is not a listing reason.
			wire.errorEnvelope({
				status: 503,
				code: "ACCESS_LISTING_UNAVAILABLE",
				message: "m",
				reason: "not_enrolled",
			});
		const _extra = () =>
			wire.errorEnvelope({
				status: 500,
				code: "INTERNAL",
				message: "m",
				// @ts-expect-error An ordinary refusal has no reason.
				reason: "changed",
			});
		expect([_missing, _wrong, _extra].every((run) => typeof run === "function")).toBe(true);
	});

	test("error envelope decoding is strict", () => {
		for (const { name, make } of MALFORMED_ERROR_BODIES)
			expect({ name, decoded: wire.decodeErrorEnvelope(make()) }).toEqual({
				name,
				decoded: undefined,
			});
		for (const { json } of OPTIONAL_ERROR_BODIES) {
			const decoded = wire.decodeErrorEnvelope(JSON.parse(json));
			expect(JSON.stringify(decoded)).toBe(json);
			expect(Object.isFrozen(decoded?.error)).toBe(true);
		}
		expect(wire.decodeErrorEnvelope({ error: null })).toBeUndefined();
		const issued = wire.decodeErrorEnvelope(JSON.parse(OPTIONAL_ERROR_BODIES[0]?.json as string));
		expect(
			Object.isFrozen(issued?.error.issues) && Object.isFrozen(issued?.error.issues?.[0]),
		).toBe(true);
		const accessorIssue = {
			error: {
				code: "INVALID_REQUEST",
				message: "x",
				issues: [
					Object.defineProperty({ path: "a" }, "message", { enumerable: true, get: () => "m" }),
				],
			},
		};
		expect(wire.decodeErrorEnvelope(accessorIssue)).toBeUndefined();
		const hidden = { error: { code: "INVALID_REQUEST", message: "x", issues: ["a"] } };
		Object.defineProperty(hidden.error.issues, 0, { enumerable: false });
		expect(wire.decodeErrorEnvelope(hidden)).toBeUndefined();
		const extra = {
			error: { code: "INVALID_REQUEST", message: "x", issues: Object.assign([], { k: 1 }) },
		};
		expect(wire.decodeErrorEnvelope(extra)).toBeUndefined();
		class Issues extends Array {}
		expect(
			wire.decodeErrorEnvelope({
				error: { code: "INVALID_REQUEST", message: "x", issues: new Issues() },
			}),
		).toBeUndefined();
		expect(wire.isErrorCode("SHARING_SCHEMA_UNAVAILABLE")).toBe(true);
		expect(wire.isErrorCode("1X")).toBe(false);
	});

	test("error envelope decoding agrees with the @rolebook/http Error schema", () => {
		expect([...wire.HIERARCHY_UNAVAILABLE_REASONS]).toEqual([
			...WIRE_HIERARCHY_UNAVAILABLE_REASONS,
		]);
		expect([...wire.ACCESS_LISTING_UNAVAILABLE_REASONS]).toEqual([
			...WIRE_ACCESS_LISTING_UNAVAILABLE_REASONS,
		]);
		expect(
			Object.isFrozen(wire.HIERARCHY_UNAVAILABLE_REASONS) &&
				Object.isFrozen(wire.ACCESS_LISTING_UNAVAILABLE_REASONS),
		).toBe(true);
		const protocol: ReadonlySet<string> = new Set(WIRE_ERROR_CODES);
		const bodies: { name: string; body: unknown }[] = [
			...MALFORMED_ERROR_BODIES.map(({ name, make }) => ({
				name,
				body: JSON.parse(JSON.stringify(make()) ?? "null") as unknown,
			})),
			...OPTIONAL_ERROR_BODIES.map(({ name, json }) => ({ name, body: JSON.parse(json) })),
			...ERROR_ENVELOPE_CASES.map(({ name, json }) => ({ name, body: JSON.parse(json) })),
		];
		for (const code of WIRE_ERROR_CODES) {
			bodies.push({ name: `${code} bare`, body: { error: { code, message: "m" } } });
			bodies.push({
				name: `${code} with issues`,
				body: { error: { code, message: "m", issues: [{ path: "p", message: "m" }] } },
			});
			for (const reason of [
				...WIRE_HIERARCHY_UNAVAILABLE_REASONS,
				...WIRE_ACCESS_LISTING_UNAVAILABLE_REASONS,
				"invented",
			])
				bodies.push({ name: `${code} ${reason}`, body: { error: { code, message: "m", reason } } });
		}
		let compared = 0;
		let pluginOnly = 0;
		for (const { name, body } of bodies) {
			const decoded = wire.decodeErrorEnvelope(body) !== undefined;
			const code = (body as { error?: { code?: unknown } } | null)?.error?.code;
			if (typeof code === "string" && wire.isErrorCode(code) && !protocol.has(code)) {
				// A plugin code outside the protocol's list: decoded under the ordinary shape only.
				pluginOnly++;
				continue;
			}
			expect({ name, decoded }).toEqual({ name, decoded: matchesSchema("Error", body) });
			compared++;
		}
		expect(compared).toBeGreaterThan(500);
		expect(pluginOnly).toBeGreaterThan(0);
		// The plugin's own code is ordinary: no reason, optional issues.
		expect(
			wire.decodeErrorEnvelope({
				error: { code: "SHARING_SCHEMA_UNAVAILABLE", message: "m", reason: "corrupt" },
			}),
		).toBeUndefined();
	});

	test("bound policy labels: framing, digests, format and domain", () => {
		expect(wire.BOUND_POLICY_LABEL_LENGTH).toBe(61);
		expect(wire.BOUND_POLICY_LABEL_DIGEST_BYTES).toBe(32);
		for (const vector of BOUND_LABEL_CASES) {
			const input = wire.boundPolicyLabelInput(vector.parts);
			expect(Buffer.from(input).toString("hex")).toBe(vector.inputHex);
			const digest = new Uint8Array(new Bun.CryptoHasher("sha256").update(input).digest());
			const label = wire.formatBoundPolicyLabel(digest);
			expect(label).toBe(vector.label);
			expect(label).toBe(
				`${wire.BOUND_POLICY_LABEL_PREFIX}${Buffer.from(digest).toString("base64url")}`,
			);
			expect(wire.isBoundPolicyLabel(label)).toBe(true);
			expect(wire.isScopePolicy(label)).toBe(true);
			// Opaque: neither the deployment nor the generation appears in the label.
			expect(label).not.toContain(vector.parts.deploymentId);
			expect(label.slice(wire.BOUND_POLICY_LABEL_PREFIX.length)).not.toContain(
				vector.parts.generation.length > 3 ? vector.parts.generation : "\u0000",
			);
		}
		expect(new Set(BOUND_LABEL_CASES.map(({ label }) => label)).size).toBe(
			BOUND_LABEL_CASES.length,
		);
		for (const { byte, label } of BOUND_LABEL_DIGESTS)
			expect(wire.formatBoundPolicyLabel(new Uint8Array(32).fill(byte))).toBe(label);
		for (let trial = 0; trial < 64; trial++) {
			const digest = crypto.getRandomValues(new Uint8Array(32));
			const label = wire.formatBoundPolicyLabel(digest);
			expect(label).toBe(
				`${wire.BOUND_POLICY_LABEL_PREFIX}${Buffer.from(digest).toString("base64url")}`,
			);
			expect(wire.isBoundPolicyLabel(label)).toBe(true);
		}
		for (const label of INVALID_BOUND_LABELS) expect(wire.isBoundPolicyLabel(label)).toBe(false);
		expect(wire.isBoundPolicyLabel(1)).toBe(false);
		for (const { name, parts } of INVALID_LABEL_PARTS)
			expect(
				() => wire.boundPolicyLabelInput(parts as unknown as wire.BoundPolicyLabelParts),
				name,
			).toThrow(TypeError);
		for (const digest of [new Uint8Array(31), new Uint8Array(33), [0] as unknown as Uint8Array])
			expect(() => wire.formatBoundPolicyLabel(digest)).toThrow(TypeError);
		// Framing is injective: moving a byte between fields changes the input.
		const a = wire.boundPolicyLabelInput({ policy: "ab", deploymentId: "c", generation: "1" });
		const b = wire.boundPolicyLabelInput({ policy: "a", deploymentId: "bc", generation: "1" });
		expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false);
		// The deployment bound is shared with the tenancy capture.
		expect(wire.MAX_DEPLOYMENT_ID_LENGTH).toBe(128);
		expect(wire.isBoundDeploymentId("d".repeat(128))).toBe(true);
		for (const bad of ["", "d".repeat(129), "\uD800", 1, null])
			expect(wire.isBoundDeploymentId(bad)).toBe(false);
		expect(() =>
			wire.boundPolicyLabelInput({ policy: "p", deploymentId: "d".repeat(129), generation: "1" }),
		).toThrow(TypeError);
		// The version domain is hashed first.
		expect(Buffer.from(a.subarray(4, 4 + wire.BOUND_POLICY_LABEL_DOMAIN.length)).toString()).toBe(
			wire.BOUND_POLICY_LABEL_DOMAIN,
		);
	});
});

describe("tenancy-wire-cases: self-checks", () => {
	test("every collection is frozen and every name unique", () => {
		for (const collection of [
			SCOPE_BODY_CASES,
			EXPECTED_SCOPE_CASES,
			ERROR_ENVELOPE_CASES,
			BOUND_LABEL_CASES,
			BOUND_LABEL_DIGESTS,
			INVALID_BOUND_LABELS,
			INVALID_LABEL_PARTS,
			MALFORMED_ERROR_BODIES,
			OPTIONAL_ERROR_BODIES,
			RAW_HEADER_COMPARISON_CASES,
			HEADER_UNSAFE_SCOPE_CASES,
		]) {
			expect(Object.isFrozen(collection)).toBe(true);
			const names = (collection as readonly unknown[]).map((entry) =>
				typeof entry === "object" && entry !== null && "name" in entry ? entry.name : entry,
			);
			if (names.every((name) => typeof name === "string"))
				expect(new Set(names).size).toBe(names.length);
		}
		expect(Object.isFrozen(READY_SCOPE) && Object.isFrozen(MAX_SCOPE)).toBe(true);
		expect(Object.isFrozen(EXPECTED_HEADERS)).toBe(true);
	});

	test("every export is deeply frozen", () => {
		const seen = new Set<object>();
		const walk = (value: unknown, path: string) => {
			if ((typeof value !== "object" && typeof value !== "function") || value === null) return;
			if (seen.has(value)) return;
			seen.add(value);
			expect({ path, frozen: Object.isFrozen(value) }).toEqual({ path, frozen: true });
			for (const key of Reflect.ownKeys(value)) {
				const descriptor = Object.getOwnPropertyDescriptor(value, key);
				if (descriptor !== undefined && "value" in descriptor)
					walk(descriptor.value, `${path}.${String(key)}`);
			}
		};
		for (const [name, value] of Object.entries(wireCases)) walk(value, name);
		expect(seen.size).toBeGreaterThan(200);
		// Reached through the exports: scopes, parts and expected outcomes.
		for (const value of [
			SCOPE_BODY_CASES[0]?.decoded,
			(SCOPE_BODY_CASES[0]?.decoded as { scope: object } | undefined)?.scope,
			BOUND_LABEL_CASES[0]?.parts,
			EXPECTED_SCOPE_CASES[0]?.expected,
			EXPECTED_SCOPE_CASES[0]?.current,
			MALFORMED_ERROR_BODIES[0]?.make,
		])
			expect(seen.has(value as object)).toBe(true);
		// make() still returns fresh, mutable values.
		const fresh = SCOPE_BODY_CASES[0]?.make() as { scope: { actor: string } };
		expect(Object.isFrozen(fresh) || Object.isFrozen(fresh.scope)).toBe(false);
	});

	test("body vectors are fresh on every make() and JSON matches the value", () => {
		for (const vector of SCOPE_BODY_CASES) {
			const first = vector.make();
			if (typeof first === "object" && first !== null) expect(vector.make()).not.toBe(first);
			if (vector.json !== undefined) expect(JSON.stringify(first)).toBe(vector.json);
		}
		expect(SCOPE_BODY_CASES.filter(({ decoded }) => decoded !== undefined).length).toBe(6);
		expect(SCOPE_BODY_CASES.filter(({ decoded }) => decoded === undefined).length).toBeGreaterThan(
			30,
		);
	});

	test("vectors cover both outcomes of every check", () => {
		expect(EXPECTED_SCOPE_CASES.some(({ admits }) => admits)).toBe(true);
		expect(EXPECTED_SCOPE_CASES.some(({ admits }) => !admits)).toBe(true);
		expect(MAX_SCOPE.actor.length).toBe(128);
		expect(MAX_SCOPE.tenant.length).toBe(128);
		expect(MAX_SCOPE.policy.length).toBe(512);
		expect(new Set(ERROR_ENVELOPE_CASES.map(({ status }) => status))).toEqual(
			new Set([400, 401, 403, 415, 500, 503]),
		);
	});
});

// ---------------------------------------------------------------------------------------------
// tenancy-options
// ---------------------------------------------------------------------------------------------

let callbackCalls = 0;
const resourceFromRow = () => {
	callbackCalls++;
	throw new Error("a descriptor callback must never run during capture");
};
const resourceVersion = () => {
	callbackCalls++;
	return "never";
};

const LEDGER = { deployment: "rb_deployment", families: "rb_family", bindings: "rb_binding" };

function resource() {
	return {
		memberRoles: { editor: "editor", viewer: "viewer" },
		ownershipRole: "owner",
		actions: { read: "read", write: "write" },
		management: { members: "manage", invitations: "manage", ownership: "own" },
		allowLeave: true,
	};
}

function pgDescriptor(type: string) {
	return {
		resourceType: type,
		table: ["app", `${type}s`],
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: type,
		resourceFromRow,
		resourceVersion,
		resourceColumns: ["id", "tenant_id", "version"],
	};
}

function sqDescriptor(type: string) {
	return {
		resourceType: type,
		table: `${type}s`,
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: type,
		resourceFromRow,
	};
}

/** 32 distinct bytes, starting at 1: random enough for Sharing's key rules, and deterministic. */
function keyBytes(): Uint8Array {
	return Uint8Array.from({ length: 32 }, (_, index) => index + 1);
}

/** A key in `generateListingCursorKey()`'s checked text form over deterministic bytes. */
function generatedKey(seed: number): string {
	const bytes = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 7 + seed) & 0xff));
	const check = createHash("sha256").update(bytes).digest("base64url").slice(0, 6);
	return `rbk1_${bytes.toString("base64url")}${check}`;
}

const pool = Object.freeze({ kind: "pool" });
const executor = Object.freeze({ kind: "executor" });
const database = Object.freeze({ kind: "database" });
const invitationTokens = Object.freeze({
	issue: () => ({ secret: "s", digest: "d" }),
	digest: () => "d",
});
/** A fresh, mutable policy each call: what a caller passes before `definePolicy`. */
function rawPolicy() {
	return {
		version: "1",
		resources: { document: { actions: ["read", "write"] }, folder: { actions: ["read"] } },
		roles: {
			viewer: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
			editor: {
				scope: "document",
				rules: [
					{ effect: "allow", permission: "document:read" },
					{ effect: "allow", permission: "document:write" },
				],
			},
		},
	};
}

type Mode = "single" | "membership-table";
type Options = Record<string, unknown>;

function tenancy(dialect: "postgres" | "sqlite", mode: Mode): Options {
	return mode === "single"
		? {
				mode,
				tenantId: "acme",
				user: { incarnation: "incarnation", eligibility: { column: "active", equals: true } },
			}
		: {
				mode,
				membership: {
					...(dialect === "postgres" ? { schema: "org" } : {}),
					table: "membership",
					tenant: "tenant_id",
					subject: "user_id",
					tenure: "tenure",
					eligibility: { column: "status", equals: "active" },
				},
			};
}

function pgOptions(
	mode: Mode = "single",
	types: readonly string[] = ["document", "folder"],
): Options {
	return {
		storage: { dialect: "postgres", pool, executor },
		betterAuthTables: {
			schema: "auth",
			user: "users",
			fields: { userId: "id", userEmail: "email" },
		},
		definition: {
			policy: rawPolicy(),
			resources: Object.fromEntries(types.map((type) => [type, resource()])),
		},
		descriptors: Object.fromEntries(types.map((type) => [type, pgDescriptor(type)])),
		invitationTokens,
		listingCursorKey: [keyBytes(), generatedKey(1)],
		inspection: {
			audit: { async append() {} },
			limiter: {
				async acquire() {
					return { allowed: false as const };
				},
			},
		},
		maxBodyBytes: 65_536,
		onInternalError: () => {},
		sharingOptions: { clock: { now: () => new Date(0) }, mutationRetries: 2 },
		tenancy: tenancy("postgres", mode),
		deploymentId: "deployment-1",
		ledger: { ...LEDGER, schema: "ledger" },
		catalog: { sharingSchema: "rolebook" },
	};
}

function sqOptions(mode: Mode = "single", types: readonly string[] = ["document"]): Options {
	return {
		storage: { dialect: "sqlite", database, maxConnections: 2 },
		definition: {
			policy: rawPolicy(),
			resources: Object.fromEntries(types.map((type) => [type, resource()])),
		},
		descriptors: Object.fromEntries(types.map((type) => [type, sqDescriptor(type)])),
		invitationTokens,
		listingCursorKey: generatedKey(2),
		tenancy: tenancy("sqlite", mode),
		deploymentId: "deployment-1",
		ledger: { ...LEDGER },
		catalog: {},
	};
}

function organizationOptions(): Options {
	return {
		storage: { dialect: "postgres", pool, executor, policyStore: {} },
		definition: { policy: rawPolicy(), resources: { document: resource() } },
		descriptors: { document: pgDescriptor("document") },
		invitationTokens,
		listingCursorKey: "k",
		teams: { enabled: true },
		mapWorkspaceAssignments: () => [],
	};
}

/** The kit builder's one `captureBinding` call over a capture's derived verifier input. */
function planned(captured: CapturedBoundTenancy) {
	return captureBinding(captured.verifier.options, captured.verifier.context);
}

function bound(options: unknown): CapturedBoundTenancy {
	const captured = captureTenancyOptions(options);
	if (captured.mode === "organization") throw new Error("expected a bound arm");
	return captured;
}

/** Expect `INVALID_OPTIONS` with a message matching `message`. */
function refuses(run: () => unknown, message: RegExp): void {
	let thrown: unknown;
	try {
		run();
	} catch (error) {
		thrown = error;
	}
	expect(thrown).toBeInstanceOf(RolebookConfigurationError);
	expect((thrown as RolebookConfigurationError).code).toBe("INVALID_OPTIONS");
	expect((thrown as Error).message).toMatch(message);
}

/** A Proxy whose every trap is counted and throws: refusing it must run none. */
function trapped<T extends object>(target: T): { proxy: T; traps: () => number } {
	let traps = 0;
	const handler = new Proxy(
		{},
		{
			get: () => () => {
				traps++;
				throw new Error("a Proxy trap ran");
			},
		},
	);
	return { proxy: new Proxy(target, handler), traps: () => traps };
}

/** `values` with a hole at `index`. */
function sparse(values: readonly unknown[], index: number): unknown[] {
	const result = new Array<unknown>(values.length + 1);
	values.forEach((value, position) => {
		result[position < index ? position : position + 1] = value;
	});
	return result;
}

/** A getter that counts its reads. */
function getter(target: Options, key: string, value: unknown): () => number {
	let reads = 0;
	Object.defineProperty(target, key, {
		enumerable: true,
		configurable: true,
		get: () => {
			reads++;
			return value;
		},
	});
	return () => reads;
}

/** Set `path` (dot separated) on a fresh options object. */
function at(options: Options, path: string, value: unknown, remove = false): Options {
	const keys = path.split(".");
	let target = options;
	for (const key of keys.slice(0, -1)) target = target[key] as Options;
	const last = keys[keys.length - 1] as string;
	if (remove) delete target[last];
	else target[last] = value;
	return options;
}

test("explicit undefined is distinct from omitting trusted tenancy configuration", () => {
	for (const make of [pgOptions, sqOptions]) {
		for (const mode of ["single", "membership-table"] as const) {
			const omitted = bound(make(mode));
			for (const key of ["activation", "lifecycle", "runtimeRole"] as const) {
				expect(omitted[key]).toBeUndefined();
				refuses(
					() => captureTenancyOptions(at(make(mode), `tenancy.${key}`, undefined)),
					new RegExp(`tenancy[.]${key}`),
				);
				refuses(
					() => captureTenancyOptions({ ...make(mode), [key]: undefined }),
					/not a known option/,
				);
			}
		}
	}
});

test("activation options are exclusive to bound modes and trusted server configuration", () => {
	for (const key of ["activation", "lifecycle", "runtimeRole"]) {
		refuses(
			() => captureTenancyOptions({ tenancy: { mode: "organization", [key]: "x" } }),
			/only its mode/,
		);
		refuses(() => captureTenancyOptions({ [key]: "x" }), /needs a bound tenancy mode/);
	}
	for (const role of ["public", "PUBLIC", "app-role", "x".repeat(64), null, undefined])
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "tenancy.runtimeRole", role)),
			/runtimeRole/,
		);
	refuses(
		() => captureTenancyOptions(at(sqOptions(), "tenancy.runtimeRole", "runtime")),
		/runtimeRole/,
	);
	const hook = trapped(() => null);
	for (const hooks of [
		{},
		{ verify: hook.proxy, invalidateSessions: () => {} },
		{ verify: () => null, invalidateSessions: 0 },
	])
		refuses(() => captureTenancyOptions(at(pgOptions(), "tenancy.lifecycle", hooks)), /lifecycle/);
	expect(hook.traps()).toBe(0);
});

describe("tenancy-options: valid arms", () => {
	test("PostgreSQL single", () => {
		callbackCalls = 0;
		const options = pgOptions("single");
		const captured = bound(options);
		expect(captured.mode).toBe("single");
		expect(captured.dialect).toBe("postgres");
		expect(captured.storage as unknown).toEqual({ dialect: "postgres", pool, executor });
		if (captured.storage.dialect !== "postgres") throw new Error("dialect");
		expect(captured.storage.pool).toBe(pool);
		expect(captured.storage.executor as unknown).toBe(executor);
		// The policy and the token protector are copies; the protector's methods are kept by identity.
		expect(captured.definition.policy as unknown).toEqual(rawPolicy());
		expect(captured.definition.policy).not.toBe((options.definition as Options).policy as object);
		expect(JSON.stringify(definePolicy(captured.definition.policy as never))).toBe(
			JSON.stringify(definePolicy(rawPolicy() as never)),
		);
		expect(captured.invitationTokens).not.toBe(invitationTokens);
		expect(Object.keys(captured.invitationTokens)).toEqual(["issue", "digest"]);
		expect(captured.invitationTokens.issue()).toEqual(invitationTokens.issue());
		expect(captured.invitationTokens.digest("s")).toBe(invitationTokens.digest());
		expect(captured.descriptors.document?.resourceFromRow).toBe(resourceFromRow);
		expect(captured.descriptors.document?.resourceVersion).toBe(resourceVersion);
		expect(captured.inspection?.audit).not.toBe((options.inspection as Options).audit as never);
		expect(captured.onInternalError).toBe(options.onInternalError as () => void);
		expect(captured.sharingOptions?.clock).not.toBe(
			(options.sharingOptions as Options).clock as never,
		);
		expect(captured.sharingOptions?.mutationRetries).toBe(2);
		expect(captured.maxBodyBytes).toBe(65_536);
		expect(captured.tables.schema).toBe("auth");
		expect(captured.tables.user).toBe("users");
		expect(captured.deploymentId).toBe("deployment-1");
		expect(captured.catalog).toEqual({
			resourceTypes: ["document", "folder"],
			descriptors: captured.descriptors as never,
			sharingSchema: "rolebook",
		});
		expect(captured.catalog.descriptors).toBe(captured.descriptors as never);
		expect(planned(captured).dialect).toBe("postgres");
		expect(planned(captured).ledger.schema).toBe("ledger");
		expect(JSON.parse(planned(captured).expectedCatalog).sharingSchema).toBe("rolebook");
		expect(callbackCalls).toBe(0);
	});

	test("PostgreSQL membership-table, with schemas defaulting to the user schema", () => {
		const options = at(pgOptions("membership-table"), "ledger.schema", undefined, true);
		const captured = bound(options);
		expect(captured.mode).toBe("membership-table");
		expect(planned(captured).ledger.schema).toBe("auth");
		expect(planned(captured).source.configuration.mode).toBe("membership-table");
		expect(callbackCalls).toBe(0);
	});

	test("SQLite single and membership-table", () => {
		for (const mode of ["single", "membership-table"] as const) {
			const captured = bound(sqOptions(mode));
			expect(captured.mode).toBe(mode);
			expect(captured.dialect).toBe("sqlite");
			expect(captured.storage as unknown).toEqual({
				dialect: "sqlite",
				database,
				maxConnections: 2,
			});
			if (captured.storage.dialect !== "sqlite") throw new Error("dialect");
			expect(captured.storage.database as unknown).toBe(database);
			expect(captured.betterAuthTables).toBeUndefined();
			expect(captured.catalog).toEqual({
				resourceTypes: ["document"],
				descriptors: captured.descriptors as never,
			});
			expect("sharingSchema" in captured.catalog).toBe(false);
			expect(planned(captured).ledger.schema).toBeUndefined();
			expect(captured.inspection).toBeUndefined();
			expect(captured.onInternalError).toBeUndefined();
			expect(captured.sharingOptions).toBeUndefined();
		}
		const minimal = bound(at(sqOptions(), "storage.maxConnections", undefined, true));
		expect(minimal.storage as unknown).toEqual({ dialect: "sqlite", database });
		const named = bound(
			at(sqOptions(), "betterAuthTables", { user: "account", fields: { userName: "label" } }),
		);
		expect(named.tables.user).toBe("account");
		expect(named.tables.userName).toBe("label");
		expect(callbackCalls).toBe(0);
	});

	test("the most families and a null-prototype options object", () => {
		const types = Array.from({ length: MAX_BOUND_FAMILIES }, (_, index) => `t${index}`);
		const captured = bound(Object.assign(Object.create(null), sqOptions("single", types)));
		expect(captured.catalog.resourceTypes.length).toBe(64);
	});

	test("organization: omitted, explicit, or undefined discriminant reads nothing else", () => {
		const reads: (() => number)[] = [];
		const omitted = organizationOptions();
		reads.push(getter(omitted, "storage", omitted.storage));
		expect(captureTenancyOptions(omitted)).toEqual({ mode: "organization" });
		const explicit: Options = { ...organizationOptions(), tenancy: { mode: "organization" } };
		reads.push(getter(explicit, "definition", explicit.definition));
		expect(captureTenancyOptions(explicit)).toEqual({ mode: "organization" });
		expect(captureTenancyOptions({ ...organizationOptions(), tenancy: undefined })).toEqual({
			mode: "organization",
		});
		expect(Object.isFrozen(captureTenancyOptions(omitted))).toBe(true);
		// A class-instance options object: the legacy factory's concern, not the discriminant's.
		class Legacy {
			readonly storage = organizationOptions().storage;
		}
		expect(captureTenancyOptions(new Legacy())).toEqual({ mode: "organization" });
		for (const read of reads) expect(read()).toBe(0);
	});
});

describe("tenancy-options: refusals before reflection", () => {
	test("non-objects", () => {
		for (const value of [undefined, null, 1, "options"])
			refuses(() => captureTenancyOptions(value), /options are required/);
	});

	test("a top-level, prototype-chain or nested Proxy runs no trap", () => {
		const top = trapped(pgOptions());
		refuses(() => captureTenancyOptions(top.proxy), /options must not be a Proxy/);
		expect(top.traps()).toBe(0);
		const parent = trapped({ tenancy: { mode: "single" } });
		refuses(() => captureTenancyOptions(Object.create(parent.proxy)), /must not be a Proxy/);
		expect(parent.traps()).toBe(0);
		const revocable = Proxy.revocable(pgOptions(), {});
		revocable.revoke();
		refuses(() => captureTenancyOptions(revocable.proxy), /must not be a Proxy/);
		const paths = [
			"tenancy",
			"tenancy.user",
			"tenancy.user.eligibility",
			"storage",
			"storage.pool",
			"storage.executor",
			"betterAuthTables",
			"betterAuthTables.fields",
			"definition",
			"definition.policy",
			"definition.resources",
			"definition.resources.document",
			"definition.resources.document.memberRoles",
			"descriptors",
			"descriptors.document",
			"descriptors.document.table",
			"descriptors.document.resourceFromRow",
			"descriptors.document.resourceColumns",
			"invitationTokens",
			"listingCursorKey",
			"listingCursorKey.0",
			"inspection",
			"inspection.limiter",
			"sharingOptions",
			"sharingOptions.clock",
			"ledger",
			"catalog",
			"onInternalError",
		];
		for (const path of paths) {
			const options = pgOptions();
			const keys = path.split(".");
			let parentObject: Options = options;
			for (const key of keys.slice(0, -1)) parentObject = parentObject[key] as Options;
			const last = keys[keys.length - 1] as string;
			const target = parentObject[last] as object;
			const nested = trapped(target);
			parentObject[last] = nested.proxy;
			refuses(() => captureTenancyOptions(options), /must not be a Proxy/);
			expect({ path, traps: nested.traps() }).toEqual({ path, traps: 0 });
		}
		for (const path of ["tenancy.membership", "tenancy.membership.eligibility"]) {
			const options = pgOptions("membership-table");
			const keys = path.split(".");
			let parentObject: Options = options;
			for (const key of keys.slice(0, -1)) parentObject = parentObject[key] as Options;
			const last = keys[keys.length - 1] as string;
			const nested = trapped(parentObject[last] as object);
			parentObject[last] = nested.proxy;
			refuses(() => captureTenancyOptions(options), /must not be a Proxy/);
			expect(nested.traps()).toBe(0);
		}
		const sqlite = sqOptions();
		const db = trapped({});
		(sqlite.storage as Options).database = db.proxy;
		refuses(() => captureTenancyOptions(sqlite), /storage\.database must not be a Proxy/);
		expect(db.traps()).toBe(0);
		const key = trapped(new Uint8Array(4));
		refuses(() => captureTenancyOptions(at(sqOptions(), "listingCursorKey", key.proxy)), /Proxy/);
		expect(key.traps()).toBe(0);
	});

	test("inherited, accessor and hidden discriminants are refused without a read", () => {
		refuses(
			() => captureTenancyOptions(Object.create({ tenancy: { mode: "single" } })),
			/options\.tenancy must be an own property/,
		);
		const options = pgOptions();
		const reads = getter(options, "tenancy", options.tenancy);
		refuses(() => captureTenancyOptions(options), /options\.tenancy must be a data property/);
		expect(reads()).toBe(0);
		refuses(
			() =>
				captureTenancyOptions(
					Object.defineProperty(pgOptions(), "tenancy", {
						enumerable: false,
						value: tenancy("postgres", "single"),
					}),
				),
			/options\.tenancy must be enumerable/,
		);
		const accessorMode = pgOptions();
		const modeReads = getter(accessorMode.tenancy as Options, "mode", "single");
		refuses(() => captureTenancyOptions(accessorMode), /tenancy\.mode must be a data property/);
		expect(modeReads()).toBe(0);
		refuses(
			() => captureTenancyOptions({ tenancy: Object.create({ mode: "single" }) }),
			/tenancy must be a plain object/,
		);
	});

	test("null, malformed, unknown and incomplete modes", () => {
		refuses(() => captureTenancyOptions({ tenancy: null }), /options\.tenancy must not be null/);
		for (const value of ["single", 1, [], () => {}])
			refuses(() => captureTenancyOptions({ tenancy: value }), /tenancy must be a plain object/);
		for (const mode of [undefined, null, "", "Single", "teams", "organisation", 1])
			refuses(() => captureTenancyOptions({ tenancy: { mode } }), /tenancy\.mode must be/);
		refuses(() => captureTenancyOptions({ tenancy: {} }), /tenancy\.mode must be/);
		refuses(
			() => captureTenancyOptions({ tenancy: { mode: "organization", tenantId: "x" } }),
			/an organization tenancy has only its mode/,
		);
		refuses(
			() => captureTenancyOptions({ tenancy: { mode: "single", resolver: () => "t" } }),
			/tenancy\.resolver is not a known option/,
		);
		refuses(
			() => captureTenancyOptions({ tenancy: { mode: "single", [Symbol("x")]: 1 } }),
			/tenancy must have only string keys/,
		);
		refuses(
			() =>
				captureTenancyOptions(
					at(pgOptions(), "tenancy.membership", tenancy("postgres", "membership-table").membership),
				),
			/tenancy\.membership is not used in single mode/,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions("membership-table"), "tenancy.tenantId", "acme")),
			/tenancy\.tenantId is not used in membership-table mode/,
		);
		refuses(
			() =>
				captureTenancyOptions(
					at(pgOptions("membership-table"), "tenancy.membership", undefined, true),
				),
			/tenancy\.membership is required/,
		);
		// Field validation is the real captureBinding's, over the derived input.
		refuses(() => planned(bound(at(pgOptions(), "tenancy.tenantId", ""))), /tenantId/);
		refuses(
			() =>
				planned(bound(at(pgOptions("membership-table"), "tenancy.membership.table", "bad name"))),
			/SQL identifier/,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "tenancy.user.eligibility.extra", 1)),
			/tenancy\.user\.eligibility\.extra is not a known option/,
		);
	});

	test("orphaned binding fields and mixed arms on the organization arm", () => {
		for (const key of ["deploymentId", "ledger", "catalog"]) {
			refuses(
				() => captureTenancyOptions({ ...organizationOptions(), [key]: {} }),
				new RegExp(`options\\.${key} needs a bound tenancy mode`),
			);
			refuses(
				() =>
					captureTenancyOptions({
						...organizationOptions(),
						tenancy: { mode: "organization" },
						[key]: undefined,
					}),
				/needs a bound tenancy mode/,
			);
			refuses(
				() => captureTenancyOptions(Object.create({ [key]: "x" })),
				/needs a bound tenancy mode/,
			);
			// An accessor for an orphaned field is refused without being read.
			const options = organizationOptions();
			const reads = getter(options, key, "x");
			refuses(() => captureTenancyOptions(options), /needs a bound tenancy mode/);
			expect(reads()).toBe(0);
		}
	});

	test("organization-only and retired fields in bound modes", () => {
		const cases: [string, unknown, RegExp][] = [
			["teams", { enabled: true }, /Teams are not available/],
			["delegated", { operations: ["check"] }, /delegated operations are not available/],
			["mapWorkspaceAssignments", () => [], /workspace role mapping is not available/],
			["memberRemoval", "retain", /memberRemoval \(either value\)/],
			["memberRemoval", "revoke", /memberRemoval \(either value\)/],
			["families", ["document"], /families option is retired/],
		];
		for (const [key, value, message] of cases) {
			refuses(() => captureTenancyOptions({ ...pgOptions(), [key]: value }), message);
			refuses(
				() => captureTenancyOptions({ ...sqOptions("membership-table"), [key]: value }),
				message,
			);
			// Even undefined: an explicit removal option is conflicting presence.
			refuses(() => captureTenancyOptions({ ...sqOptions(), [key]: undefined }), message);
		}
		refuses(
			() => captureTenancyOptions({ ...pgOptions(), extra: 1 }),
			/options\.extra is not a known option/,
		);
		refuses(
			() => captureTenancyOptions({ ...pgOptions(), [Symbol("s")]: 1 }),
			/options must have only string keys/,
		);
		refuses(
			() =>
				captureTenancyOptions(
					Object.defineProperty(pgOptions(), "maxBodyBytes", { enumerable: false, value: 1 }),
				),
			/options\.maxBodyBytes must be enumerable/,
		);
		const accessor = pgOptions();
		const reads = getter(accessor, "storage", accessor.storage);
		refuses(() => captureTenancyOptions(accessor), /options\.storage must be a data property/);
		expect(reads()).toBe(0);
		class Options_ {
			readonly tenancy = tenancy("postgres", "single");
		}
		refuses(() => captureTenancyOptions(new Options_()), /options must be a plain object/);
	});

	test("storage: policyStore, ORM bindings, dialect and driver objects", () => {
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "storage.policyStore", {})),
			/policy store is not available/,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "storage.policyStore", undefined)),
			/policy store/,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "storage.authBinding", {})),
			/ORM bindings/,
		);
		for (const dialect of [undefined, "mysql", "POSTGRES"])
			refuses(
				() => captureTenancyOptions(at(pgOptions(), "storage.dialect", dialect)),
				/storage\.dialect must be/,
			);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "storage", undefined)),
			/storage must be a plain object/,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "storage.pool", undefined)),
			/storage\.pool must be an object/,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "storage.executor", "x")),
			/storage\.executor must be an object/,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "storage.database", database)),
			/SQLite only/,
		);
		refuses(() => captureTenancyOptions(at(sqOptions(), "storage.pool", pool)), /PostgreSQL only/);
		refuses(
			() => captureTenancyOptions(at(sqOptions(), "storage.database", null)),
			/storage\.database must be an object/,
		);
		for (const maxConnections of [0, 33, 1.5, "4"])
			refuses(
				() => captureTenancyOptions(at(sqOptions(), "storage.maxConnections", maxConnections)),
				/maxConnections/,
			);
		const storage = pgOptions();
		const reads = getter(storage.storage as Options, "pool", pool);
		refuses(() => captureTenancyOptions(storage), /storage\.pool must be a data property/);
		expect(reads()).toBe(0);
	});

	test("SQLite schemas and catalog, PostgreSQL schemas", () => {
		refuses(
			() =>
				captureTenancyOptions(
					at(sqOptions("membership-table"), "tenancy.membership.schema", "org"),
				),
			/tenancy\.membership\.schema is PostgreSQL only/,
		);
		refuses(
			() => captureTenancyOptions(at(sqOptions(), "ledger.schema", "ledger")),
			/ledger\.schema is PostgreSQL only/,
		);
		refuses(
			() => captureTenancyOptions(at(sqOptions(), "betterAuthTables", { schema: "auth" })),
			/betterAuthTables\.schema is PostgreSQL only/,
		);
		refuses(
			() => captureTenancyOptions(at(sqOptions(), "catalog", { sharingSchema: "rolebook" })),
			/catalog\.sharingSchema is PostgreSQL only/,
		);
		refuses(
			() => captureTenancyOptions(at(sqOptions(), "catalog", undefined, true)),
			/catalog is required/,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "catalog", {})),
			/catalog\.sharingSchema is required/,
		);
		refuses(
			() => planned(bound(at(pgOptions(), "catalog.sharingSchema", "Bad-Schema"))),
			/sharingSchema|schema/i,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "betterAuthTables", undefined, true)),
			/betterAuthTables\.schema is required/,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "betterAuthTables.schema", undefined, true)),
			/betterAuthTables\.schema is required/,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "betterAuthTables.user", "bad name")),
			/betterAuthTables\.user/,
		);
	});

	test("caller-planned catalogs: duplicate lists, descriptor maps, envelopes", () => {
		for (const key of ["resourceTypes", "descriptors", "families", "expectedCatalog", "plan"]) {
			refuses(
				() => captureTenancyOptions(at(pgOptions(), `catalog.${key}`, ["document"])),
				/derive from the kit/,
			);
			refuses(
				() => captureTenancyOptions(at(sqOptions(), `catalog.${key}`, {})),
				/derive from the kit/,
			);
		}
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "catalog.other", 1)),
			/catalog\.other is not a known option/,
		);
	});

	test("organization member and team tables in bound modes", () => {
		for (const key of ["member", "team", "teamMember"])
			refuses(
				() => captureTenancyOptions(at(pgOptions(), `betterAuthTables.${key}`, "member")),
				/organization member and team tables/,
			);
		for (const key of ["memberId", "memberOrganizationId", "memberUserId", "memberRole"])
			refuses(
				() => captureTenancyOptions(at(pgOptions(), `betterAuthTables.fields.${key}`, "x")),
				/organization member fields/,
			);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "betterAuthTables.fields.other", "x")),
			/fields\.other is not a known option/,
		);
	});

	test("definition, resources and descriptors must agree exactly", () => {
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "definition.resources", {})),
			/1 to 64 resource types/,
		);
		const many = Array.from({ length: 65 }, (_, index) => `t${index}`);
		refuses(() => captureTenancyOptions(sqOptions("single", many)), /1 to 64 resource types/);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "descriptors.extra", pgDescriptor("extra"))),
			/descriptors\.extra has no resource/,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "descriptors.folder", undefined, true)),
			/descriptors\.folder is required/,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "descriptors.folder.resourceType", "document")),
			/descriptors\.folder\.resourceType must be "folder"/,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "descriptors", undefined)),
			/descriptors must be a plain object/,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "descriptors.document.unknown", 1)),
			/descriptors\.document\.unknown is not a known option/,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "descriptors.document.resourceFromRow", "x")),
			/must be a function/,
		);
		refuses(
			() =>
				captureTenancyOptions(
					at(pgOptions(), "descriptors.document.table", sparse(["app", "x"], 1)),
				),
			/dense array/,
		);
		refuses(
			() =>
				captureTenancyOptions(
					at(
						pgOptions(),
						"descriptors.document.table",
						Object.assign(["app", "docs"], { extra: 1 }),
					),
				),
			/dense array without extra keys/,
		);
		refuses(
			() =>
				captureTenancyOptions(at(pgOptions(), "descriptors.document.resourceColumns", () => {})),
			/must not be a function/,
		);
		refuses(
			() =>
				captureTenancyOptions(
					at(pgOptions(), "descriptors.document.hierarchyControl", { schema: Symbol("s") }),
				),
			/structural data/,
		);
		refuses(
			() =>
				captureTenancyOptions(
					at(pgOptions(), "descriptors.document.hierarchyControl", { schema: 1n }),
				),
			/structural data/,
		);
		// Distinct storage families and the other planner checks are the real planner's.
		refuses(
			() => planned(bound(at(pgOptions(), "descriptors.folder.sharingTablePrefix", "document"))),
			/./,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "definition.resources.document.adapter", {})),
			/the kit builds every storage adapter/,
		);
		refuses(
			() =>
				captureTenancyOptions(
					at(pgOptions(), "definition.resources.document.inheritance", "ancestors"),
				),
			/inherited access is not available/,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "definition.resources.document.unknown", 1)),
			/is not a known option/,
		);
		refuses(
			() =>
				captureTenancyOptions(
					at(pgOptions(), "definition.resources.document.memberRoles", Object.create({ a: "a" })),
				),
			/plain object/,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "definition.extra", 1)),
			/definition\.extra is not a known option/,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "definition.policy", undefined)),
			/definition\.policy must be an object/,
		);
		let deep: unknown = "leaf";
		for (let level = 0; level < 12; level++) deep = { next: deep };
		refuses(
			() =>
				captureTenancyOptions(at(pgOptions(), "definition.resources.document.memberRoles", deep)),
			/nested too deeply/,
		);
	});

	test("common fields", () => {
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "deploymentId", undefined, true)),
			/deploymentId is required/,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "deploymentId", "")),
			/deploymentId must be a non-empty, well-formed string of at most 128/,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "ledger", undefined, true)),
			/ledger is required/,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "ledger.extra", "x")),
			/ledger\.extra is not a known option/,
		);
		refuses(
			() => planned(bound(at(pgOptions(), "ledger.bindings", "rb_family"))),
			/three distinct relations/,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "invitationTokens", undefined)),
			/invitationTokens must be an object/,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "listingCursorKey", undefined, true)),
			/listingCursorKey is required/,
		);
		for (const key of ["", 1, [], [""], sparse(["a", "b"], 1)])
			refuses(
				() => captureTenancyOptions(at(pgOptions(), "listingCursorKey", key)),
				/listingCursorKey/,
			);
		const detached = new Uint8Array(new ArrayBuffer(4));
		structuredClone(detached.buffer, { transfer: [detached.buffer] });
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "listingCursorKey", detached)),
			/listingCursorKey/,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "inspection.extra", {})),
			/inspection\.extra/,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "maxBodyBytes", "1")),
			/maxBodyBytes must be an integer from 1 to 1048576/,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "onInternalError", {})),
			/onInternalError must be a function/,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "sharingOptions.graph", {})),
			/sharingOptions\.graph is not a known option/,
		);
	});
});

describe("tenancy-options: capture is immutable and once", () => {
	test("mutating the caller's objects after capture changes nothing", () => {
		const options = pgOptions("membership-table");
		const captured = bound(options);
		const key = (options.listingCursorKey as Uint8Array[])[0] as Uint8Array;
		key[0] = 99;
		(options.listingCursorKey as unknown[]).push("third");
		((options.descriptors as Options).document as Options).idColumn = "other";
		(((options.descriptors as Options).document as Options).table as string[])[1] = "other";
		(((options.definition as Options).resources as Options).document as Options).ownershipRole =
			"x";
		(((options.tenancy as Options).membership as Options).table as unknown) = "other";
		(options.ledger as Options).deployment = "other";
		(options.catalog as Options).sharingSchema = "other";
		((options.betterAuthTables as Options).fields as Options).userId = "other";
		(options.sharingOptions as Options).mutationRetries = 9;
		expect((captured.listingCursorKey as Uint8Array[])[0]?.[0]).toBe(1);
		expect((captured.listingCursorKey as unknown[]).length).toBe(2);
		// Each read is a fresh copy: changing what one read returned changes nothing captured.
		const read = captured.listingCursorKey as Uint8Array[];
		expect(Object.isFrozen(read)).toBe(true);
		(read[0] as Uint8Array)[0] = 77;
		expect(captured.listingCursorKey).not.toBe(read);
		expect((captured.listingCursorKey as Uint8Array[])[0]).toEqual(keyBytes());
		const single = bound(at(pgOptions(), "listingCursorKey", keyBytes()));
		(single.listingCursorKey as Uint8Array)[0] = 77;
		expect(single.listingCursorKey).toEqual(keyBytes());
		expect(captured.descriptors.document?.idColumn).toBe("id");
		expect(captured.descriptors.document?.table).toEqual(["app", "documents"]);
		expect((captured.definition.resources.document as Options).ownershipRole).toBe("owner");
		expect((captured.tenancy.membership as Options).table).toBe("membership");
		expect(captured.ledger.deployment).toBe("rb_deployment");
		expect(captured.catalog.sharingSchema).toBe("rolebook");
		expect(captured.tables.userId).toBe("id");
		expect(captured.sharingOptions?.mutationRetries).toBe(2);
	});

	test("inspection requires both callable hooks and refuses unsafe lookup without reads", () => {
		const audit = { append() {} };
		const limiter = { acquire() {} };
		const reject = (inspection: unknown) =>
			refuses(() => captureTenancyOptions({ ...pgOptions(), inspection }), /inspection/);
		reject({ audit: {}, limiter: {} });
		reject({ audit: { record() {} }, limiter: { take() {} } });
		reject({ audit });
		reject({ limiter });
		reject({ audit, limiter, extra: true });
		for (const [key, method] of [
			["audit", "append"],
			["limiter", "acquire"],
		] as const) {
			const check = (holder: unknown) => reject({ audit, limiter, [key]: holder });
			for (const value of [null, undefined, 0, "hook", true, {}, { [method]: 1 }]) check(value);
			const accessor = {};
			const reads = getter(accessor, method, () => {});
			check(accessor);
			check(Object.create(accessor));
			expect(reads()).toBe(0);
			const holder = trapped({});
			const fn = trapped(() => {});
			class Hook {
				[method]() {}
			}
			for (const base of [
				accessor,
				{ [method]: method === "append" ? 123 : "x" },
				{ [method]: fn.proxy },
			]) {
				const override = Object.setPrototypeOf({ [method]() {} }, base);
				check(override);
				check(Object.create(override));
			}
			expect(reads()).toBe(0);
			const prototype = trapped(Hook.prototype);
			check(holder.proxy);
			check({ [method]: fn.proxy });
			check(Object.setPrototypeOf(new Hook(), prototype.proxy));
			const mid = Object.setPrototypeOf({ [method]() {} }, prototype.proxy);
			check(mid);
			check(Object.create(mid));
			expect([holder.traps(), fn.traps(), prototype.traps()]).toEqual([0, 0, 0]);
			let deep = { [method]: () => {} };
			for (let i = 0; i < 17; i++) deep = Object.create(deep);
			check(deep);
			check(Object.setPrototypeOf({ [method]() {} }, deep));
		}
	});

	test("Sharing receives fixed inspection methods with their original receivers and arguments", async () => {
		const calls: unknown[][] = [];
		class Hooks {
			async append(...args: unknown[]) {
				calls.push([this, ...args]);
			}
			async acquire(...args: unknown[]) {
				calls.push([this, ...args]);
				return { allowed: false as const };
			}
		}
		const own = { append: Hooks.prototype.append, acquire: Hooks.prototype.acquire };
		const base = {
			append() {
				throw new Error("shadowed append");
			},
			acquire() {
				throw new Error("shadowed acquire");
			},
		};
		Object.setPrototypeOf(own, base);
		Object.setPrototypeOf(Hooks.prototype, base);
		const instance = new Hooks();
		for (const [receiver, source] of [
			[own, own],
			[instance, Hooks.prototype],
		] as const) {
			const captured = bound({
				...pgOptions(),
				inspection: { audit: receiver, limiter: receiver },
			});
			const state = captureInspectionOptions(captured);
			if (!state) throw new Error("expected inspection hooks");
			source.append = async () => {
				throw new Error("replaced append");
			};
			source.acquire = async () => {
				throw new Error("replaced acquire");
			};
			const event = {};
			const options = { signal: new AbortController().signal };
			const input = {};
			await Reflect.apply(state.audit.call, state.audit.receiver, [event, options]);
			expect(await Reflect.apply(state.limiter.call, state.limiter.receiver, [input])).toEqual({
				allowed: false,
			});
			const [append, acquire] = calls.splice(0);
			expect(append?.[0]).toBe(receiver);
			expect(append?.[1]).toBe(event);
			expect(append?.[2]).toBe(options);
			expect(acquire?.[0]).toBe(receiver);
			expect(acquire?.[1]).toBe(input);
		}
	});

	test("every captured structure is deeply frozen; opaque objects are kept, not frozen", () => {
		const options = pgOptions("membership-table");
		const captured = bound(options);
		const seen = new Set<object>();
		const opaque = new Set<unknown>([
			pool,
			executor,
			resourceFromRow,
			resourceVersion,
			captured.onInternalError,
		]);
		const walk = (value: unknown, path: string) => {
			if (typeof value !== "object" || value === null || seen.has(value) || opaque.has(value))
				return;
			seen.add(value);
			if (!ArrayBuffer.isView(value))
				expect({ path, frozen: Object.isFrozen(value) }).toEqual({ path, frozen: true });
			for (const key of Object.keys(value)) walk((value as Options)[key], `${path}.${key}`);
		};
		walk(captured, "captured");
		expect(seen.size).toBeGreaterThan(20);
		expect(Object.isFrozen((options.inspection as Options).audit)).toBe(false);
	});

	test("a getter anywhere on bound data is refused unread", () => {
		const paths = [
			"storage.executor",
			"betterAuthTables.user",
			"betterAuthTables.fields.userId",
			"definition.policy",
			"definition.resources.document",
			"definition.resources.document.memberRoles.editor",
			"descriptors.document",
			"descriptors.document.resourceFromRow",
			"tenancy.tenantId",
			"tenancy.user.incarnation",
			"ledger.deployment",
			"catalog.sharingSchema",
			"sharingOptions.clock",
			"inspection.audit",
		];
		for (const path of paths) {
			const options = pgOptions();
			const keys = path.split(".");
			let target: Options = options;
			for (const key of keys.slice(0, -1)) target = target[key] as Options;
			const last = keys[keys.length - 1] as string;
			const reads = getter(target, last, target[last]);
			refuses(() => captureTenancyOptions(options), /must be a data property/);
			expect({ path, reads: reads() }).toEqual({ path, reads: 0 });
		}
		const array = pgOptions();
		const table = ["app", "documents"];
		let reads = 0;
		Object.defineProperty(table, 1, {
			enumerable: true,
			get: () => {
				reads++;
				return "documents";
			},
		});
		at(array, "descriptors.document.table", table);
		refuses(
			() => captureTenancyOptions(array),
			/descriptors\.document\.table\.1 must be a data property/,
		);
		expect(reads).toBe(0);
	});

	test("descriptor callbacks are never invoked", () => {
		callbackCalls = 0;
		bound(pgOptions("membership-table"));
		bound(sqOptions("membership-table"));
		expect(callbackCalls).toBe(0);
	});

	test("the derived verifier input plans exactly like an independently built one", () => {
		const options = pgOptions("membership-table");
		const captured = bound(options);
		expect(captured.verifier.context.dialect).toBe("postgres");
		expect(captured.verifier.context.tables).toEqual(
			resolveTables({
				schema: "auth",
				user: "users",
				fields: { userId: "id", userEmail: "email" },
			}),
		);
		expect(captured.verifier.options.catalog).toBe(captured.catalog);
		expect(captured.verifier.options.tenancy).toBe(captured.tenancy);
		const direct = captureBinding(
			{
				tenancy: tenancy("postgres", "membership-table"),
				deploymentId: "deployment-1",
				ledger: { ...LEDGER, schema: "ledger" },
				catalog: {
					resourceTypes: ["document", "folder"],
					descriptors: { document: pgDescriptor("document"), folder: pgDescriptor("folder") },
					sharingSchema: "rolebook",
				},
			},
			{ tables: captured.verifier.context.tables, dialect: "postgres" },
		);
		const plan = planned(captured);
		expect(plan.expectedCatalog).toBe(direct.expectedCatalog);
		expect(plan.expectedSource).toBe(direct.expectedSource);
		expect(plan.deploymentId).toBe("deployment-1");
		expect(callbackCalls).toBe(0);
	});

	test("no membership module is loaded at runtime; only type edges name them", () => {
		const source = readFileSync(OPTIONS, "utf8");
		const runtime = specifiers(withoutTypeImports(source));
		expect(runtime.sort()).toEqual([
			"./errors.js",
			"./tables.js",
			"./tenancy-wire.js",
			"node:buffer",
			"node:crypto",
			"node:util/types",
		]);
		expect(specifiers(source).filter((specifier) => specifier.includes("membership-"))).toEqual([
			"./membership-binding.js",
		]);
		// Sharing's protector, clock and id types are named for types only, never loaded.
		expect(specifiers(source)).toContain("@rolebook/sharing");
		expect(runtime).not.toContain("@rolebook/sharing");
		const { files } = closure(OPTIONS, true);
		expect([...files].map((file) => file.slice(SRC.length + 1)).sort()).toEqual([
			"errors.ts",
			"tables.ts",
			"tenancy-options.ts",
			"tenancy-wire.ts",
		]);
	});
});

describe("assertOrganizationOnlyOptions", () => {
	test("admits the organization arm and leaves non-objects to the factory", () => {
		for (const value of [undefined, null, 1, "x"])
			expect(() => assertOrganizationOnlyOptions(value)).not.toThrow();
		expect(() => assertOrganizationOnlyOptions(organizationOptions())).not.toThrow();
		expect(() =>
			assertOrganizationOnlyOptions({
				...organizationOptions(),
				tenancy: { mode: "organization" },
			}),
		).not.toThrow();
		expect(() =>
			assertOrganizationOnlyOptions({ ...organizationOptions(), tenancy: undefined }),
		).not.toThrow();
		// Organization fields are not its concern; a getter elsewhere is not read.
		const options = organizationOptions();
		const reads = getter(options, "storage", options.storage);
		assertOrganizationOnlyOptions(options);
		expect(reads()).toBe(0);
	});

	test("refuses bound options passed through a cast", () => {
		for (const options of [
			pgOptions(),
			pgOptions("membership-table"),
			sqOptions(),
			sqOptions("membership-table"),
		])
			refuses(
				() => assertOrganizationOnlyOptions(options),
				/is not available through this entry point/,
			);
		refuses(
			() => assertOrganizationOnlyOptions({ tenancy: { mode: "single" } }),
			/"single" is not available/,
		);
		for (const key of ["deploymentId", "ledger", "catalog"])
			refuses(
				() => assertOrganizationOnlyOptions({ ...organizationOptions(), [key]: "x" }),
				/needs a bound tenancy mode/,
			);
		refuses(() => assertOrganizationOnlyOptions({ tenancy: null }), /must not be null/);
		refuses(
			() => assertOrganizationOnlyOptions({ tenancy: { mode: "unknown" } }),
			/tenancy\.mode must be/,
		);
		refuses(
			() => assertOrganizationOnlyOptions({ tenancy: { mode: "organization", tenantId: "t" } }),
			/only its mode/,
		);
		refuses(
			() => assertOrganizationOnlyOptions(Object.create({ tenancy: { mode: "single" } })),
			/own property/,
		);
		const accessor = organizationOptions();
		const reads = getter(accessor, "tenancy", { mode: "organization" });
		refuses(() => assertOrganizationOnlyOptions(accessor), /must be a data property/);
		expect(reads()).toBe(0);
	});

	test("answers checked for everything it reads and refuses mixed families", () => {
		expect(assertOrganizationOnlyOptions(organizationOptions())).toBe("checked");
		expect(assertOrganizationOnlyOptions(undefined)).toBe("checked");
		const mixed = {
			...organizationOptions(),
			tenancy: { mode: "organization" },
			families: ["document"],
		};
		refuses(
			() => assertOrganizationOnlyOptions(mixed),
			/options\.families: the top-level families option is retired/,
		);
		refuses(
			() => captureTenancyOptions(mixed),
			/options\.families: the top-level families option is retired/,
		);
		refuses(() => assertOrganizationOnlySnapshot(mixed), /families option is retired/);
		// Without an explicit tenancy the legacy factory owns every other field.
		expect(
			assertOrganizationOnlyOptions({ ...organizationOptions(), families: ["document"] }),
		).toBe("checked");
	});

	test("refuses a Proxy on the prototype chain or as the discriminant, running no trap", () => {
		const chain = trapped({});
		refuses(() => assertOrganizationOnlyOptions(Object.create(chain.proxy)), /must not be a Proxy/);
		const discriminant = trapped({ mode: "organization" });
		refuses(
			() => assertOrganizationOnlyOptions({ tenancy: discriminant.proxy }),
			/tenancy must not be a Proxy/,
		);
		expect(chain.traps() + discriminant.traps()).toBe(0);
	});

	test("defers a top-level Proxy unread, so the legacy capture's exact reads and causes stand", () => {
		// The legacy organization Proxy the PostgreSQL factory tests count: no trap runs here.
		const top = trapped(organizationOptions());
		expect(assertOrganizationOnlyOptions(top.proxy)).toBe("deferred");
		const callable = trapped(() => {});
		expect(assertOrganizationOnlyOptions(callable.proxy)).toBe("deferred");
		const revocable = Proxy.revocable(organizationOptions(), {});
		revocable.revoke();
		expect(assertOrganizationOnlyOptions(revocable.proxy)).toBe("deferred");
		expect(top.traps() + callable.traps()).toBe(0);
		// A throwing trap is never reached, so its error stays the factory capture's cause.
		const throwing = new Proxy(organizationOptions(), {
			getOwnPropertyDescriptor: () => {
				throw new Error("trap");
			},
			ownKeys: () => {
				throw new Error("trap");
			},
		});
		expect(assertOrganizationOnlyOptions(throwing)).toBe("deferred");
	});

	test("the snapshot guard reads only the factory's own-data copy", () => {
		/** The factory's single descriptor pass (captureOwnData): one listing, one read per key. */
		const snapshot = (options: object) => {
			const copy: Record<string, unknown> = Object.create(null);
			for (const key of Reflect.ownKeys(options)) {
				const descriptor = Object.getOwnPropertyDescriptor(options, key) as PropertyDescriptor;
				copy[key as string] = descriptor.value;
			}
			return Object.freeze(copy);
		};
		const counting = (target: Options) => {
			const reads = new Map<PropertyKey, number>();
			let listings = 0;
			const proxy = new Proxy(target, {
				getOwnPropertyDescriptor(object, key) {
					reads.set(key, (reads.get(key) ?? 0) + 1);
					return Reflect.getOwnPropertyDescriptor(object, key);
				},
				ownKeys(object) {
					listings++;
					return Reflect.ownKeys(object);
				},
				get() {
					throw new Error("a get trap ran");
				},
				has() {
					throw new Error("a has trap ran");
				},
				getPrototypeOf() {
					throw new Error("a getPrototypeOf trap ran");
				},
			});
			return { proxy, reads, listings: () => listings };
		};
		// A legacy organization Proxy: deferred, then admitted from its copy, with exactly the
		// factory's reads (one listing, one descriptor per key) and nothing more.
		const legacy = counting(organizationOptions());
		expect(assertOrganizationOnlyOptions(legacy.proxy)).toBe("deferred");
		const copy = snapshot(legacy.proxy);
		assertOrganizationOnlySnapshot(copy);
		expect(legacy.listings()).toBe(1);
		expect(Object.fromEntries(legacy.reads)).toEqual(
			Object.fromEntries(Object.keys(organizationOptions()).map((key) => [key, 1])),
		);
		assertOrganizationOnlySnapshot(
			snapshot({ ...organizationOptions(), tenancy: { mode: "organization" } }),
		);
		// A proxied bound configuration is deferred, then refused from its copy.
		for (const options of [pgOptions(), sqOptions("membership-table")]) {
			const bound = counting(options);
			expect(assertOrganizationOnlyOptions(bound.proxy)).toBe("deferred");
			const boundCopy = snapshot(bound.proxy);
			refuses(
				() => assertOrganizationOnlySnapshot(boundCopy),
				/is not available through this entry point/,
			);
			expect(bound.listings()).toBe(1);
		}
		for (const key of ["deploymentId", "ledger", "catalog"]) {
			const orphan = counting({ ...organizationOptions(), [key]: "x" });
			expect(assertOrganizationOnlyOptions(orphan.proxy)).toBe("deferred");
			refuses(
				() => assertOrganizationOnlySnapshot(snapshot(orphan.proxy)),
				/needs a bound tenancy mode/,
			);
		}
		const discriminant = trapped({ mode: "organization" });
		refuses(
			() => assertOrganizationOnlySnapshot(snapshot({ tenancy: discriminant.proxy })),
			/tenancy must not be a Proxy/,
		);
		expect(discriminant.traps()).toBe(0);
		refuses(
			() => assertOrganizationOnlySnapshot(snapshot({ tenancy: { mode: "x" } })),
			/tenancy\.mode/,
		);
		refuses(() => assertOrganizationOnlySnapshot(trapped({}).proxy), /options must not be a Proxy/);
		for (const value of [undefined, null, 1])
			refuses(() => assertOrganizationOnlySnapshot(value), /options are required/);
	});
});

describe("tenancy-options: round-2 capture regressions", () => {
	test("the policy is deeply copied and frozen: mutating the caller's rule changes nothing", () => {
		const options = pgOptions();
		const given = (options.definition as Options).policy as ReturnType<typeof rawPolicy>;
		const captured = bound(options);
		const rule = (captured.definition.policy as ReturnType<typeof rawPolicy>).roles.editor.rules[1];
		expect(rule?.effect).toBe("allow");
		(given.roles.editor.rules[1] as { effect: string }).effect = "deny";
		given.roles.editor.rules.push({ effect: "allow", permission: "document:read" });
		(given.resources.document.actions as string[])[0] = "other";
		expect(rule?.effect).toBe("allow");
		expect(
			(captured.definition.policy as ReturnType<typeof rawPolicy>).roles.editor.rules.length,
		).toBe(2);
		expect(
			(captured.definition.policy as ReturnType<typeof rawPolicy>).resources.document.actions[0],
		).toBe("read");
		const walk = (value: unknown) => {
			if (typeof value !== "object" || value === null) return;
			expect(Object.isFrozen(value)).toBe(true);
			for (const key of Object.keys(value)) walk((value as Options)[key]);
		};
		walk(captured.definition.policy);
		// A policy already canonicalized by definePolicy is captured to the same canonical policy.
		const canonical = definePolicy(rawPolicy() as never);
		const again = bound(at(pgOptions(), "definition.policy", canonical));
		expect(JSON.stringify(definePolicy(again.definition.policy as never))).toBe(
			JSON.stringify(canonical),
		);
	});

	test("nested proxies, getters, symbol keys and holes in the policy and token protector are refused unread", () => {
		const nested = [
			"definition.policy.roles",
			"definition.policy.roles.editor.rules",
			"definition.policy.roles.editor.rules.0",
			"definition.policy.resources.document.actions",
			"invitationTokens.issue",
			"invitationTokens.digest",
		];
		for (const path of nested) {
			const options = pgOptions();
			const keys = path.split(".");
			let parentObject: Options = options;
			for (const key of keys.slice(0, -1)) parentObject = parentObject[key] as Options;
			const last = keys[keys.length - 1] as string;
			const target = trapped(parentObject[last] as object);
			if (Object.isFrozen(parentObject)) {
				const thawed = { ...parentObject, [last]: target.proxy };
				at(options, keys.slice(0, -1).join("."), thawed);
			} else parentObject[last] = target.proxy;
			refuses(() => captureTenancyOptions(options), /must not be a Proxy/);
			expect({ path, traps: target.traps() }).toEqual({ path, traps: 0 });
			const revocable = Proxy.revocable(target.proxy as object, {});
			revocable.revoke();
			const revoked = pgOptions();
			at(revoked, keys.slice(0, -1).join("."), {
				...(keys.length > 1 ? parentObject : {}),
				[last]: revocable.proxy,
			});
			refuses(() => captureTenancyOptions(revoked), /must not be a Proxy/);
		}
		for (const path of ["definition.policy.roles.viewer", "definition.policy.version"]) {
			const options = pgOptions();
			const keys = path.split(".");
			let target: Options = options;
			for (const key of keys.slice(0, -1)) target = target[key] as Options;
			const last = keys[keys.length - 1] as string;
			const reads = getter(target, last, target[last]);
			refuses(() => captureTenancyOptions(options), /must be a data property/);
			expect({ path, reads: reads() }).toEqual({ path, reads: 0 });
		}
		const tokens = { ...invitationTokens };
		const tokenReads = getter(tokens, "issue", invitationTokens.issue);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "invitationTokens", tokens)),
			/invitationTokens\.issue must be a data property/,
		);
		expect(tokenReads()).toBe(0);
		refuses(
			() =>
				captureTenancyOptions(
					at(pgOptions(), "definition.policy.roles.viewer.rules", sparse([{ effect: "allow" }], 0)),
				),
			/dense array/,
		);
		refuses(
			() =>
				captureTenancyOptions(
					at(pgOptions(), "definition.policy.roles.viewer.extra", { [Symbol("s")]: 1 }),
				),
			/only string keys/,
		);
		refuses(
			() =>
				captureTenancyOptions(
					at(pgOptions(), "invitationTokens", { ...invitationTokens, [Symbol("s")]: 1 }),
				),
			/invitationTokens must have only string keys/,
		);
		refuses(
			() =>
				captureTenancyOptions(at(pgOptions(), "definition.policy.roles.viewer.when", () => true)),
			/must not be a function/,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "definition.policy", "policy")),
			/definition\.policy must be an object/,
		);
		for (const key of ["issue", "digest"])
			refuses(
				() =>
					captureTenancyOptions(
						at(pgOptions(), "invitationTokens", { ...invitationTokens, [key]: undefined }),
					),
				new RegExp(`invitationTokens\\.${key} must be a function`),
			);
		class Protector {
			issue() {
				return { secret: "s", digest: "d" };
			}
			digest() {
				return "d";
			}
		}
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "invitationTokens", new Protector())),
			/invitationTokens must be a plain object/,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "invitationTokens", null)),
			/invitationTokens must be an object/,
		);
	});

	test("protector results must have own string data fields and a string digest", () => {
		const proxy = trapped({ secret: "s", digest: "d" });
		const accessor = { digest: "d" };
		const reads = getter(accessor, "secret", "s");
		for (const result of [
			null,
			"token",
			proxy.proxy,
			accessor,
			Object.create({ secret: "s", digest: "d" }),
			{ secret: "s", digest: 1 },
		]) {
			const tokens = bound(
				at(pgOptions(), "invitationTokens", {
					issue: () => result,
					digest() {
						return this;
					},
				}),
			).invitationTokens;
			refuses(() => tokens.issue(), /invitationTokens\.issue/);
			refuses(() => tokens.digest("s"), /invitationTokens\.digest/);
		}
		expect(proxy.traps()).toBe(0);
		expect(reads()).toBe(0);
	});

	test("Sharing retains the validated methods and their original receivers", () => {
		const clock = {
			time: 42,
			now() {
				return new Date(this.time);
			},
		};
		const ids = {
			count: 0,
			next() {
				return String(++this.count);
			},
		};
		const captured = bound(at(pgOptions(), "sharingOptions", { clock, ids })).sharingOptions;
		const now = trapped(clock.now);
		const next = trapped(ids.next);
		clock.now = now.proxy;
		ids.next = next.proxy;
		expect(Object.isFrozen(captured?.clock)).toBe(true);
		expect(Object.isFrozen(captured?.ids)).toBe(true);
		expect(captured?.clock?.now()).toEqual(new Date(42));
		expect(captured?.ids?.next()).toBe("1");
		expect(ids.count).toBe(1);
		expect(now.traps() + next.traps()).toBe(0);
	});

	test("the token protector's key material and nested data are copied and private", () => {
		const key = new Uint8Array([1, 2, 3]);
		let calls = 0;
		const seen: { self: unknown; key: unknown }[] = [];
		const given = {
			key,
			meta: { labels: ["a"] },
			issue(this: { key: Uint8Array; meta: { labels: string[] } }) {
				calls++;
				seen.push({ self: this, key: this.key });
				return {
					secret: [...this.key].join("."),
					digest: this.meta.labels.join(","),
					bytes: this.key,
				};
			},
			digest(this: { key: Uint8Array }, secret: string) {
				calls++;
				return `${secret}:${[...this.key].join(".")}`;
			},
		};
		const captured = bound(at(pgOptions(), "invitationTokens", given));
		expect(calls).toBe(0);
		// Only the two methods are exposed, frozen: no key, no nested data, no other member.
		expect(Object.keys(captured.invitationTokens)).toEqual(["issue", "digest"]);
		expect(Reflect.ownKeys(captured.invitationTokens)).toEqual(["issue", "digest"]);
		expect(Object.isFrozen(captured.invitationTokens)).toBe(true);
		expect("key" in captured.invitationTokens || "meta" in captured.invitationTokens).toBe(false);
		expect(() => {
			(captured.invitationTokens as unknown as Options).key = new Uint8Array([7]);
		}).toThrow(TypeError);
		expect(() => {
			(captured.invitationTokens as unknown as Options).issue = () => ({});
		}).toThrow(TypeError);
		// Mutating the caller's buffer and data after capture changes nothing the protector reads.
		key[0] = 9;
		given.meta.labels.push("b");
		const issued = captured.invitationTokens.issue();
		expect(issued).toEqual({ secret: "1.2.3", digest: "a" });
		expect(Reflect.ownKeys(issued)).toEqual(["secret", "digest"]);
		expect(Object.isFrozen(issued)).toBe(true);
		expect(Reflect.set(issued, "secret", "changed")).toBe(false);
		expect(Reflect.set(issued, "bytes", key)).toBe(false);
		expect(captured.invitationTokens.digest("s")).toBe("s:1.2.3");
		expect(calls).toBe(2);
		// The protector runs over a private, frozen copy: never the caller's object or buffer.
		const [first] = seen;
		if (first === undefined) throw new Error("issue was not called");
		const self = first.self as Options;
		expect(self).not.toBe(given);
		expect(self).not.toBe(captured.invitationTokens);
		expect(first.key).not.toBe(key);
		expect(Object.isFrozen(self) && Object.isFrozen(self.meta)).toBe(true);
		// Methods are called with their own receiver, so a protector stays usable when detached.
		const { issue, digest } = captured.invitationTokens;
		expect(issue()).toEqual({ secret: "1.2.3", digest: "a" });
		expect(digest("t")).toBe("t:1.2.3");
		const detached = new Uint8Array(new ArrayBuffer(4));
		structuredClone(detached.buffer, { transfer: [detached.buffer] });
		refuses(
			() =>
				captureTenancyOptions(
					at(pgOptions(), "invitationTokens", { ...invitationTokens, key: detached }),
				),
			/invitationTokens\.key must not be a detached Uint8Array/,
		);
		// Key material is accepted only in the protector, never in other structural data.
		refuses(
			() =>
				captureTenancyOptions(
					at(pgOptions(), "descriptors.document.hierarchyControl", { key: new Uint8Array(1) }),
				),
			/plain object/,
		);
	});

	test("revoked, callable and plain proxies are INVALID_OPTIONS everywhere, never a raw TypeError", () => {
		const revoked = () => {
			const { proxy, revoke } = Proxy.revocable({}, {});
			revoke();
			return proxy;
		};
		const revokedFunction = () => {
			const { proxy, revoke } = Proxy.revocable(async () => {}, {});
			revoke();
			return proxy;
		};
		const cases: [string, () => unknown][] = [
			["descriptors.document.resourceColumns", revoked],
			["descriptors.document.table", revoked],
			["descriptors.document.hierarchyControl", revoked],
			["descriptors.document.resourceVersion", revokedFunction],
			["definition.resources.document.memberRoles", revoked],
			["definition.policy", revoked],
			["listingCursorKey", revoked],
			["listingCursorKey.1", revoked],
			["sharingOptions.mutationWait", () => new Proxy(async () => {}, {})],
			["sharingOptions.mutationWait", revokedFunction],
			["sharingOptions.ids", revoked],
			["sharingOptions.clock", () => new Proxy({ now: () => new Date(0) }, {})],
			["onInternalError", () => new Proxy(() => {}, {})],
			["inspection.audit", revoked],
			["tenancy.user.eligibility", revoked],
			["tenancy.user.eligibility.equals", revoked],
			["ledger.deployment", revoked],
			["ledger.schema", revoked],
			["deploymentId", revoked],
			["tenancy.tenantId", revoked],
			["catalog.sharingSchema", revoked],
			["storage.pool", revokedFunction],
		];
		for (const [path, make] of cases) {
			let thrown: unknown;
			try {
				captureTenancyOptions(at(pgOptions(), path, make()));
			} catch (error) {
				thrown = error;
			}
			expect({
				path,
				error: thrown instanceof RolebookConfigurationError ? thrown.code : String(thrown),
			}).toEqual({
				path,
				error: "INVALID_OPTIONS",
			});
		}
		// A callable sharing option that is not a Proxy is kept by identity, never called.
		const mutationWait = async () => {
			throw new Error("never called");
		};
		expect(
			bound(at(pgOptions(), "sharingOptions.mutationWait", mutationWait)).sharingOptions
				?.mutationWait,
		).toBe(mutationWait);
	});

	test("table and field names reject null and malformed SQL identifiers before defaults", () => {
		for (const key of [
			"schema",
			"user",
			"fields.userId",
			"fields.userEmail",
			"fields.userEmailVerified",
			"fields.userName",
		]) {
			for (const name of [null, "1user", "a.b", "é", "a".repeat(64)]) {
				const tables = key.startsWith("fields.")
					? { schema: "auth", fields: { [key.slice(7)]: name } }
					: { schema: "auth", [key]: name };
				refuses(
					() => captureTenancyOptions(at(pgOptions(), "betterAuthTables", tables)),
					/SQL identifier/,
				);
			}
		}
	});

	test("every bound text field is validated at capture", () => {
		const bad = ["", 1, null, {}, ["x"], new String("x"), "\uD800"];
		const paths = [
			"ledger.deployment",
			"ledger.families",
			"ledger.bindings",
			"ledger.schema",
			"tenancy.user.incarnation",
			"tenancy.user.eligibility.column",
			"betterAuthTables.schema",
			"catalog.sharingSchema",
		];
		for (const path of paths)
			for (const value of bad) {
				let thrown: unknown;
				try {
					captureTenancyOptions(at(pgOptions(), path, value));
				} catch (error) {
					thrown = error;
				}
				expect({
					path,
					value: String(value),
					code: (thrown as RolebookConfigurationError | undefined)?.code,
				}).toEqual({
					path,
					value: String(value),
					code: "INVALID_OPTIONS",
				});
			}
		for (const key of ["table", "tenant", "subject", "tenure", "schema"])
			for (const value of ["", 1, {}]) {
				const options = pgOptions("membership-table");
				refuses(
					() => captureTenancyOptions(at(options, `tenancy.membership.${key}`, value)),
					new RegExp(`tenancy\\.membership\\.${key} must be a non-empty`),
				);
			}
		for (const key of ["table", "tenant", "subject", "tenure"])
			refuses(
				() =>
					captureTenancyOptions(
						at(pgOptions("membership-table"), `tenancy.membership.${key}`, undefined, true),
					),
				new RegExp(`tenancy\\.membership\\.${key} must be a non-empty`),
			);
		for (const key of ["deployment", "families", "bindings"])
			refuses(
				() => captureTenancyOptions(at(pgOptions(), `ledger.${key}`, undefined, true)),
				new RegExp(`ledger\\.${key} must be a non-empty`),
			);
		for (const equals of [{}, [], 1, null, new Proxy({}, {}), "\uD800"])
			refuses(
				() => captureTenancyOptions(at(pgOptions(), "tenancy.user.eligibility.equals", equals)),
				/tenancy\.user\.eligibility\.(equals must be a boolean or a well-formed string|equals must not be a Proxy)/,
			);
		for (const equals of [true, false, "", "active"]) {
			const captured = bound(at(pgOptions(), "tenancy.user.eligibility.equals", equals));
			expect(
				(captured.tenancy.user as { eligibility: { equals: unknown } }).eligibility.equals,
			).toBe(equals);
			expect(Object.isFrozen((captured.tenancy.user as { eligibility: object }).eligibility)).toBe(
				true,
			);
		}
		const membership = bound(
			at(pgOptions("membership-table"), "tenancy.membership.eligibility.equals", false),
		);
		expect(((membership.tenancy.membership as Options).eligibility as Options).equals).toBe(false);
		for (const tenantId of ["", 1, "t".repeat(129), "\u96ea", " acme", "acme ", "a\tb", undefined])
			refuses(
				() => captureTenancyOptions(at(pgOptions(), "tenancy.tenantId", tenantId)),
				/tenancy\.tenantId must be 1 to 128 visible ASCII characters/,
			);
		for (const tenantId of ["t".repeat(128), "acme 01"]) {
			const captured = bound(at(sqOptions(), "tenancy.tenantId", tenantId));
			expect(planned(captured).deploymentId).toBe("deployment-1");
		}
		for (const maxBodyBytes of [
			Number.NaN,
			-1,
			0,
			Number.POSITIVE_INFINITY,
			1.5,
			2 ** 53,
			-0.5,
			null,
			"1",
			1_048_577,
			65_536n,
		])
			refuses(
				() => captureTenancyOptions(at(pgOptions(), "maxBodyBytes", maxBodyBytes)),
				/maxBodyBytes must be an integer from 1 to 1048576/,
			);
		expect(bound(at(pgOptions(), "maxBodyBytes", 1)).maxBodyBytes).toBe(1);
		expect(bound(at(pgOptions(), "maxBodyBytes", 1_048_576)).maxBodyBytes).toBe(1_048_576);
		// The factory's own range for createSharingCore(), pinned so the two cannot drift.
		const factory = readFileSync(join(SRC, "factory.ts"), "utf8");
		expect(factory).toContain(
			"if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 1_048_576)",
		);
		expect(bound(at(pgOptions(), "maxBodyBytes", undefined)).maxBodyBytes).toBeUndefined();
		// PostgreSQL optional schemas may be given as undefined (absent).
		const pg = bound(
			at(
				at(pgOptions("membership-table"), "ledger.schema", undefined),
				"tenancy.membership.schema",
				undefined,
			),
		);
		expect("schema" in pg.ledger).toBe(false);
		expect("schema" in (pg.tenancy.membership as Options)).toBe(false);
	});

	test("forbidden keys are refused by presence, even when undefined", () => {
		const cases: [Options, RegExp][] = [
			[at(sqOptions(), "ledger.schema", undefined), /ledger\.schema is PostgreSQL only/],
			[
				at(pgOptions(), "tenancy.membership", undefined),
				/tenancy\.membership is not used in single mode/,
			],
			[
				at(pgOptions("membership-table"), "tenancy.tenantId", undefined),
				/tenancy\.tenantId is not used in membership-table mode/,
			],
			[
				at(sqOptions("membership-table"), "tenancy.membership.schema", undefined),
				/tenancy\.membership\.schema is PostgreSQL only/,
			],
			[
				at(sqOptions(), "betterAuthTables", { schema: undefined }),
				/betterAuthTables\.schema is PostgreSQL only/,
			],
			[at(pgOptions(), "storage.database", undefined), /SQLite only/],
			[at(pgOptions(), "storage.maxConnections", undefined), /SQLite only/],
			[at(sqOptions(), "storage.pool", undefined), /PostgreSQL only/],
			[at(sqOptions(), "storage.executor", undefined), /PostgreSQL only/],
			[
				at(pgOptions(), "definition.resources.document.inheritance", undefined),
				/inherited access is not available/,
			],
		];
		for (const [options, message] of cases) refuses(() => captureTenancyOptions(options), message);
	});

	test("arrays need own enumerable data entries at every index", () => {
		const hidden = (values: readonly unknown[], index: number) => {
			const array = [...values];
			Object.defineProperty(array, index, { enumerable: false });
			return array;
		};
		refuses(
			() =>
				captureTenancyOptions(
					at(pgOptions(), "descriptors.document.resourceColumns", hidden(["id", "tenant_id"], 1)),
				),
			/descriptors\.document\.resourceColumns\.1 must be enumerable/,
		);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "listingCursorKey", hidden(["a", "b"], 0))),
			/listingCursorKey\.0 must be enumerable/,
		);
		refuses(
			() =>
				captureTenancyOptions(
					at(pgOptions(), "definition.policy.roles.viewer.rules", hidden([{ effect: "allow" }], 0)),
				),
			/must be enumerable/,
		);
	});

	test("listing cursor keys are capped at Sharing's own rotation limit", () => {
		expect(MAX_LISTING_CURSOR_KEYS).toBe(8);
		const cursors = readFileSync(resolve(import.meta.dir, "../../sharing/src/cursors.ts"), "utf8");
		expect(cursors).toContain(`const MAX_LISTING_CURSOR_KEYS = ${MAX_LISTING_CURSOR_KEYS};`);
		const keys = (count: number) =>
			Array.from({ length: count }, (_, index) => generatedKey(index));
		expect(
			(bound(at(pgOptions(), "listingCursorKey", keys(8))).listingCursorKey as unknown[]).length,
		).toBe(8);
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "listingCursorKey", keys(9))),
			/more than 8 entries/,
		);
	});

	test("every deployment the capture accepts frames a bound label; none it refuses does", () => {
		for (const deploymentId of ["d", "d".repeat(128), "\u{1F600}".repeat(64), "dep 1", "\u96ea"]) {
			const captured = bound(at(pgOptions(), "deploymentId", deploymentId));
			expect(planned(captured).deploymentId).toBe(deploymentId);
			expect(() =>
				wire.boundPolicyLabelInput({
					policy: "p",
					deploymentId: captured.deploymentId,
					generation: "1",
				}),
			).not.toThrow();
		}
		for (const deploymentId of [
			"",
			"d".repeat(129),
			`${"\u{1F600}".repeat(64)}x`,
			"\uD800",
			1,
			null,
		]) {
			refuses(
				() => captureTenancyOptions(at(pgOptions(), "deploymentId", deploymentId)),
				/deploymentId must be a non-empty, well-formed string of at most 128/,
			);
			expect(() =>
				wire.boundPolicyLabelInput({
					policy: "p",
					deploymentId: deploymentId as string,
					generation: "1",
				}),
			).toThrow(TypeError);
		}
	});
});

describe("tenancy-options: downstream parity", () => {
	test("listing cursor keys are exactly the keys Sharing accepts", () => {
		const tokens = readFileSync(resolve(import.meta.dir, "../../sharing/src/tokens.ts"), "utf8");
		for (const pinned of [
			"const MIN_KEY_BYTES = 32;",
			"const MIN_DISTINCT_KEY_BYTES = 8;",
			"const GENERATED_KEY = /^rbk1_([A-Za-z0-9_-]{43})([A-Za-z0-9_-]{6})$/;",
			'return createHash("sha256").update(bytes).digest("base64url").slice(0, 6);',
			"if (keyBytes.byteLength < MIN_KEY_BYTES)",
			"if (new Set(keyBytes).size < MIN_DISTINCT_KEY_BYTES)",
		])
			expect(tokens).toContain(pinned);
		const real = generateListingCursorKey();
		const buffer = Buffer.from(keyBytes());
		for (const key of [real, generatedKey(5), keyBytes(), buffer, [real, keyBytes()]]) {
			const captured = bound(at(pgOptions(), "listingCursorKey", key));
			expect(captured.listingCursorKey).toEqual(key as never);
		}
		expect(bound(at(pgOptions(), "listingCursorKey", buffer)).listingCursorKey).not.toBe(buffer);
		const valid = generatedKey(3);
		const flipped = `${valid.slice(0, -1)}${valid.endsWith("A") ? "B" : "A"}`;
		const nonCanonical = `rbk1_${"A".repeat(42)}B${valid.slice(-6)}`;
		const repeated = Buffer.alloc(32, 7);
		const repeatedKey = `rbk1_${repeated.toString("base64url")}${createHash("sha256")
			.update(repeated)
			.digest("base64url")
			.slice(0, 6)}`;
		for (const key of [
			"cursor-key",
			"k".repeat(64),
			`${valid}\n`,
			` ${valid}`,
			flipped,
			nonCanonical,
			repeatedKey,
			new Uint8Array(31).map((_, index) => index + 1),
			new Uint8Array(32),
			new Uint8Array(64).fill(1),
			new String(valid),
			new Uint16Array(32),
			[valid, "short"],
			[new Uint8Array(32)],
		])
			refuses(
				() => captureTenancyOptions(at(pgOptions(), "listingCursorKey", key)),
				/listingCursorKey(\.\d+)? must be a generateListingCursorKey\(\) string or a Uint8Array of at least 32 random bytes/,
			);
		const detached = keyBytes();
		structuredClone(detached.buffer, { transfer: [detached.buffer] });
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "listingCursorKey", [detached])),
			/listingCursorKey\.0 must not be a detached Uint8Array/,
		);
	});

	test("sharingOptions are checked exactly as Sharing checks them, at least", () => {
		const sharing = readFileSync(resolve(import.meta.dir, "../../sharing/src/sharing.ts"), "utf8");
		for (const pinned of [
			"if (!Number.isInteger(retries) || retries < 0 || retries > 10)",
			'if (typeof backoffMs !== "function") throw new TypeError("mutationBackoffMs must be a function");',
			'if (typeof wait !== "function") throw new TypeError("mutationWait must be a function");',
			"if (!Number.isFinite(maxInvitationTtlMs) || maxInvitationTtlMs <= 0) {",
		])
			expect(sharing).toContain(pinned);
		const factory = readFileSync(join(SRC, "factory.ts"), "utf8");
		const keys = /const SHARING_OPTION_KEYS: ReadonlySet<string> = new Set\(\[([^\]]*)\]\)/.exec(
			factory,
		)?.[1];
		expect(keys?.match(/"[^"]+"/g)?.map((key) => JSON.parse(key))).toEqual([
			"clock",
			"ids",
			"mutationRetries",
			"mutationBackoffMs",
			"mutationWait",
			"maxInvitationTtlMs",
		]);
		const accept = (key: string, value: unknown) =>
			bound(at(pgOptions(), `sharingOptions.${key}`, value)).sharingOptions as Options;
		for (const retries of [0, 3, 10])
			expect(accept("mutationRetries", retries).mutationRetries).toBe(retries);
		for (const ttl of [1, 0.5, 86_400_000])
			expect(accept("maxInvitationTtlMs", ttl).maxInvitationTtlMs).toBe(ttl);
		const clock = { now: () => new Date(0) };
		expect(accept("clock", clock).clock).not.toBe(clock);
		const plainIds = { next: () => "id" };
		expect(accept("ids", plainIds).ids).not.toBe(plainIds);
		const backoff = () => 0;
		expect(accept("mutationBackoffMs", backoff).mutationBackoffMs).toBe(backoff);
		// `undefined` is absent, exactly as Sharing defaults it.
		expect("mutationRetries" in accept("mutationRetries", undefined)).toBe(false);
		const cases: [string, unknown, RegExp][] = [];
		for (const retries of [-1, 11, 1.5, Number.NaN, "1", null, 3n])
			cases.push(["mutationRetries", retries, /mutationRetries must be an integer from 0 to 10/]);
		for (const ttl of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "1", null, 1n])
			cases.push([
				"maxInvitationTtlMs",
				ttl,
				/maxInvitationTtlMs must be a positive finite number/,
			]);
		for (const key of ["mutationWait", "mutationBackoffMs"])
			for (const value of [1, {}, null, "f"])
				cases.push([key, value, new RegExp(`sharingOptions\\.${key} must be a function`)]);
		for (const [key, method] of [
			["clock", "now"],
			["ids", "next"],
		] as const) {
			for (const value of [1, "x", null, () => {}])
				cases.push([key, value, new RegExp(`sharingOptions\\.${key} must be an object`)]);
			for (const value of [{}, { [method]: 1 }, Object.create(null)])
				cases.push([
					key,
					value,
					new RegExp(
						`sharingOptions\\.${key}\\.${method} must be (a function data property|a function)`,
					),
				]);
			cases.push([
				key,
				Object.defineProperty({}, method, { get: () => () => new Date(0) }),
				new RegExp(`sharingOptions\\.${key}\\.${method} must be a function data property`),
			]);
			cases.push([key, new Proxy({ [method]: () => 1 }, {}), /must not be a Proxy/]);
			cases.push([key, { [method]: new Proxy(() => 1, {}) }, /must not be a Proxy/]);
			cases.push([key, Object.create({ [method]: () => 1 }), /must be a plain object/]);
			cases.push([key, Object.assign([], { [method]: () => 1 }), /must be a plain object/]);
			cases.push([key, Object.create(new Proxy({ [method]: () => 1 }, {})), /must not be a Proxy/]);
		}
		for (const [index, [key, value, message]] of cases.entries()) {
			let thrown: unknown;
			try {
				captureTenancyOptions(at(pgOptions(), `sharingOptions.${key}`, value));
			} catch (error) {
				thrown = error;
			}
			expect({
				index,
				key,
				code: (thrown as RolebookConfigurationError | undefined)?.code,
				message: message.test((thrown as Error | undefined)?.message ?? ""),
			}).toEqual({ index, key, code: "INVALID_OPTIONS", message: true });
		}
		// A getter on clock.now is refused unread; a trapped proxy's traps never run.
		let reads = 0;
		const getterClock = Object.defineProperty({}, "now", {
			get: () => {
				reads++;
				return () => new Date(0);
			},
		});
		refuses(
			() => captureTenancyOptions(at(pgOptions(), "sharingOptions.clock", getterClock)),
			/data property/,
		);
		expect(reads).toBe(0);
		const trappedNow = trapped(() => new Date(0));
		refuses(
			() =>
				captureTenancyOptions(at(pgOptions(), "sharingOptions.clock", { now: trappedNow.proxy })),
			/sharingOptions\.clock\.now must not be a Proxy/,
		);
		expect(trappedNow.traps()).toBe(0);
	});

	test("SQLite descriptors refuse PostgreSQL-only keys by presence, even when undefined", () => {
		for (const key of ["tenantSqlType", "resourceSqlType"]) {
			for (const value of [undefined, "text"])
				refuses(
					() => captureTenancyOptions(at(sqOptions(), `descriptors.document.${key}`, value)),
					new RegExp(`descriptors\\.document\\.${key} is PostgreSQL only`),
				);
			// The verifier refuses the same descriptor (its catalog planner checks presence).
			const descriptor = { ...sqDescriptor("document"), [key]: undefined };
			const captured = bound(sqOptions());
			refuses(
				() =>
					captureBinding(
						{
							...captured.verifier.options,
							catalog: { ...captured.catalog, descriptors: { document: descriptor } },
						},
						captured.verifier.context,
					),
				new RegExp(`${key} is PostgreSQL only`),
			);
			// PostgreSQL keeps accepting them.
			const pg = bound(at(pgOptions(), `descriptors.document.${key}`, "text"));
			expect(pg.descriptors.document?.[key]).toBe("text");
		}
	});

	test("a PostgreSQL deployment refuses NUL, as the deployment anchor does", () => {
		const anchor = readFileSync(join(SRC, "membership-deployment-anchor-plan.ts"), "utf8");
		expect(anchor).toContain('if (dialect === "postgres" && c.deploymentId.includes("\\0"))');
		for (const deploymentId of ["\0", "a\0b", "deployment\0"])
			refuses(
				() => captureTenancyOptions(at(pgOptions(), "deploymentId", deploymentId)),
				/deploymentId must not contain NUL on PostgreSQL/,
			);
		// SQLite stores it as a blob-safe text value: the wire rule alone applies there.
		const sqlite = bound(at(sqOptions(), "deploymentId", "a\0b"));
		expect(sqlite.deploymentId).toBe("a\0b");
		expect(wire.isBoundDeploymentId("a\0b")).toBe(true);
	});
});

describe("tenancy-options: types", () => {
	test("each arm is exclusive at the type level", () => {
		type R = { readonly document: ReturnType<typeof resource> };
		const accept = <T extends TenancyOptions<R>>(value: T) => value;
		const pg = pgOptions() as unknown as PostgresBoundOptions<R>;
		const sq = sqOptions() as unknown as SqliteBoundOptions<R>;
		accept(pg);
		accept(sq);
		const mixedStorage = { ...sq.storage, pool };
		// @ts-expect-error SQLite excludes a PostgreSQL pool even through a variable.
		accept({ ...sq, storage: mixedStorage });
		const withExecutor = { ...sq.storage, executor: pg.storage.executor };
		// @ts-expect-error SQLite excludes a PostgreSQL executor.
		accept({ ...sq, storage: withExecutor });
		const withStore = { ...sq.storage, policyStore: {} };
		// @ts-expect-error SQLite excludes an external policy store.
		accept({ ...sq, storage: withStore });
		const withDatabase = { ...pg.storage, database: sq.storage.database };
		// @ts-expect-error PostgreSQL excludes a SQLite database.
		accept({ ...pg, storage: withDatabase });
		const withConnections = { ...pg.storage, maxConnections: 2 };
		// @ts-expect-error PostgreSQL excludes the SQLite connection limit.
		accept({ ...pg, storage: withConnections });
		const tenantType = { ...sq.descriptors.document, tenantSqlType: undefined };
		// @ts-expect-error SQLite excludes even an explicitly undefined tenant SQL type.
		accept({ ...sq, descriptors: { document: tenantType } });
		const resourceType = { ...sq.descriptors.document, resourceSqlType: "uuid" as const };
		// @ts-expect-error SQLite excludes a PostgreSQL resource SQL type.
		accept({ ...sq, descriptors: { document: resourceType } });
		// @ts-expect-error SQLite has no ledger schema.
		const _ledger: SqliteBoundOptions<R>["ledger"] = { ...LEDGER, schema: "x" };
		const _membership: SqliteBoundOptions<R>["tenancy"] = {
			mode: "membership-table",
			// @ts-expect-error SQLite has no membership schema.
			membership: { schema: "x", table: "m", tenant: "t", subject: "s", tenure: "u" },
		};
		// @ts-expect-error SQLite catalogs name no Sharing schema.
		const _catalog: SqliteBoundOptions<R>["catalog"] = { sharingSchema: "x" };
		// @ts-expect-error PostgreSQL requires the Sharing schema.
		const _pgCatalog: PostgresBoundOptions<R>["catalog"] = {};
		// @ts-expect-error Bound kits take no Teams.
		const _teams: PostgresBoundOptions<R>["teams"] = { enabled: true };
		const _store: PostgresBoundOptions<R>["storage"] = {
			dialect: "postgres",
			pool,
			executor: executor as never,
			// @ts-expect-error Bound kits take no policy store.
			policyStore: {},
		};
		expect([_ledger, _membership, _catalog, _pgCatalog, _teams, _store].length).toBe(6);
	});

	test("storage modes, inheritance, the verifier input, the protector and the dialect", () => {
		type R = { readonly document: ReturnType<typeof resource> };
		// 1. The two storage modes are mutually exclusive.
		const _single: Single = {
			mode: "single",
			tenantId: "t",
			// @ts-expect-error A single tenant has no membership relation.
			membership: { table: "m", tenant: "t", subject: "s", tenure: "u" },
		};
		const _table: Table = {
			mode: "membership-table",
			// @ts-expect-error A membership table pins no tenant.
			tenantId: "t",
			membership: { table: "m", tenant: "t", subject: "s", tenure: "u" },
		};
		// @ts-expect-error A SQLite membership table pins no tenant either.
		const _sqliteTable: SqliteBoundOptions<R>["tenancy"] = {
			mode: "membership-table",
			tenantId: "t",
			membership: { table: "m", tenant: "t", subject: "s", tenure: "u" },
		};
		// 2. A bound kit's resources have no inherited access.
		const _inherited: PostgresBoundOptions<R>["definition"]["resources"] = {
			// @ts-expect-error Inherited access is not available on a bound kit.
			document: { ...resource(), inheritance: "ancestors" },
		};
		const _resources: PostgresBoundOptions<R>["definition"]["resources"] = { document: resource() };
		const captured = bound(pgOptions());
		// 3. The verifier input is exactly what captureBinding's options are.
		const _verifier: BindingVerifierOptions = captured.verifier.options;
		const _context: Parameters<typeof captureBinding>[1] = captured.verifier.context;
		// 4. The protector is Sharing's.
		const _protector: InvitationTokenProtector = captured.invitationTokens;
		const _exact: Equal<CapturedBoundTenancy["invitationTokens"], InvitationTokenProtector> = true;
		// @ts-expect-error The protector exposes no key material.
		const _key: unknown = captured.invitationTokens.key;
		// 5. The dialect narrows the storage and the verifier context.
		// @ts-expect-error Without narrowing, a PostgreSQL pool is not known to exist.
		const _pool: object = captured.storage.pool;
		if (captured.dialect === "postgres") {
			const pg: object = captured.storage.pool;
			const dialect: "postgres" = captured.verifier.context.dialect;
			expect([pg, dialect]).toEqual([pool, "postgres"]);
		}
		const sqlite = bound(sqOptions());
		if (sqlite.dialect === "sqlite") {
			const db: object = sqlite.storage.database;
			const dialect: "sqlite" = sqlite.verifier.context.dialect;
			expect([db, dialect]).toEqual([database, "sqlite"]);
		}
		const _postgres: Equal<
			Extract<CapturedBoundTenancy, { dialect: "postgres" }>["storage"]["dialect"],
			"postgres"
		> = true;
		const _sqlite: Equal<
			Extract<CapturedBoundTenancy, { dialect: "sqlite" }>["storage"]["dialect"],
			"sqlite"
		> = true;
		// 6. Refusal envelopes: see "every constructed refusal is an envelope the decoder accepts".
		expect([
			_single,
			_table,
			_sqliteTable,
			_inherited,
			_resources,
			_verifier,
			_context,
			_protector,
			_exact,
			_key,
			_pool,
			_postgres,
			_sqlite,
		]).toHaveLength(13);
	});
});

// ---------------------------------------------------------------------------------------------
// Freeze B: kit construction and the public-entry guards.
// ---------------------------------------------------------------------------------------------

describe("bound kits: public entries and registries", () => {
	const boundShapes = () => [
		sqOptions("single"),
		sqOptions("membership-table"),
		pgOptions("single"),
	];

	test("bound options through the other dialect's entry are refused before any other check", async () => {
		const { createSqliteBetterAuthSharing } = await import("../src/sqlite.js");
		const { createPostgresBetterAuthSharing } = await import("../src/postgres.js");
		const cases: [ReturnType<typeof boundShapes>[number], (options: never) => Promise<unknown>][] =
			[
				[sqOptions("single"), createPostgresBetterAuthSharing as never],
				[sqOptions("membership-table"), createPostgresBetterAuthSharing as never],
				[pgOptions("single"), createSqliteBetterAuthSharing as never],
			];
		for (const [options, factory] of cases) {
			const before = callbackCalls;
			const error = await factory(options as never).then(
				() => undefined,
				(caught: unknown) => caught,
			);
			expect(error).toBeInstanceOf(RolebookConfigurationError);
			expect((error as RolebookConfigurationError).code).toBe("INVALID_OPTIONS");
			expect((error as Error).message).toContain("requires storage.dialect");
			expect(callbackCalls).toBe(before);
		}
		// A malformed bound arm is still refused synchronously, before any import or I/O.
		const { createBetterAuthSharing } = await import("../src/index.js");
		const malformed = { ...sqOptions("single"), deploymentId: "" };
		const error = await createBetterAuthSharing(malformed as never).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		expect((error as RolebookConfigurationError).code).toBe("INVALID_OPTIONS");
	});

	test("an orphaned bound-only field on the organization arm is refused by the ORM entries", async () => {
		const { createDrizzleBetterAuthSharing } = await import("../src/drizzle.js");
		for (const extra of [
			{ deploymentId: "d" },
			{ ledger: {} },
			{ catalog: {} },
			{ tenancy: { mode: "single" } },
		]) {
			const error = await createDrizzleBetterAuthSharing({
				...organizationOptions(),
				...extra,
			} as never).then(
				() => undefined,
				(caught: unknown) => caught,
			);
			expect((error as RolebookConfigurationError).code).toBe("INVALID_OPTIONS");
		}
	});

	test("a bound or revoked top-level Proxy is refused by the ORM entries before storage is read", async () => {
		const { createDrizzleBetterAuthSharing } = await import("../src/drizzle.js");
		const { createPrismaBetterAuthSharing } = await import("../src/prisma.js");
		const outcome = (pending: Promise<unknown>) =>
			pending.then(
				() => undefined,
				(caught: unknown) => caught as RolebookConfigurationError,
			);
		for (const factory of [createDrizzleBetterAuthSharing, createPrismaBetterAuthSharing] as ((
			options: never,
		) => Promise<unknown>)[]) {
			let storageReads = 0;
			const target = {
				...organizationOptions(),
				tenancy: { mode: "single", tenantId: "acme" },
				storage: {},
			};
			const proxy = new Proxy(target, {
				get(object, key, receiver) {
					if (key === "storage") storageReads++;
					return Reflect.get(object, key, receiver);
				},
			});
			for (const key of ["activation", "lifecycle", "runtimeRole"]) {
				const options = Object.defineProperty(organizationOptions(), key, { value: undefined });
				const error = await outcome(factory(new Proxy(options, {}) as never));
				expect(error?.message).toContain(`options.${key} needs a bound tenancy mode`);
			}
			const hidden = Object.defineProperty(organizationOptions(), "tenancy", {
				value: { mode: "organization" },
			});
			expect((await outcome(factory(new Proxy(hidden, {}) as never)))?.message).toContain(
				"tenancy must be enumerable",
			);
			const bound = await outcome(factory(proxy as never));
			expect(bound).toBeInstanceOf(RolebookConfigurationError);
			expect(bound?.code).toBe("INVALID_OPTIONS");
			expect(bound?.message).toContain("is not available through this entry point");
			expect(storageReads).toBe(0);
			// An accessor among the reserved keys is refused unread.
			let tenancyReads = 0;
			const accessor = new Proxy(
				Object.defineProperty({ ...organizationOptions() }, "tenancy", {
					enumerable: true,
					get: () => {
						tenancyReads++;
						return { mode: "organization" };
					},
				}),
				{},
			);
			const refusedAccessor = await outcome(factory(accessor as never));
			expect(refusedAccessor?.code).toBe("INVALID_OPTIONS");
			expect(refusedAccessor?.message).toContain("options.tenancy must be a data property");
			expect(tenancyReads).toBe(0);
			const revocable = Proxy.revocable({ ...organizationOptions() }, {});
			revocable.revoke();
			const revoked = await outcome(factory(revocable.proxy as never));
			expect(revoked).toBeInstanceOf(RolebookConfigurationError);
			expect(revoked?.code).toBe("INVALID_OPTIONS");
			expect(revoked?.cause).toBeInstanceOf(TypeError);
		}
	});

	test("a bound tenancy ORM binding is ADAPTER_UNSUPPORTED through the organization ORM entries", async () => {
		const { DRIZZLE_LABELS } = await import("../src/orm-binding.js");
		const { registerTenancyOrm } = await import("../src/tenancy-orm.js");
		const { createDrizzleBetterAuthSharing } = await import("../src/drizzle.js");
		const { Database } = await import("bun:sqlite");
		const raw = new Database(":memory:");
		try {
			const field = (key: string, column: string, scalar: string) => ({ key, column, scalar });
			const database = (() => {
				throw new Error("never constructed");
			}) as never;
			const namespace = { schema: "main" } as const;
			const authBinding = Object.freeze({ database });
			registerTenancyOrm(authBinding, {
				labels: { ...DRIZZLE_LABELS, kind: "drizzle" },
				dialect: "sqlite",
				raw,
				database,
				usePlural: false,
				relations: [{ schema: "main", name: "documents" }],
				models: {
					mode: "single",
					user: {
						key: "user",
						namespace,
						table: "user",
						fields: {
							id: field("id", "id", "text"),
							email: field("email", "email", "text"),
							emailVerified: field("emailVerified", "emailVerified", "boolean"),
							name: field("name", "name", "text"),
						},
					},
				},
				verifyModels: () => undefined,
			} as never);
			const options = {
				...organizationOptions(),
				teams: undefined,
				mapWorkspaceAssignments: undefined,
				storage: { pool: { connect() {} }, authBinding },
			};
			const error = await createDrizzleBetterAuthSharing(options as never).then(
				() => undefined,
				(caught: unknown) => caught,
			);
			expect((error as RolebookConfigurationError).code).toBe("ADAPTER_UNSUPPORTED");
			expect((error as Error).message).toContain("bound tenancy bindings are not available");
			const { createBetterAuthSharing } = await import("../src/index.js");
			const kysely = await createBetterAuthSharing({
				...organizationOptions(),
				teams: undefined,
				mapWorkspaceAssignments: undefined,
				storage: { dialect: "postgres", pool, executor, authBinding },
			} as never).then(
				() => undefined,
				(caught: unknown) => caught,
			);
			expect((kysely as RolebookConfigurationError).code).toBe("ADAPTER_UNSUPPORTED");
		} finally {
			raw.close();
		}
	});

	test("kitMode and the registries refuse what they did not register", async () => {
		const { kitMode, registerBoundKit, admit } = await import("../src/tenancy-kit.js");
		for (const value of [undefined, null, {}, Object.freeze({})]) {
			expect(() => kitMode(value)).toThrow(RolebookConfigurationError);
			expect(
				await admit(value as never, { actor: "u" }, { kind: "session" }).then(
					() => "admitted",
					(caught: { code?: string }) => caught.code,
				),
			).toBe("FOREIGN_KIT");
		}
		expect(() => registerBoundKit({}, {} as never)).toThrow(RolebookConfigurationError);
		expect(() => registerBoundKit({}, Object.freeze({ mode: "single" }) as never)).toThrow(
			RolebookConfigurationError,
		);
	});

	test("an organization kit admits from the session's active organization, unchanged", async () => {
		const { Database } = await import("bun:sqlite");
		const { createSqliteBetterAuthSharing } = await import("../src/sqlite.js");
		const tenancyKit = await import("../src/tenancy-kit.js");
		const fixture = await import("./tenancy-fixture.js");
		const dir = mkdtempSync(join(realpathSync(tmpdir()), "rb-org-kit-"));
		const db = new Database(join(dir, "main.db"));
		db.exec(
			"PRAGMA busy_timeout=0; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; CREATE TABLE documents(tenant_id TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY(tenant_id, id))",
		);
		const kit = await createSqliteBetterAuthSharing({
			storage: { dialect: "sqlite", database: db },
			definition: {
				policy: fixture.rawPolicy(),
				resources: { document: fixture.resourceConfiguration() },
			},
			descriptors: { document: fixture.sqliteDescriptor() },
			invitationTokens: fixture.invitationTokens,
			listingCursorKey: generatedKey(4),
		} as never);
		try {
			expect(tenancyKit.kitMode(kit)).toBe("organization");
			expect(tenancyKit.tenancyOrmRunnerOf(kit)).toBeUndefined();
			expect(tenancyKit.assertAuthModels(kit, resolveTables(undefined))).toBeUndefined();
			const none = await tenancyKit.admit(kit, { actor: "u-1" }, { kind: "session" });
			expect(none.status).toBe("no_active_organization");
			const admission = await tenancyKit.admit(
				kit,
				{ actor: "u-1", activeOrganizationId: "org-1" },
				{ kind: "session" },
			);
			if (admission.status !== "ready") throw new Error("not admitted");
			expect([admission.actor, admission.tenant]).toEqual(["u-1", "org-1"]);
			expect(await tenancyKit.runAdmitted(kit, admission.ticket, async () => "ran")).toBe("ran");
			expect(tenancyKit.scopePolicy(kit, admission.ticket)).toBe(kit.policyLabel());
			expect(typeof tenancyKit.tenantForAdmission(kit, admission.ticket).authorize).toBe(
				"function",
			);
			await kit.close();
			for (const run of [
				() =>
					tenancyKit.admit(
						kit,
						{ actor: "u-1", activeOrganizationId: "org-1" },
						{ kind: "session" },
					),
				() => tenancyKit.runAdmitted(kit, admission.ticket, async () => "ran"),
			])
				expect(
					await run().then(
						() => "ran",
						(caught: { code?: string }) => caught.code,
					),
				).toBe("KIT_CLOSED");
		} finally {
			await kit.close();
			db.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the bound builder refuses organization options", async () => {
		const { buildTenancyKit } = await import("../src/tenancy-runtime.js");
		const error = await buildTenancyKit(organizationOptions()).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		expect((error as RolebookConfigurationError).code).toBe("INVALID_OPTIONS");
	});

	test("no built public declaration names the tenancy runtime or a membership module", () => {
		const dist = join(import.meta.dir, "..", "dist");
		const manifest = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8"));
		const exported = JSON.stringify(manifest.exports);
		expect(exported).not.toContain("tenancy");
		expect(exported).not.toContain("membership");
		const seen = new Set<string>();
		const pending = [
			"index.d.ts",
			"postgres.d.ts",
			"sqlite.d.ts",
			"drizzle.d.ts",
			"prisma.d.ts",
			"core.d.ts",
		];
		while (pending.length > 0) {
			const file = pending.pop() as string;
			if (seen.has(file)) continue;
			seen.add(file);
			let text: string;
			try {
				text = readFileSync(join(dist, file), "utf8");
			} catch {
				continue;
			}
			for (const match of text.matchAll(/from\s+"(\.[^"]+)"/g))
				pending.push(join(dirname(file), (match[1] as string).replace(/\.js$/, ".d.ts")));
		}
		const reached = [...seen];
		expect(reached).toContain("index.d.ts");
		expect(reached.filter((file) => /tenancy-runtime|membership-/.test(file))).toEqual([]);
	});
});

describe("bound runtime: collaborator seams", () => {
	const BRIDGE = "@rolebook/sharing/internal/transaction-runtime";
	const ORM = "../src/tenancy-orm.js";
	const outcome = (promise: Promise<unknown>) =>
		promise.then(
			() => undefined,
			(caught: unknown) => caught as RolebookConfigurationError,
		);

	test("the membership bridge is checked by protocol, capabilities and members", async () => {
		const { loadMembershipBridge } = await import("../src/tenancy-runtime.js");
		const real = await loadMembershipBridge();
		expect(real.membershipBridgeV1.protocol).toBe("rolebook/sharing/membership-bridge/1");
		const missing = await outcome(loadMembershipBridge(() => Promise.reject(new Error("gone"))));
		expect(missing?.code).toBe("INVALID_OPTIONS");
		expect(missing?.message).toContain("has no membership bridge");
		expect((missing as { cause?: Error } | undefined)?.cause?.message).toBe("gone");
		const bridge = real.membershipBridgeV1;
		for (const runtime of [
			{},
			{ ...real, MembershipBridgeError: undefined },
			{
				...real,
				membershipBridgeV1: { ...bridge, protocol: "rolebook/sharing/membership-bridge/0" },
			},
			{ ...real, membershipBridgeV1: { ...bridge, capabilities: undefined } },
			{ ...real, membershipBridgeV1: { ...bridge, capabilities: ["read"] } },
			{ ...real, membershipBridgeV1: { ...bridge, pinnedGeneration: undefined } },
		]) {
			const error = await outcome(loadMembershipBridge(async () => runtime));
			expect(error?.code).toBe("INVALID_OPTIONS");
			expect(error?.message).toContain("membership bridge protocol 1");
		}
	});

	test("D2: only the locked former owner's own transfer passes the kit's fence", async () => {
		const { thirdPartyTransfer } = await import("../src/tenancy-runtime.js");
		const party = (role: string, id: string) => ({ role, subject: { type: "user", id } });
		const transfer = (former?: string) => ({
			operation: "transferOwnership",
			participants: [
				party("actor", "a"),
				...(former === undefined ? [] : [party("formerOwner", former)]),
			],
		});
		expect(
			thirdPartyTransfer(
				{ operation: "grantRole", participants: [party("formerOwner", "o")] },
				"a",
			),
		).toBe(false);
		expect(thirdPartyTransfer(transfer(), "a")).toBe(false);
		expect(thirdPartyTransfer(transfer("a"), "a")).toBe(false);
		expect(thirdPartyTransfer(transfer("o"), "a")).toBe(true);
	});

	test("an attachment refusal is INVALID_OPTIONS with its cause; a configuration error passes", async () => {
		// A snapshot: mocking patches the live namespace itself.
		const original = { ...(await import(BRIDGE)) };
		const { buildTenancyKit } = await import("../src/tenancy-runtime.js");
		const fixture = await import("./tenancy-fixture.js");
		const { Database } = await import("bun:sqlite");
		const dir = mkdtempSync(join(realpathSync(tmpdir()), "rb-attach-"));
		const db = new Database(join(dir, "main.db"));
		db.exec(`${fixture.SETTINGS};${fixture.schemaOf("single")}`);
		const attempt = async (attachAdapter: () => never) => {
			mock.module(BRIDGE, () => ({
				...original,
				membershipBridgeV1: { ...original.membershipBridgeV1, attachAdapter },
			}));
			try {
				return await outcome(buildTenancyKit(fixture.sqliteOptions(db, "single")));
			} finally {
				mock.module(BRIDGE, () => original);
			}
		};
		try {
			const wrapped = await attempt(() => {
				throw new TypeError("adapter refused");
			});
			expect(wrapped?.code).toBe("INVALID_OPTIONS");
			expect(wrapped?.message).toContain(
				"could not attach to the membership bridge: adapter refused",
			);
			expect((wrapped as { cause?: unknown } | undefined)?.cause).toBeInstanceOf(TypeError);
			const plain = await attempt(() => {
				throw "refused";
			});
			expect(plain?.message).toContain("could not attach to the membership bridge: refused");
			const configured = new RolebookConfigurationError("ADAPTER_UNSUPPORTED", "not here");
			expect(
				await attempt(() => {
					throw configured;
				}),
			).toBe(configured);
			const kit = await buildTenancyKit(fixture.sqliteOptions(db, "single"));
			await kit.close();
		} finally {
			db.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a bound ORM kit composes on its registered binding, PostgreSQL only", async () => {
		const original = { ...(await import(ORM)) };
		const { buildTenancyOrmKit } = await import("../src/tenancy-runtime.js");
		const { assertAuthDatabase, kitMode, tenancyOrmRunnerOf } =
			await import("../src/tenancy-kit.js");
		const fixture = await import("./tenancy-fixture.js");
		const { createPgExecutor } = await import("@rolebook/sharing-postgres");
		const pg = (await import("pg")).default;
		const pool = new pg.Pool({
			connectionString: "postgres://nobody@127.0.0.1:1/none",
			max: 1,
			connectionTimeoutMillis: 200,
		});
		const binding = Object.freeze({ registered: true });
		const otherBinding = Object.freeze({ registered: true });
		const database = Object.freeze({ adapter: "orm" });
		const other = Object.freeze({ adapter: "other" });
		let proofs = 0;
		mock.module(ORM, () => ({
			...original,
			tenancyOrmDatabaseOf: (value: unknown) =>
				value === database
					? binding
					: value === other
						? otherBinding
						: original.tenancyOrmDatabaseOf(value),
			composeTenancyOrmKit: async (
				options: unknown,
				kind: string,
				capture: (options: unknown, kind: string) => unknown,
				build: (...args: unknown[]) => Promise<unknown>,
			) =>
				build(capture(options, kind), binding, createPgExecutor(pool), async () => {
					proofs++;
				}),
		}));
		try {
			const options = fixture.pgOptions(pool, createPgExecutor(pool), "single");
			const tenancy = captureTenancyOptions(options);
			const capture = (value: object) => () =>
				({
					storage: { dialect: "postgres", pool, authBinding: {} },
					source: undefined,
					ownedRelations: [],
					tenancy: value,
				}) as never;
			const kit = await buildTenancyOrmKit(options, "drizzle", capture(tenancy));
			try {
				expect(kitMode(kit)).toBe("single");
				const runner = tenancyOrmRunnerOf(kit);
				expect(runner?.kind).toBe("drizzle");
				await runner?.prove();
				expect(proofs).toBe(1);
				// The ORM proof runs before any DDL: the offline pool then refuses the DDL itself.
				expect(await outcome(kit.migrations.apply())).toBeDefined();
				expect(proofs).toBe(2);
				expect(kit.migrations.rollback().length).toBeGreaterThan(0);
				const code = (input: object) => {
					try {
						assertAuthDatabase(kit, input as never);
						return "accepted";
					} catch (error) {
						return (error as RolebookConfigurationError).code;
					}
				};
				expect(code({ database, adapterId: "drizzle" })).toBe("accepted");
				expect(code({ database: other, adapterId: "drizzle" })).toBe("DATABASE_MISMATCH");
				expect(code({ database, adapterId: "prisma" })).toBe("ADAPTER_UNSUPPORTED");
				expect(code({ database: {}, adapterId: "drizzle" })).toBe("ADAPTER_UNSUPPORTED");
				expect(code({ database: pool, adapterId: "kysely" })).toBe("ADAPTER_UNSUPPORTED");
			} finally {
				await kit.close();
			}
			const db = { query() {} };
			const sqlite = captureTenancyOptions(fixture.sqliteOptions(db as never, "single"));
			const refused = await outcome(buildTenancyOrmKit(options, "prisma", capture(sqlite)));
			expect(refused?.code).toBe("INVALID_OPTIONS");
			expect(refused?.message).toContain("PostgreSQL only");
		} finally {
			mock.module(ORM, () => original);
			await pool.end();
		}
	});
	test("a top-level Proxy is guarded over one reserved snapshot", async () => {
		const { captureStorage } = await import("../src/factory.js");
		const storage = { dialect: "postgres" };
		const code = (options: object) => {
			try {
				captureStorage(options);
				return "accepted";
			} catch (error) {
				return (error as RolebookConfigurationError).code;
			}
		};
		expect(code(new Proxy({ storage }, {}))).toBe("accepted");
		const hidden = Object.defineProperty({ storage }, "tenancy", {
			value: { mode: "organization" },
		});
		expect(code(new Proxy(hidden, {}))).toBe("INVALID_OPTIONS");
		expect(code(new Proxy({ storage, tenancy: { mode: "single" } }, {}))).not.toBe("accepted");
		expect(code(new Proxy({ storage, ledger: undefined }, {}))).not.toBe("accepted");
		for (const key of ["activation", "lifecycle", "runtimeRole"]) {
			const options = Object.defineProperty({ storage }, key, { value: undefined });
			expect(code(new Proxy(options, {}))).toBe("INVALID_OPTIONS");
		}
		const accessor = Object.defineProperty({ storage }, "deploymentId", {
			enumerable: true,
			get: () => "d",
		});
		expect(code(new Proxy(accessor, {}))).toBe("INVALID_OPTIONS");
		const trap = new Proxy(
			{ storage },
			{
				ownKeys: () => {
					throw new Error("trap");
				},
			},
		);
		expect(code(trap)).toBe("INVALID_OPTIONS");
		const vanishing = new Proxy(
			{ storage, families: [] },
			{
				getOwnPropertyDescriptor: (target, key) =>
					key === "families" ? undefined : Reflect.getOwnPropertyDescriptor(target, key),
			},
		);
		expect(code(vanishing)).toBe("accepted");
	});
});
