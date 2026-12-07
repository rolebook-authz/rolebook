// An independent reference parser for decision-service v1 responses, written from the
// specification without importing the service source. It is a contract fixture for the S10
// acceptance family and for later SDKs, not a client product: it performs no HTTP. Everything it
// cannot prove consistent is an SdkResponseError, never a denial.

export const V1_MEDIA_TYPE = "application/vnd.rolebook.decision-service.v1+json";

const STATUS_BY_ERROR: Readonly<Record<string, number>> = {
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
};

const ITEM_ERRORS = new Set([
	"subject_or_resource_unavailable",
	"authority_unavailable",
	"authority_invalid",
	"scope_busy",
	"deadline_exceeded",
	"internal_fault",
]);

const CODES = new Set(["ALLOWED", "EXPLICIT_DENY", "NOT_GRANTED"]);

export class SdkResponseError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SdkResponseError";
	}
}

export interface ParsedDecision {
	readonly kind: "decision";
	readonly allowed: boolean;
	readonly code: "ALLOWED" | "EXPLICIT_DENY" | "NOT_GRANTED";
	readonly policy: {
		readonly modelId: string;
		readonly policyGeneration: string;
		readonly digest: string;
	};
	readonly consistency: {
		readonly kind: "captured_inputs";
		readonly observedAtMs: number;
		readonly evaluatedAtMs: number;
	};
}
export interface ParsedNoDecision {
	readonly kind: "no_decision";
	readonly error: string;
}
export type ParsedSingle = (ParsedDecision | ParsedNoDecision) & { readonly requestId?: string };
export type ParsedBatch =
	| {
			readonly kind: "batch";
			readonly requestId: string;
			readonly results: readonly {
				readonly id: string;
				readonly result: ParsedDecision | ParsedNoDecision;
			}[];
	  }
	| (ParsedNoDecision & { readonly requestId?: string });

export interface WireResponse {
	readonly status: number;
	readonly headers: { get(name: string): string | null };
	readonly body: string;
}

function fail(message: string): never {
	throw new SdkResponseError(message);
}

function object(value: unknown, keys: readonly string[], where: string): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value))
		fail(`${where}: not an object`);
	const record = value as Record<string, unknown>;
	const actual = Object.keys(record).sort();
	const expected = [...keys].sort();
	if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index]))
		fail(`${where}: unexpected members`);
	return record;
}

function nonNegativeInteger(value: unknown, where: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
		fail(`${where}: not an integer`);
	return value;
}

function ascii(value: unknown, where: string): string {
	if (typeof value !== "string" || !/^[\x20-\x7e]{1,128}$/.test(value)) fail(`${where}: not ASCII`);
	return value;
}

function parseDecision(
	value: Record<string, unknown>,
	extra: readonly string[],
	where: string,
): ParsedDecision {
	const record = object(
		value,
		["kind", "allowed", "code", "policy", "consistency", ...extra],
		where,
	);
	const { allowed, code } = record;
	if (typeof allowed !== "boolean") fail(`${where}: allowed is not boolean`);
	if (typeof code !== "string" || !CODES.has(code)) fail(`${where}: unknown decision code`);
	if (allowed !== (code === "ALLOWED")) fail(`${where}: allowed contradicts code`);
	const policy = object(
		record["policy"],
		["modelId", "policyGeneration", "digest"],
		`${where}.policy`,
	);
	const digest = policy["digest"];
	if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) fail(`${where}: bad digest`);
	const consistency = object(
		record["consistency"],
		["kind", "observedAtMs", "evaluatedAtMs"],
		`${where}.consistency`,
	);
	if (consistency["kind"] !== "captured_inputs") fail(`${where}: unknown consistency`);
	const observedAtMs = nonNegativeInteger(consistency["observedAtMs"], `${where}.observedAtMs`);
	const evaluatedAtMs = nonNegativeInteger(consistency["evaluatedAtMs"], `${where}.evaluatedAtMs`);
	if (observedAtMs > evaluatedAtMs) fail(`${where}: observed after evaluated`);
	return {
		kind: "decision",
		allowed,
		code: code as ParsedDecision["code"],
		policy: {
			modelId: ascii(policy["modelId"], `${where}.modelId`),
			policyGeneration: ascii(policy["policyGeneration"], `${where}.policyGeneration`),
			digest,
		},
		consistency: { kind: "captured_inputs", observedAtMs, evaluatedAtMs },
	};
}

function parseNoDecision(
	value: Record<string, unknown>,
	extra: readonly string[],
	where: string,
): ParsedNoDecision {
	const record = object(value, ["kind", "error", ...extra], where);
	const error = record["error"];
	if (typeof error !== "string" || !Object.hasOwn(STATUS_BY_ERROR, error))
		fail(`${where}: unknown error code`);
	return { kind: "no_decision", error };
}

function envelope(response: WireResponse): { record: Record<string, unknown>; requestId?: string } {
	const media = response.headers.get("content-type");
	if (media === null || media.toLowerCase() !== V1_MEDIA_TYPE)
		fail("unknown contract or media type");
	if (response.headers.get("cache-control") !== "no-store") fail("response is cacheable");
	// Zero or one Content-Encoding, and only identity. Repeated headers are joined by Headers, so
	// a repeated identity is refused too.
	const encoding = response.headers.get("content-encoding");
	if (encoding !== null && encoding.toLowerCase() !== "identity")
		fail("unsupported content encoding");
	let parsed: unknown;
	try {
		parsed = JSON.parse(response.body);
	} catch {
		fail("body is not JSON");
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
		fail("body is not an object");
	const record = parsed as Record<string, unknown>;
	const header = response.headers.get("x-request-id");
	if (!("requestId" in record)) {
		// The single documented exception: no request ID could be generated.
		if (response.status !== 500 || record["error"] !== "internal_fault" || header !== null)
			fail("missing requestId");
		return { record };
	}
	const requestId = record["requestId"];
	if (typeof requestId !== "string" || !/^[0-9a-f]{32}$/.test(requestId)) fail("bad requestId");
	if (header !== requestId) fail("X-Request-Id disagrees with body");
	return { record, requestId };
}

function noDecisionWithStatus(
	record: Record<string, unknown>,
	requestId: string | undefined,
	status: number,
): ParsedNoDecision & { readonly requestId?: string } {
	const parsed = parseNoDecision(record, requestId === undefined ? [] : ["requestId"], "response");
	if (STATUS_BY_ERROR[parsed.error] !== status) fail("status disagrees with error");
	return requestId === undefined ? parsed : { ...parsed, requestId };
}

export function parseSingleResponse(response: WireResponse): ParsedSingle {
	const { record, requestId } = envelope(response);
	if (record["kind"] === "decision") {
		if (response.status !== 200 || requestId === undefined) fail("decision with non-200 status");
		return { ...parseDecision(record, ["requestId"], "response"), requestId };
	}
	if (record["kind"] === "no_decision")
		return noDecisionWithStatus(record, requestId, response.status);
	return fail("unknown response kind");
}

export function parseBatchResponse(response: WireResponse): ParsedBatch {
	const { record, requestId } = envelope(response);
	if (record["kind"] === "no_decision")
		return noDecisionWithStatus(record, requestId, response.status);
	if (record["kind"] !== "batch" || response.status !== 200 || requestId === undefined)
		fail("unknown batch response");
	const batch = object(record, ["kind", "requestId", "results"], "batch");
	const results = batch["results"];
	if (!Array.isArray(results) || results.length < 1 || results.length > 100) fail("bad results");
	const seen = new Set<string>();
	return {
		kind: "batch",
		requestId,
		results: results.map((entry: unknown, index) => {
			const where = `results[${index}]`;
			const outer = object(entry, ["id", "result"], where);
			const id = outer["id"];
			if (typeof id !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(id) || seen.has(id))
				fail(`${where}: bad id`);
			seen.add(id);
			const inner = outer["result"];
			if (inner === null || typeof inner !== "object") fail(`${where}: bad result`);
			const result = inner as Record<string, unknown>;
			if (result["kind"] === "decision") return { id, result: parseDecision(result, [], where) };
			if (result["kind"] !== "no_decision") fail(`${where}: unknown result kind`);
			const parsed = parseNoDecision(result, [], where);
			if (!ITEM_ERRORS.has(parsed.error)) fail(`${where}: error is not an item error`);
			return { id, result: parsed };
		}),
	};
}

export async function wire(response: Response): Promise<WireResponse> {
	return { status: response.status, headers: response.headers, body: await response.text() };
}
