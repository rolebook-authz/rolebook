import { expect, test } from "bun:test";
import { createSharingHandler } from "@rolebook/server";
import type { InspectionAuditEvent, ResourceSharing, TenantContext } from "@rolebook/sharing";
import {
	AccessibleListingError,
	AuditHistoryError,
	createSharingClient,
	type HttpInspectionResult,
	InvalidCursorError,
	SharingHttpError,
} from "../src/index.js";
import { createFixture, editor, type FixtureOptions, project, viewer } from "./fixture.js";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Handler = (request: Request) => Promise<Response>;

interface WireCase {
	readonly name: string;
	readonly status: number;
	readonly body?: Json;
	readonly rawBody?: string;
	readonly explained?: string;
	readonly patch?: readonly { readonly path: readonly (string | number)[]; readonly value: Json }[];
	readonly expect:
		| { readonly kind: "result"; readonly result?: Json; readonly explained?: string }
		| { readonly kind: "error"; readonly status: number; readonly code: string };
}

const WIRE = (await Bun.file(
	new URL("../../http/tests/fixtures/explain-wire.json", import.meta.url),
).json()) as {
	readonly explained: Readonly<Record<string, Json>>;
	readonly cases: readonly WireCase[];
};

/** The response text of a fixture case, built exactly as the Python SDK tests build it. */
function caseText(entry: WireCase): string {
	if (entry.rawBody !== undefined) return entry.rawBody;
	if (entry.body !== undefined) return JSON.stringify(entry.body);
	const copy = structuredClone(WIRE.explained[entry.explained as string]) as Json;
	for (const { path, value } of entry.patch ?? []) {
		let target = copy as Record<string | number, Json>;
		for (const key of path.slice(0, -1)) target = target[key] as Record<string | number, Json>;
		target[path[path.length - 1] as string | number] = value;
	}
	return JSON.stringify(copy);
}

const READ = { resource: project, action: "read", subject: viewer } as const;

async function outcome(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		(value) => ({ resolved: value }),
		(error: unknown) => error,
	);
}

function answering(status: number, text: string) {
	return createSharingClient({
		baseUrl: "http://app.test/api/sharing/",
		fetch: () =>
			Promise.resolve(
				new Response(text, { status, headers: { "content-type": "application/json" } }),
			),
	});
}

test("every canonical wire case is answered as the fixture expects", async () => {
	expect(WIRE.cases.length).toBeGreaterThan(40);
	for (const entry of WIRE.cases) {
		const result = await outcome(answering(entry.status, caseText(entry)).explain(READ));
		const expected = entry.expect;
		if (expected.kind === "result") {
			const value =
				expected.explained === undefined ? expected.result : WIRE.explained[expected.explained];
			expect({ name: entry.name, result }).toEqual({
				name: entry.name,
				result: { resolved: value },
			});
		} else {
			expect({ name: entry.name, error: result }).toEqual({
				name: entry.name,
				error: expect.any(SharingHttpError),
			});
			const error = result as SharingHttpError;
			expect({ name: entry.name, status: error.status, code: error.code as string }).toEqual({
				name: entry.name,
				status: expected.status,
				code: expected.code,
			});
			expect(error).not.toBeInstanceOf(InvalidCursorError);
			expect(error).not.toBeInstanceOf(AccessibleListingError);
			expect(error).not.toBeInstanceOf(AuditHistoryError);
		}
	}
});

test("a failure result carries only ok and code", async () => {
	const result = await answering(
		429,
		'{"error":{"code":"RATE_LIMITED","message":"Rate limited"}}',
	).explain(READ);
	expect(Object.keys(result)).toEqual(["ok", "code"]);
	expect(result).toEqual({ ok: false, code: "RATE_LIMITED" });
});

test("the request is one POST of exactly the input, with no redirect followed", async () => {
	const seen: { url: string; init: RequestInit }[] = [];
	const client = createSharingClient({
		baseUrl: "https://app.example/api/sharing/",
		credentials: "include",
		headers: { authorization: "Bearer t", "content-type": "text/plain" },
		fetch: (url, init) => {
			seen.push({ url, init });
			return Promise.resolve(
				new Response('{"error":{"code":"NOT_FOUND_OR_DENIED","message":"Not found or denied"}}', {
					status: 404,
				}),
			);
		},
	});
	const input = { ...READ, field: "metadata.title" };
	expect(await client.explain(input)).toEqual({ ok: false, code: "NOT_FOUND_OR_DENIED" });
	expect(seen).toHaveLength(1);
	expect(seen[0]?.url).toBe("https://app.example/api/sharing/v1/sharing.explain");
	expect(seen[0]?.init.method).toBe("POST");
	expect(seen[0]?.init.redirect).toBe("error");
	expect(seen[0]?.init.credentials).toBe("include");
	const headers = new Headers(seen[0]?.init.headers);
	expect(headers.get("content-type")).toBe("application/json");
	expect(headers.get("authorization")).toBe("Bearer t");
	expect(JSON.parse(seen[0]?.init.body as string)).toEqual(input);
	await client.explain({ resource: project, action: "read" });
	expect(JSON.parse(seen[1]?.init.body as string)).toEqual({ resource: project, action: "read" });
});

test("network failures, timeouts, redirects and oversized bodies keep their existing errors", async () => {
	const failure = new Error("network down");
	const network = createSharingClient({
		baseUrl: "http://app.test/api/sharing",
		fetch: () => Promise.reject(failure),
	});
	expect(await outcome(network.explain(READ))).toBe(failure);
	const stalled = createSharingClient({
		baseUrl: "http://app.test/api/sharing",
		timeoutMs: 5,
		fetch: () => new Promise<Response>(() => {}),
	});
	expect(await outcome(stalled.explain(READ))).toMatchObject({
		name: "SharingHttpError",
		status: 0,
		code: "TIMEOUT",
	});
	const redirect = createSharingClient({
		baseUrl: "http://app.test/api/sharing",
		fetch: () =>
			Promise.resolve(
				new Response(null, { status: 307, headers: { location: "https://elsewhere.example/" } }),
			),
	});
	expect(await outcome(redirect.explain(READ))).toMatchObject({
		status: 307,
		code: "UNEXPECTED_RESPONSE",
	});
	const large = createSharingClient({
		baseUrl: "http://app.test/api/sharing",
		maxResponseBytes: 16,
		fetch: () =>
			Promise.resolve(
				new Response('{"error":{"code":"NOT_FOUND_OR_DENIED","message":"Not found or denied"}}', {
					status: 404,
				}),
			),
	});
	expect(await outcome(large.explain(READ))).toMatchObject({
		status: 404,
		code: "UNEXPECTED_RESPONSE",
	});
});

function hooks(options: { limited?: boolean; auditFails?: boolean } = {}) {
	const events: InspectionAuditEvent[] = [];
	const inspection: NonNullable<FixtureOptions["inspection"]> = {
		limiter: {
			acquire: async () =>
				options.limited ? { allowed: false } : { allowed: true, release: () => {} },
		},
		audit: {
			append: async (event) => {
				if (options.auditFails) throw new Error("audit down");
				events.push(event);
			},
		},
	};
	return { events, inspection };
}

function serverFor(sharing: ResourceSharing<never>, fixture: ReturnType<typeof createFixture>) {
	const actors = new Map<string, TenantContext>([
		["owner", fixture.context({ type: "user", id: "owner" })],
		["editor", fixture.context(editor)],
		["outsider", fixture.context({ type: "user", id: "outsider" })],
	]);
	const handler: Handler = createSharingHandler({
		sharing: sharing as never,
		basePath: "/api/sharing",
		getContext: (request) => actors.get(request.headers.get("x-test-actor") ?? ""),
	});
	return (actor: string) =>
		createSharingClient({
			baseUrl: "http://app.test/api/sharing",
			headers: { "x-test-actor": actor },
			fetch: (input, init) => handler(new Request(input, init)),
		});
}

test("against the real handler, each outcome arrives as its narrowed result", async () => {
	const { events, inspection } = hooks();
	const fixture = createFixture({ inspection });
	const as = serverFor(fixture.sharing as never, fixture);
	const explained = await as("owner").explain(READ);
	expect(explained.ok).toBe(true);
	if (explained.ok) {
		expect(explained.code).toBe("EXPLAINED");
		expect(explained.explanation.target).toEqual(viewer);
		expect(explained.explanation.decision).toMatchObject({ allowed: true, code: "ALLOWED" });
		expect(explained.explanation.inspectionId).toBe(events[0]?.inspectionId as string);
	}
	expect(await as("editor").explain(READ)).toEqual({ ok: false, code: "NOT_FOUND_OR_DENIED" });
	expect(await as("owner").explain({ ...READ, subject: { type: "user", id: "outsider" } })).toEqual(
		{ ok: false, code: "NOT_FOUND_OR_DENIED" },
	);
	expect(await as("owner").explain({ resource: project, action: "delete" })).toEqual({
		ok: false,
		code: "INVALID_REQUEST",
	});
	// A JavaScript caller can send keys the types forbid; the server refuses them.
	expect(
		await as("owner").explain({ ...READ, tenantId: "tenant_b" } as unknown as typeof READ),
	).toEqual({ ok: false, code: "INVALID_REQUEST" });
	const tooLarge = await outcome(as("owner").explain({ ...READ, field: "a".repeat(9000) }));
	expect(tooLarge).toBeInstanceOf(SharingHttpError);
	expect(tooLarge).toMatchObject({ status: 413, code: "PAYLOAD_TOO_LARGE" });
	const unauthenticated = await outcome(as("nobody").explain(READ));
	expect(unauthenticated).toMatchObject({ status: 401, code: "UNAUTHENTICATED" });

	const limited = createFixture({ inspection: hooks({ limited: true }).inspection });
	expect(await serverFor(limited.sharing as never, limited)("owner").explain(READ)).toEqual({
		ok: false,
		code: "RATE_LIMITED",
	});
	const failing = createFixture({ inspection: hooks({ auditFails: true }).inspection });
	expect(await serverFor(failing.sharing as never, failing)("owner").explain(READ)).toEqual({
		ok: false,
		code: "INSPECTION_UNAVAILABLE",
	});
	const disabled = createFixture();
	expect(await serverFor(disabled.sharing as never, disabled)("owner").explain(READ)).toEqual({
		ok: false,
		code: "NOT_FOUND_OR_DENIED",
	});
});

test("the result type is the narrowed union", () => {
	const narrowed = (result: HttpInspectionResult): string =>
		result.ok ? result.explanation.decision.code : result.code;
	expect(narrowed({ ok: false, code: "RATE_LIMITED" })).toBe("RATE_LIMITED");
	// @ts-expect-error TARGET_UNAVAILABLE never reaches a client
	const hidden: HttpInspectionResult = { ok: false, code: "TARGET_UNAVAILABLE" };
	expect(hidden.ok).toBe(false);
});
