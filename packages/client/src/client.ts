import type {
	HttpInspectionResult,
	WireAccessListingUnavailableReason,
	WireAccessiblePage,
	WireHierarchyUnavailableReason,
	WireMutationResult,
	WireRef,
	WireResourcePermissionsResult,
	WireSharingDecision,
} from "@rolebook/http";
import {
	encodeRequestBody,
	isValidResult,
	matchesSchema,
	parseStrictJson,
	reviveResult,
	type SharingCommandOperation,
	type SharingOperation,
	type SharingSchemaName,
	type WireErrorCode,
	type WireIssue,
} from "@rolebook/http";
import type {
	ActionFor,
	ResourceKey,
	ResourceType,
	RoleFor,
	SharingCommand,
	SharingResourceConfigurations,
} from "@rolebook/sharing";
import {
	AccessibleListingError,
	AccessListingUnavailableError,
	type AccessibleListingErrorCode,
	AuditHistoryError,
	type AuditHistoryErrorCode,
	HierarchyUnavailableError,
	AuditUnavailableError,
	InvalidCursorError,
	SharingHttpError,
} from "./errors.js";
import type {
	ClientAccessDescriptionDetailsResult,
	ClientInheritedAccessDescriptionResult,
	ClientAccessDescriptionResult,
	ClientAuditHistoryResult,
} from "./types.js";

export interface SharingClientOptions {
	/** "/api/sharing" or "https://app.example.com/api/sharing"; one trailing "/" is removed. */
	readonly baseUrl: string;
	readonly fetch?: (input: string, init: RequestInit) => Promise<Response>;
	readonly headers?: SharingHeadersInit | (() => SharingHeadersInit | Promise<SharingHeadersInit>);
	readonly credentials?: SharingCredentials;
	/**
	 * Milliseconds each call may take, from sending the request to reading the whole response.
	 * Default 10000, the default of the Python, Go and Rust SDKs. An integer from 1 to 2147483647.
	 * A call that runs out of time rejects with `SharingHttpError` code `"TIMEOUT"` and status 0.
	 */
	readonly timeoutMs?: number;
	/**
	 * The largest response body the client reads, in bytes. Default 4194304 (4 MiB), the default of
	 * the Python, Go and Rust SDKs. An integer from 1 to 67108864. A larger body rejects with
	 * `SharingHttpError` code `"UNEXPECTED_RESPONSE"`.
	 */
	readonly maxResponseBytes?: number;
}

/** The default `timeoutMs`: 10 seconds, as in the Python, Go and Rust SDKs. */
export const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

/** The default `maxResponseBytes`: 4 MiB, as in the Python, Go and Rust SDKs. */
export const DEFAULT_MAX_RESPONSE_BYTES = 4_194_304;
const MAX_RESPONSE_BYTES_CEILING = 67_108_864;

/**
 * The package tsconfig has `types: ["node"]` and no DOM lib. @types/node declares Headers, Request,
 * RequestInit and Response, but not HeadersInit or RequestCredentials, so the client declares its own.
 * Keep the tsconfig unchanged.
 */
export type SharingHeadersInit =
	| Headers
	| readonly (readonly [string, string])[]
	| Readonly<Record<string, string>>;

export type SharingCredentials = "omit" | "same-origin" | "include";

export interface SharingClient<TResources extends SharingResourceConfigurations> {
	readonly delegated: {
		check(
			input: import("@rolebook/http").DelegatedCheckRequest,
		): Promise<import("@rolebook/http").DelegatedCheckResult>;
		issueRoot(
			input: import("@rolebook/http").DelegatedIssueRootRequest,
		): Promise<import("@rolebook/http").GrantWriteResult>;
		issueChild(
			input: import("@rolebook/http").DelegatedIssueChildRequest,
		): Promise<import("@rolebook/http").GrantWriteResult>;
		narrow(
			input: import("@rolebook/http").DelegatedNarrowRequest,
		): Promise<import("@rolebook/http").GrantWriteResult>;
		revoke(
			input: import("@rolebook/http").DelegatedRevokeRequest,
		): Promise<import("@rolebook/http").GrantWriteResult>;
		listGrants(
			input: import("@rolebook/http").DelegatedListGrantsRequest,
		): Promise<import("@rolebook/http").GrantListResult>;
		resolveOutcome(
			input: import("@rolebook/http").DelegatedResolveOutcomeRequest,
		): Promise<import("@rolebook/http").AttemptResult>;
	};
	authorize<TType extends ResourceType<TResources>>(input: {
		readonly resource: ResourceKey<TType>;
		readonly action: ActionFor<TResources, TType>;
	}): Promise<WireSharingDecision>;
	permissions<TType extends ResourceType<TResources>>(input: {
		readonly resource: ResourceKey<TType>;
	}): Promise<WireResourcePermissionsResult<ActionFor<TResources, TType>, TType>>;
	describeAccess<TType extends ResourceType<TResources>>(input: {
		readonly resource: ResourceKey<TType>;
	}): Promise<ClientAccessDescriptionResult<RoleFor<TResources, TType>, TType>>;
	describeInheritedAccess<TType extends ResourceType<TResources>>(input: {
		readonly resource: ResourceKey<TType>;
	}): Promise<ClientInheritedAccessDescriptionResult<RoleFor<TResources, TType>, TType>>;
	/**
	 * The direct description and the inherited rows in one answer, with direct members and
	 * pending invitations able to carry `roleUnavailable: true` (the same inspection permission
	 * as `describeInheritedAccess`). A server that predates the operation rejects with
	 * `SharingHttpError` 404 `UNKNOWN_OPERATION`.
	 */
	describeAccessDetails<TType extends ResourceType<TResources>>(input: {
		readonly resource: ResourceKey<TType>;
	}): Promise<ClientAccessDescriptionDetailsResult<RoleFor<TResources, TType>, TType>>;
	listAccessible<TType extends ResourceType<TResources>>(input: {
		readonly type: TType;
		readonly action: ActionFor<TResources, TType>;
		readonly limit: number;
		readonly cursor?: string;
	}): Promise<WireAccessiblePage<TType>>;
	auditHistory<TType extends ResourceType<TResources>>(input: {
		readonly resource: ResourceKey<TType>;
		readonly limit: number;
		readonly cursor?: string;
	}): Promise<ClientAuditHistoryResult<TType>>;
	/**
	 * Applies one command. A command with `expectedSharingRevision` is sent as
	 * `sharing.executeIfUnchanged`: it applies only while the resource's sharing revision is still
	 * that value, checked in the same commit, and otherwise resolves to `SHARING_REVISION_CHANGED`.
	 * A server that predates the precondition, or a newer one whose sharing runtime does not declare
	 * `conditionalExecution`, rejects with `SharingHttpError` 404 `UNKNOWN_OPERATION` and applies
	 * nothing; the command is never run unconditionally.
	 */
	execute<TType extends ResourceType<TResources>>(
		command: SharingCommand<TResources, TType>,
	): Promise<WireMutationResult>;
	/**
	 * Privileged current-state inspection: why `subject` (default: the authenticated actor) is or
	 * is not allowed `action` on the resource, optionally on one concrete `field`. Resolves to the
	 * explanation, or to one of the four fixed failures the server sends with HTTP 400, 404, 429,
	 * and 503. Every other response, including a 404 or 200 body that is not exactly the contract,
	 * rejects with the usual `SharingHttpError`. The result is never a permission.
	 */
	explain<TType extends ResourceType<TResources>>(input: {
		readonly resource: ResourceKey<TType>;
		readonly action: ActionFor<TResources, TType>;
		readonly subject?: WireRef;
		readonly field?: string;
	}): Promise<HttpInspectionResult>;
}

const LISTING_CODES: ReadonlySet<string> = new Set([
	"INVALID_LIMIT",
	"UNKNOWN_RESOURCE_TYPE",
	"UNKNOWN_ACTION",
	"TOO_MANY_ASSIGNMENTS",
]);
const AUDIT_CODES: ReadonlySet<string> = new Set(["INVALID_LIMIT", "UNKNOWN_RESOURCE_TYPE"]);

/**
 * The statuses `sharing.explain` answers with a fixed failure body, the schema that body must
 * match exactly, and the result it becomes. No other status or body is ever an inspection result.
 */
const INSPECTION_FAILURES: ReadonlyMap<
	number,
	{
		readonly schema: SharingSchemaName;
		readonly code: Extract<HttpInspectionResult, { readonly ok: false }>["code"];
	}
> = new Map([
	[400, { schema: "ExplainInvalidRequest", code: "INVALID_REQUEST" }],
	[404, { schema: "ExplainNotFoundOrDenied", code: "NOT_FOUND_OR_DENIED" }],
	[429, { schema: "ExplainRateLimited", code: "RATE_LIMITED" }],
	[503, { schema: "ExplainUnavailable", code: "INSPECTION_UNAVAILABLE" }],
]);

/** The inspection failure a non-200 response is, when its status and body match exactly. */
function inspectionFailure(status: number, text: string): HttpInspectionResult | undefined {
	const failure = INSPECTION_FAILURES.get(status);
	if (failure === undefined) return undefined;
	const parsed = parseStrictJson(text);
	if (!parsed.ok || !matchesSchema(failure.schema, parsed.value)) return undefined;
	return { ok: false, code: failure.code };
}
interface ErrorBody {
	readonly error: {
		readonly code: WireErrorCode;
		readonly message: string;
		readonly issues?: readonly WireIssue[];
		/** Correlated with `code` by the `Error` schema: each unavailability has its own reasons. */
		readonly reason?: WireAccessListingUnavailableReason | WireHierarchyUnavailableReason;
	};
}

function unexpected(status: number): SharingHttpError {
	return new SharingHttpError(
		status,
		"UNEXPECTED_RESPONSE",
		"Unexpected response from the sharing server",
	);
}

/** The error object of a body that matches the contract's `Error` schema exactly, or undefined. */
function readError(text: string): ErrorBody["error"] | undefined {
	const parsed = parseStrictJson(text);
	if (!parsed.ok || !matchesSchema("Error", parsed.value)) return undefined;
	const error = (parsed.value as ErrorBody).error;
	// A reason belongs to the two unavailabilities and only to them: any other pairing is malformed.
	const reasoned =
		error.code === "ACCESS_LISTING_UNAVAILABLE" || error.code === "HIERARCHY_UNAVAILABLE";
	if (reasoned !== ("reason" in error && error.reason !== undefined)) return undefined;
	return error;
}

/**
 * The HTTP 200 result, or a thrown `SharingHttpError` `UNEXPECTED_RESPONSE`. Anything that is not
 * strict JSON matching the operation's result schema is refused, so an HTML login page, a body of
 * the wrong shape, or `{"allowed":"false"}` is never returned as a decision.
 */
function readResult(operation: SharingOperation, text: string, issuing?: boolean): unknown {
	const parsed = parseStrictJson(text);
	if (!parsed.ok || !isValidResult(operation, parsed.value)) throw unexpected(200);
	if (issuing !== undefined) {
		const result = parsed.value as WireMutationResult;
		if (result.ok && (issuing && result.code === "APPLIED") !== Object.hasOwn(result, "invitation"))
			throw unexpected(200);
	}
	return reviveResult(operation, parsed.value);
}

function fail(operation: SharingOperation, status: number, text: string): never {
	const error = readError(text);
	if (error === undefined) throw unexpected(status);
	if (status === 400 && error.code === "INVALID_CURSOR")
		throw new InvalidCursorError(error.message);
	if (status === 400 && operation === "sharing.listAccessible" && LISTING_CODES.has(error.code)) {
		throw new AccessibleListingError(error.code as AccessibleListingErrorCode, error.message);
	}
	if (
		status === 503 &&
		operation === "sharing.listAccessible" &&
		error.code === "ACCESS_LISTING_UNAVAILABLE" &&
		error.reason !== undefined
	)
		throw new AccessListingUnavailableError(
			error.reason as WireAccessListingUnavailableReason,
			error.message,
		);
	if (status === 503 && error.code === "AUDIT_UNAVAILABLE")
		throw new AuditUnavailableError(error.message);
	if (status === 503 && error.code === "HIERARCHY_UNAVAILABLE" && error.reason !== undefined)
		throw new HierarchyUnavailableError(
			error.reason as WireHierarchyUnavailableReason,
			error.message,
		);
	if (status === 400 && operation === "sharing.auditHistory" && AUDIT_CODES.has(error.code)) {
		throw new AuditHistoryError(error.code as AuditHistoryErrorCode, error.message);
	}
	throw new SharingHttpError(status, error.code, error.message, error.issues);
}

/**
 * The operation a command is sent as. A precondition key anywhere on the command, even with a
 * malformed or `undefined` value, goes to `sharing.executeIfUnchanged`, which the server refuses
 * rather than applies unconditionally; only a command without the key is `sharing.execute`.
 */
function commandOperation(command: unknown): SharingCommandOperation {
	return typeof command === "object" && command !== null && "expectedSharingRevision" in command
		? "sharing.executeIfUnchanged"
		: "sharing.execute";
}

export function createSharingClient<
	TResources extends SharingResourceConfigurations = SharingResourceConfigurations,
>(options: SharingClientOptions): SharingClient<TResources> {
	if (typeof options.baseUrl !== "string" || options.baseUrl.length === 0) {
		throw new TypeError("baseUrl must be a non-empty string");
	}
	if (options.fetch !== undefined && typeof options.fetch !== "function") {
		throw new TypeError("fetch must be a function");
	}
	const base = options.baseUrl.endsWith("/") ? options.baseUrl.slice(0, -1) : options.baseUrl;
	const fetchImpl =
		options.fetch ?? ((input: string, init: RequestInit) => globalThis.fetch(input, init));
	const credentials = options.credentials ?? "same-origin";
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
		throw new TypeError("timeoutMs must be an integer from 1 to 2147483647");
	}
	const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
	if (
		!Number.isInteger(maxResponseBytes) ||
		maxResponseBytes < 1 ||
		maxResponseBytes > MAX_RESPONSE_BYTES_CEILING
	) {
		throw new TypeError("maxResponseBytes must be an integer from 1 to 67108864");
	}

	/** Stop reading a response the client is about to reject. Never awaited: the source decides when cancel settles. */
	function discard(response: Response, reason?: unknown): void {
		try {
			void response.body?.cancel(reason).catch(() => {});
		} catch {}
	}

	/**
	 * The body as text, read no further than `maxResponseBytes` and no longer than `signal` allows.
	 * Cancelling on abort settles a stalled read even when the source ignores the signal.
	 */
	async function readBounded(
		response: Response,
		signal: AbortSignal,
		checkTime: () => void,
	): Promise<string> {
		const tooLarge = (): SharingHttpError =>
			new SharingHttpError(
				response.status,
				"UNEXPECTED_RESPONSE",
				`The sharing response is larger than ${maxResponseBytes} bytes`,
			);
		const declared = Number(response.headers.get("content-length") ?? "");
		if (Number.isFinite(declared) && declared > maxResponseBytes) {
			discard(response);
			throw tooLarge();
		}
		if (response.body === null) return "";
		const reader = response.body.getReader();
		const decoder = new TextDecoder("utf-8", { fatal: true });
		let received = 0;
		let text = "";
		// Never awaited: the source decides when its cancel settles, if it ever does.
		const cancel = (): void => {
			try {
				void reader.cancel(signal.reason).catch(() => {});
			} catch {}
		};
		const decode = (chunk?: Uint8Array): string => {
			try {
				return chunk === undefined ? decoder.decode() : decoder.decode(chunk, { stream: true });
			} catch {
				cancel();
				throw unexpected(response.status);
			}
		};
		signal.addEventListener("abort", cancel, { once: true });
		try {
			for (;;) {
				const { done, value } = await reader.read();
				// A cancelled read reports `done`, which must not pass for the end of the body.
				checkTime();
				if (signal.aborted) throw signal.reason;
				if (done) return text + decode();
				received += value.byteLength;
				if (received > maxResponseBytes) {
					try {
						void reader.cancel().catch(() => {});
					} catch {}
					throw tooLarge();
				}
				text += decode(value);
			}
		} finally {
			signal.removeEventListener("abort", cancel);
			reader.releaseLock();
		}
	}

	async function exchange(
		url: string,
		init: RequestInit,
		signal: AbortSignal,
		checkTime: () => void,
	): Promise<{ readonly status: number; readonly text: string }> {
		const response = await fetchImpl(url, { ...init, signal });
		// A custom `fetch` that ignores the signal can answer after the deadline settled the call.
		checkTime();
		if (signal.aborted) {
			discard(response, signal.reason);
			throw signal.reason;
		}
		// `redirect: "error"` makes the platform fetch refuse a redirect before it re-sends the
		// headers and body. This check covers a custom `fetch` that follows or returns one anyway.
		if (response.redirected || (response.status >= 300 && response.status < 400)) {
			discard(response);
			throw new SharingHttpError(
				response.status,
				"UNEXPECTED_RESPONSE",
				"The sharing server answered with a redirect, which the client does not follow",
			);
		}
		return { status: response.status, text: await readBounded(response, signal, checkTime) };
	}

	/**
	 * One exchange under the deadline. The signal asks `fetch` to stop, and the race settles the
	 * call on time even when a custom `fetch` ignores the signal; a late response is cancelled.
	 */
	async function exchangeWithin(
		url: string,
		init: RequestInit,
	): Promise<{ readonly status: number; readonly text: string }> {
		const controller = new AbortController();
		const started = performance.now();
		const expire = () =>
			controller.abort(
				new SharingHttpError(
					0,
					"TIMEOUT",
					`The sharing request did not complete within ${timeoutMs} ms`,
				),
			);
		// A resolved fetch or stream may keep running before a due timer gets a turn.
		const checkTime = () => {
			if (performance.now() - started >= timeoutMs) expire();
		};
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				expire();
				reject(controller.signal.reason);
			}, timeoutMs);
		});
		try {
			const result = await Promise.race([
				exchange(url, init, controller.signal, checkTime),
				deadline,
			]);
			checkTime();
			if (controller.signal.aborted) throw controller.signal.reason;
			return result;
		} catch (error) {
			checkTime();
			throw controller.signal.aborted ? controller.signal.reason : error;
		} finally {
			clearTimeout(timer);
		}
	}

	async function send(
		operation: SharingOperation,
		input: unknown,
	): Promise<{
		readonly status: number;
		readonly text: string;
		readonly issuing: boolean | undefined;
	}> {
		// Encoded before the first await, so a caller that reuses its input cannot change this request.
		const body = encodeRequestBody(operation, input);
		// `JSON.stringify` returns `undefined`, without throwing, when `toJSON` does.
		if (typeof body !== "string") throw new TypeError("Request body must serialize to JSON.");
		// Inspect the exact command that was encoded, even if a getter or a caller changes it later.
		const issuing =
			operation === "sharing.execute" || operation === "sharing.executeIfUnchanged"
				? (JSON.parse(body) as { command?: { kind?: unknown } }).command?.kind === "issueInvitation"
				: undefined;
		const supplied =
			typeof options.headers === "function" ? await options.headers() : options.headers;
		const headers = new Headers(supplied as ConstructorParameters<typeof Headers>[0]);
		headers.set("content-type", "application/json");
		const result = await exchangeWithin(`${base}/v1/${operation}`, {
			method: "POST",
			headers,
			body,
			credentials,
			// A redirect to another origin would re-send credentials, and a body that can hold an
			// invitation token. The Python, Go and Rust SDKs refuse redirects too.
			redirect: "error",
		});
		return { ...result, issuing };
	}

	async function call<T>(operation: SharingOperation, input: unknown): Promise<T> {
		const { status, text, issuing } = await send(operation, input);
		if (status === 200) return readResult(operation, text, issuing) as T;
		fail(operation, status, text);
	}

	/**
	 * `sharing.explain`: the 200 must match `ExplainResult` exactly, and each of the four failure
	 * statuses must carry exactly its fixed body. Anything else takes the ordinary error path.
	 */
	async function explain(input: unknown): Promise<HttpInspectionResult> {
		const { status, text } = await send("sharing.explain", input);
		if (status === 200) return readResult("sharing.explain", text) as HttpInspectionResult;
		const failure = inspectionFailure(status, text);
		if (failure !== undefined) return failure;
		fail("sharing.explain", status, text);
	}

	const client: SharingClient<TResources> = {
		delegated: {
			check: (input) => call("sharing.delegated.check", input),
			issueRoot: (input) => call("sharing.delegated.issueRoot", input),
			issueChild: (input) => call("sharing.delegated.issueChild", input),
			narrow: (input) => call("sharing.delegated.narrow", input),
			revoke: (input) => call("sharing.delegated.revoke", input),
			listGrants: (input) => call("sharing.delegated.listGrants", input),
			resolveOutcome: (input) => call("sharing.delegated.resolveOutcome", input),
		},
		authorize: (input) => call("sharing.authorize", input),
		permissions: (input) => call("sharing.permissions", input),
		describeInheritedAccess: (input) => call("sharing.describeInheritedAccess", input),
		describeAccessDetails: (input) => call("sharing.describeAccessDetails", input),
		describeAccess: (input) => call("sharing.describeAccess", input),
		listAccessible: (input) => call("sharing.listAccessible", input),
		auditHistory: (input) => call("sharing.auditHistory", input),
		execute: (command) => call(commandOperation(command), command),
		explain: (input) => explain(input),
	};
	return Object.freeze(client);
}

/** A fresh idempotency key for one user intent: crypto.randomUUID(). Reuse it when retrying that intent. */
export function createIdempotencyKey(): string {
	return crypto.randomUUID();
}
