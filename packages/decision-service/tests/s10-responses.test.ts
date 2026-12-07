import { afterEach, describe, expect, test } from "bun:test";
import { STATUS } from "../src/constants.js";
import type { DiagnosticEvent, ErrorCode } from "../src/index.js";
import {
	parseBatchResponse,
	parseSingleResponse,
	SdkResponseError,
	V1_MEDIA_TYPE,
	wire,
	type WireResponse,
} from "./fixtures/sdk-response-parser.js";
import {
	ALICE,
	ALICE_TOKEN,
	assignment,
	batchEnvelope,
	batchPath,
	checkPath,
	cleanup,
	envelope,
	item,
	post,
	send,
	setup,
	type Answer,
	type World,
} from "./helpers.js";

afterEach(cleanup);

/** A change that sets the member at `path` (array indices as strings) of a parsed body copy. */
function setPath(path: readonly string[], value: unknown): (copy: Record<string, unknown>) => void {
	return (copy) => {
		let node = copy as Record<string, unknown>;
		for (const segment of path.slice(0, -1)) node = node[segment] as Record<string, unknown>;
		node[path[path.length - 1] as string] = value;
	};
}

const SECRETS = {
	sourceRevision: "rev-secret-0001",
	role: "workspace_editor",
	attribute: "attr-secret-value",
	context: "ctx-secret-value",
	token: "alice-token",
};

describe("S10 HTTP discriminants and headers", () => {
	test("the status table is closed and exact", () => {
		expect(STATUS).toEqual({
			route_not_found: 404,
			method_not_allowed: 405,
			unauthenticated: 401,
			forbidden: 403,
			subject_or_resource_unavailable: 403,
			request_too_large: 413,
			unsupported_media: 415,
			malformed_input: 400,
			unsupported_profile: 400,
			unsupported_model: 400,
			unsupported_freshness: 400,
			scope_busy: 429,
			service_busy: 503,
			authentication_unavailable: 503,
			authority_unavailable: 503,
			authority_invalid: 503,
			configuration_changed: 503,
			clock_unavailable: 503,
			deadline_exceeded: 504,
			internal_fault: 500,
		} satisfies Record<ErrorCode, number>);
	});

	test("every response is no-store, the v1 media type, and carries a matching X-Request-Id", async () => {
		const harness = setup();
		const requests = [
			post(checkPath(), envelope()),
			post("/elsewhere", envelope()),
			post(checkPath(), envelope(), { method: "GET" }),
			post(checkPath(), envelope(), { token: null }),
			post(checkPath("globex"), envelope()),
			post(checkPath(), { ...envelope(), model: { kind: "revision" } }),
			post(batchPath(), batchEnvelope([{ id: "a", check: item() }])),
		];
		const ids = new Set<string>();
		for (const request of requests) {
			const response = await harness.service.fetch(request);
			expect(response.headers.get("content-type")).toBe(V1_MEDIA_TYPE);
			expect(response.headers.get("cache-control")).toBe("no-store");
			expect(response.headers.get("set-cookie")).toBeNull();
			expect(response.headers.get("access-control-allow-origin")).toBeNull();
			expect(response.headers.get("location")).toBeNull();
			const id = response.headers.get("x-request-id") as string;
			expect(id).toMatch(/^[0-9a-f]{32}$/);
			const body = (await response.json()) as Record<string, unknown>;
			expect(body["requestId"]).toBe(id);
			ids.add(id);
		}
		expect(ids.size).toBe(requests.length);
	});

	test("a request cannot choose its request id", async () => {
		const harness = setup();
		const { body } = await send(
			harness,
			checkPath(),
			{ ...envelope(), requestId: "f".repeat(32) },
			{
				headers: { "x-request-id": "f".repeat(32) },
			},
		);
		expect(body["requestId"]).not.toBe("f".repeat(32));
		expect(body["error"]).toBe("malformed_input");
	});

	test("403 forbidden and a completed 200 deny are distinct", async () => {
		const harness = setup();
		const forbidden = await send(harness, checkPath("globex"), envelope());
		harness.answer = () => ({ assignments: [assignment(ALICE, "workspace_blocked")] });
		const denied = await send(harness, checkPath(), envelope());
		expect([forbidden.status, forbidden.body["kind"]]).toEqual([403, "no_decision"]);
		expect([denied.status, denied.body["kind"], denied.body["allowed"]]).toEqual([
			200,
			"decision",
			false,
		]);
	});
});

describe("S10 no leakage", () => {
	test("responses and diagnostics carry no roles, facts, revisions or credentials", async () => {
		const harness = setup();
		harness.answer = () => ({
			resourceAttributes: { archived: false, note: SECRETS.attribute },
			context: { label: SECRETS.context },
			sourceRevision: SECRETS.sourceRevision,
		});
		const texts: string[] = [];
		for (const request of [
			post(checkPath(), envelope()),
			post(checkPath(), envelope(item({ action: "update", field: "secret" }))),
			post(batchPath(), batchEnvelope([{ id: "a", check: item() }])),
			post(checkPath(), envelope(), { token: "Bearer alice-token-wrong" }),
		])
			texts.push(await (await harness.service.fetch(request)).text());
		harness.answer = () => ({ kind: "unavailable" });
		texts.push(await (await harness.service.fetch(post(checkPath(), envelope()))).text());
		for (const text of texts)
			for (const secret of Object.values(SECRETS)) expect(text.includes(secret)).toBe(false);
		const decision = JSON.parse(texts[0] as string) as Record<string, unknown>;
		expect(Object.keys(decision).sort()).toEqual([
			"allowed",
			"code",
			"consistency",
			"kind",
			"policy",
			"requestId",
		]);
		for (const event of harness.diagnostics) {
			expect(
				Object.keys(event).every((key) =>
					["requestId", "error", "category", "profileId"].includes(key),
				),
			).toBe(true);
			const text = JSON.stringify(event);
			for (const secret of Object.values(SECRETS)) expect(text.includes(secret)).toBe(false);
		}
		expect(harness.diagnostics.some((event) => event.error === "unauthenticated")).toBe(true);
		expect(
			harness.diagnostics.some((event) => event.profileId === "rolebook-test/memory-authority/v1"),
		).toBe(true);
	});

	test("a throwing or rejecting diagnostic sink cannot change a response", async () => {
		for (const sink of [
			(_event: DiagnosticEvent) => {
				throw new Error("sink down");
			},
			(_event: DiagnosticEvent) => Promise.reject(new Error("sink down")),
		]) {
			const harness = setup({ onDiagnostic: sink });
			const { status, body } = await send(harness, checkPath("globex"), envelope());
			expect([status, body["error"]]).toEqual([403, "forbidden"]);
		}
	});
});

describe("S10 request id generation", () => {
	test("a CSPRNG failure is 500 internal_fault with no request id, never success", async () => {
		for (const randomBytes of [
			() => {
				throw new Error("entropy unavailable");
			},
			() => new Uint8Array(15),
			() => new Uint8Array(17),
			() => [1, 2, 3] as unknown as Uint8Array,
			() => new Uint16Array(16) as unknown as Uint8Array,
		]) {
			const events: DiagnosticEvent[] = [];
			const harness = setup({ randomBytes, onDiagnostic: (event) => void events.push(event) });
			const response = await harness.service.fetch(post(checkPath(), envelope()));
			expect(response.status).toBe(500);
			expect(response.headers.get("x-request-id")).toBeNull();
			const text = await response.text();
			expect(JSON.parse(text)).toEqual({ kind: "no_decision", error: "internal_fault" });
			expect(parseSingleResponse({ status: 500, headers: response.headers, body: text })).toEqual({
				kind: "no_decision",
				error: "internal_fault",
			});
			expect(events).toEqual([{ requestId: "", error: "internal_fault", category: "request_id" }]);
			expect(harness.calls).toHaveLength(0);
		}
	});

	test("an unexpected handler failure is a whole-envelope internal_fault with a request id", async () => {
		const harness = setup();
		const request = post(checkPath(), envelope());
		Object.defineProperty(request, "body", {
			get() {
				throw new Error("platform failure");
			},
		});
		const response = await harness.service.fetch(request);
		expect(response.status).toBe(500);
		const body = (await response.json()) as Record<string, unknown>;
		expect(body).toEqual({
			kind: "no_decision",
			error: "internal_fault",
			requestId: body["requestId"],
		});
		const notARequest = await harness.service.fetch({} as Request);
		expect(notARequest.status).toBe(500);
	});
});

describe("S10 independent SDK response parser", () => {
	test("it accepts every response the service produces", async () => {
		const harness = setup();
		const single = await wire(await harness.service.fetch(post(checkPath(), envelope())));
		expect(parseSingleResponse(single)).toMatchObject({
			kind: "decision",
			allowed: true,
			code: "ALLOWED",
		});
		const refused = await wire(await harness.service.fetch(post(checkPath("globex"), envelope())));
		expect(parseSingleResponse(refused)).toMatchObject({ kind: "no_decision", error: "forbidden" });
		const world: World = {};
		harness.answer = (input): Answer => (input.itemId === "b" ? { kind: "not_found" } : world);
		const batch = await wire(
			await harness.service.fetch(
				post(
					batchPath(),
					batchEnvelope([
						{ id: "a", check: item() },
						{ id: "b", check: item() },
					]),
				),
			),
		);
		const parsed = parseBatchResponse(batch);
		expect(parsed.kind).toBe("batch");
		const batchRefused = await wire(
			await harness.service.fetch(post(batchPath(), batchEnvelope([]), { token: ALICE_TOKEN })),
		);
		expect(parseBatchResponse(batchRefused)).toMatchObject({
			kind: "no_decision",
			error: "malformed_input",
		});
	});

	test("it refuses inconsistent allowed/code, unknown contracts and other inconsistencies", async () => {
		const harness = setup();
		const good = await wire(await harness.service.fetch(post(checkPath(), envelope())));
		const body = JSON.parse(good.body) as Record<string, unknown>;
		const variant = (
			change: (copy: Record<string, unknown>) => void,
			overrides: Partial<{ status: number; media: string; requestIdHeader: string | null }> = {},
		): WireResponse => {
			const copy = JSON.parse(good.body) as Record<string, unknown>;
			change(copy);
			const headers = new Headers({
				"content-type": overrides.media ?? V1_MEDIA_TYPE,
				"cache-control": "no-store",
			});
			const header =
				overrides.requestIdHeader === undefined
					? (body["requestId"] as string)
					: overrides.requestIdHeader;
			if (header !== null) headers.set("x-request-id", header);
			return { status: overrides.status ?? 200, headers, body: JSON.stringify(copy) };
		};
		const refused: WireResponse[] = [
			variant(setPath(["allowed"], false)),
			variant(setPath(["code"], "EXPLICIT_DENY")),
			variant(setPath(["code"], "INVALID_REQUEST")),
			variant(() => undefined, { media: "application/vnd.rolebook.decision-service.v2+json" }),
			variant(() => undefined, { media: "application/json" }),
			variant(setPath(["contract"], "rolebook/decision-service/v2")),
			variant(setPath(["kind"], "maybe")),
			variant(() => undefined, { status: 403 }),
			variant(() => undefined, { requestIdHeader: "0".repeat(32) }),
			variant(() => undefined, { requestIdHeader: null }),
			variant(setPath(["requestId"], "ABC")),
			variant((copy) => {
				delete copy["requestId"];
			}),
			variant(setPath(["policy", "digest"], "xyz")),
			variant(setPath(["consistency", "observedAtMs"], 10 ** 20)),
			variant(setPath(["consistency", "kind"], "snapshot")),
			variant((copy) => {
				const consistency = copy["consistency"] as Record<string, number>;
				consistency["observedAtMs"] = (consistency["evaluatedAtMs"] as number) + 1;
			}),
			variant((copy) => {
				copy["kind"] = "no_decision";
				copy["error"] = "forbidden";
			}),
			variant(
				(copy) => {
					for (const key of Object.keys(copy)) if (key !== "requestId") delete copy[key];
					copy["kind"] = "no_decision";
					copy["error"] = "forbidden";
					copy["allowed"] = false;
				},
				{ status: 403 },
			),
			variant(
				(copy) => {
					for (const key of Object.keys(copy)) if (key !== "requestId") delete copy[key];
					copy["kind"] = "no_decision";
					copy["error"] = "permission_denied";
				},
				{ status: 403 },
			),
			variant(
				(copy) => {
					for (const key of Object.keys(copy)) if (key !== "requestId") delete copy[key];
					copy["kind"] = "no_decision";
					copy["error"] = "forbidden";
				},
				{ status: 503 },
			),
			{ status: 200, headers: new Headers({ "content-type": V1_MEDIA_TYPE }), body: good.body },
			{ status: 200, headers: good.headers, body: "not json" },
			{ status: 200, headers: good.headers, body: "[]" },
		];
		for (const response of refused)
			expect(() => parseSingleResponse(response)).toThrow(SdkResponseError);
		expect(() =>
			parseSingleResponse({
				status: 500,
				headers: new Headers({ "content-type": V1_MEDIA_TYPE, "cache-control": "no-store" }),
				body: JSON.stringify({ kind: "no_decision", error: "forbidden" }),
			}),
		).toThrow(SdkResponseError);
	});

	test("it refuses malformed batch results", async () => {
		const harness = setup();
		const good = await wire(
			await harness.service.fetch(post(batchPath(), batchEnvelope([{ id: "a", check: item() }]))),
		);
		const tamper = (change: (copy: Record<string, unknown>) => void): WireResponse => {
			const copy = JSON.parse(good.body) as Record<string, unknown>;
			change(copy);
			return { status: 200, headers: good.headers, body: JSON.stringify(copy) };
		};
		for (const response of [
			tamper(setPath(["results"], [])),
			tamper((copy) => {
				const results = copy["results"] as unknown[];
				results.push({ ...(results[0] as object) });
			}),
			tamper(setPath(["results", "0", "id"], "bad id")),
			tamper(setPath(["results", "0", "result"], null)),
			tamper(setPath(["results", "0", "result"], { kind: "other" })),
			tamper(setPath(["results", "0", "result"], { kind: "no_decision", error: "forbidden" })),
			tamper(setPath(["extra"], 1)),
			tamper(setPath(["kind"], "decision")),
			{ ...good, status: 207 },
		])
			expect(() => parseBatchResponse(response)).toThrow(SdkResponseError);
		// A batch body is never a valid single response.
		expect(() => parseSingleResponse(good)).toThrow(SdkResponseError);
	});
});
