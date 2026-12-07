import { createHash } from "node:crypto";
import { canonicalPolicyJson, definePolicy, type RolebookPolicy } from "@rolebook/core";
import { createDecisionService } from "../src/index.js";
import type {
	AuthorityLoadInput,
	AuthorityLoadResult,
	AuthorityProvider,
	CredentialGrant,
	CredentialIdentity,
	CredentialVerifier,
	DecisionService,
	DecisionServiceConfig,
	DiagnosticEvent,
	Registry,
	ScopeDeployment,
} from "../src/index.js";

// Test-only demonstration doubles. None of them is a production credential verifier or authority
// adapter, and passing these tests says nothing about a real verifier's or source's correctness.

export const MEDIA = "application/vnd.rolebook.decision-service.v1+json";
export const BASE = "http://decision.test";
export const PROFILE = "rolebook-test/memory-authority/v1";
export const encoder = new TextEncoder();

export const POLICY_DOC = {
	version: "4.0.0",
	resources: {
		organization: { actions: ["read"] },
		workspace: { parent: "organization", actions: ["read", "update"] },
		project: { parent: "workspace", actions: ["read", "update", "delete"] },
	},
	roles: {
		workspace_editor: {
			scope: "workspace",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:update", fields: ["title"] },
				{ effect: "allow", permission: "project:delete" },
				{
					effect: "deny",
					permission: "project:delete",
					where: { fact: "resource.archived", operator: "equals", value: true },
				},
			],
		},
		workspace_blocked: {
			scope: "workspace",
			rules: [{ effect: "deny", permission: "project:read" }],
		},
	},
} as const;

export function p1(value: unknown): Uint8Array {
	return encoder.encode(JSON.stringify(value));
}

export const POLICY_BYTES = p1(POLICY_DOC);
export const COMPILED_POLICY = definePolicy(POLICY_DOC as never) as RolebookPolicy;
export const POLICY_DIGEST = createHash("sha256")
	.update(canonicalPolicyJson(COMPILED_POLICY), "utf8")
	.digest("hex");

/**
 * A controllable clock. `wallQueue`/`monoQueue` override the next readings in order. The service
 * captures these methods at construction, so tests steer readings through fields, never by
 * replacing the methods.
 */
export class FakeClock {
	wall = 1_800_000_000_000;
	mono = 10_000;
	wallQueue: number[] = [];
	monoQueue: unknown[] = [];
	wallFault = false;
	monoFault = false;
	wallReads = 0;
	onWallRead: ((count: number) => void) | undefined;
	wallNowMs = (): number => {
		if (this.wallFault) throw new Error("wall clock offline");
		this.wallReads++;
		this.onWallRead?.(this.wallReads);
		return this.wallQueue.length > 0 ? (this.wallQueue.shift() as number) : this.wall;
	};
	/** Runs once, inside the next monotonic reading, before its value is returned. */
	onNextMonoRead: (() => void) | undefined;
	monoReads = 0;
	monotonicNowMs = (): number => {
		this.monoReads++;
		const hook = this.onNextMonoRead;
		this.onNextMonoRead = undefined;
		hook?.();
		if (this.monoFault) throw new Error("monotonic clock offline");
		return (this.monoQueue.length > 0 ? this.monoQueue.shift() : this.mono) as number;
	};
	advance(ms: number): void {
		this.wall += ms;
		this.mono += ms;
	}
	/**
	 * Runs `effect` at the `n`th wall reading after now. Inside a provider's `load`, the readings
	 * that follow are, in order: freshness validation (1), `evaluatedAt` right after Core (2), and
	 * the final guard (3).
	 */
	atWallRead(n: number, effect: () => void): void {
		const target = this.wallReads + n;
		this.onWallRead = (count) => {
			if (count === target) effect();
		};
	}
}

export interface Deferred<T> {
	readonly promise: Promise<T>;
	resolve(value: T): void;
	reject(error: unknown): void;
}

const pending = new Set<Deferred<never>>();

export function deferred<T>(): Deferred<T> {
	let resolve: (value: T) => void = () => undefined;
	let reject: (error: unknown) => void = () => undefined;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	const entry: Deferred<T> = {
		promise,
		resolve: (value) => {
			pending.delete(entry as unknown as Deferred<never>);
			resolve(value);
		},
		reject: (error) => {
			pending.delete(entry as unknown as Deferred<never>);
			reject(error);
		},
	};
	pending.add(entry as unknown as Deferred<never>);
	return entry;
}

export const ALICE_TOKEN = "Bearer alice-token";
export const BOUND_TOKEN = "Bearer bound-token";
export const GLOBEX_TOKEN = "Bearer globex-token";
export const CHECK_ONLY_TOKEN = "Bearer check-only-token";
export const WRONG_ACTOR_TOKEN = "Bearer wrong-actor-token";

export const IDENTITIES: Readonly<Record<string, CredentialIdentity>> = {
	[ALICE_TOKEN]: { credentialId: "cred-alice", actorId: "svc-alice" },
	[BOUND_TOKEN]: { credentialId: "cred-bound", actorId: "svc-bound" },
	[GLOBEX_TOKEN]: { credentialId: "cred-globex", actorId: "svc-globex" },
	[CHECK_ONLY_TOKEN]: { credentialId: "cred-check", actorId: "svc-check" },
	// The credential is granted, but only to another actor.
	[WRONG_ACTOR_TOKEN]: { credentialId: "cred-alice", actorId: "svc-mallory" },
};

/** A deterministic verifier double over a fixed token table. Not a production verifier. */
export function fakeVerifier(calls: unknown[] = []): CredentialVerifier & { calls: unknown[] } {
	return {
		calls,
		verify: async (input) => {
			calls.push(input);
			const identity =
				input.authorization === undefined ? undefined : IDENTITIES[input.authorization];
			return identity === undefined ? null : { ...identity };
		},
	};
}

export const WS1 = { type: "workspace", id: "ws1" } as const;
export const ORG1 = { type: "organization", id: "org1" } as const;
export const ALICE = { type: "user", id: "alice" } as const;
export const BOB = { type: "user", id: "bob" } as const;
export const P1_REF = { type: "project", id: "p1" } as const;

export function assignment(
	subject: { readonly type: string; readonly id: string },
	role: string,
	scope: { readonly type: string; readonly id: string } = WS1,
	appliesTo: "self" | "descendants" = "descendants",
): unknown {
	return { subject: { ...subject }, role, scope: { resource: { ...scope }, appliesTo } };
}

/** The facts the memory authority answers with. Every field is optional. */
export interface World {
	readonly assignments?: readonly unknown[];
	readonly principals?: readonly unknown[];
	readonly context?: unknown;
	readonly subjectAttributes?: unknown;
	readonly resourceAttributes?: unknown;
	readonly ancestors?: readonly unknown[];
	readonly observedAtMs?: number;
	readonly sourceRevision?: string;
	/** Applied last, to produce deliberately invalid documents. */
	readonly patch?: (document: Record<string, unknown>) => void;
}

export function documentObject(
	input: AuthorityLoadInput,
	world: World,
	clock: FakeClock,
): Record<string, unknown> {
	const subject: Record<string, unknown> = { ...input.subject };
	if (world.subjectAttributes !== undefined) subject["attributes"] = world.subjectAttributes;
	const binding: Record<string, unknown> = {
		subject,
		assignments: world.assignments ?? [assignment(input.subject, "workspace_editor")],
	};
	if (world.principals !== undefined) binding["principals"] = world.principals;
	if (world.context !== undefined) binding["context"] = world.context;
	const document: Record<string, unknown> = {
		authorityProfileId: PROFILE,
		scopeId: input.scopeId,
		modelId: input.modelId,
		policyGeneration: input.policyGeneration,
		policyDigest: input.policyDigest,
		observedAtMs: world.observedAtMs ?? clock.wall,
		sourceRevision: world.sourceRevision ?? "rev-secret-0001",
		complete: true,
		binding,
		resource: {
			ref: { ...input.resource },
			ancestors: world.ancestors ?? [WS1, ORG1],
			attributes: world.resourceAttributes ?? { archived: false },
		},
	};
	world.patch?.(document);
	return document;
}

export type Answer = World | AuthorityLoadResult | Promise<AuthorityLoadResult> | "throw";

export interface Harness {
	readonly service: DecisionService;
	readonly clock: FakeClock;
	readonly calls: AuthorityLoadInput[];
	readonly verifier: CredentialVerifier & { calls: unknown[] };
	readonly diagnostics: DiagnosticEvent[];
	readonly provider: AuthorityProvider;
	/** Replace to script the authority. A World becomes a complete document. */
	answer: (input: AuthorityLoadInput) => Answer;
	registry(overrides?: Partial<{ grants: CredentialGrant[]; scopes: ScopeDeployment[] }>): Registry;
	scope(scopeId: string, overrides?: Partial<ScopeDeployment>): ScopeDeployment;
}

const services = new Set<DecisionService>();

function isLoadResult(value: unknown): value is AuthorityLoadResult {
	return typeof value === "object" && value !== null && "kind" in value;
}

export interface SetupOptions {
	readonly verifier?: CredentialVerifier & { calls: unknown[] };
	readonly maxFactAgeMs?: number;
	readonly randomBytes?: (length: number) => Uint8Array;
	readonly onDiagnostic?: (event: DiagnosticEvent) => void;
	readonly extraConfig?: Record<string, unknown>;
}

let randomCounter = 0;
export function countingRandom(length: number): Uint8Array {
	randomCounter++;
	const bytes = new Uint8Array(length);
	bytes[0] = 0xa5;
	bytes[length - 1] = randomCounter & 0xff;
	bytes[length - 2] = (randomCounter >> 8) & 0xff;
	return bytes;
}

export function setup(options: SetupOptions = {}): Harness {
	const clock = new FakeClock();
	const calls: AuthorityLoadInput[] = [];
	const diagnostics: DiagnosticEvent[] = [];
	const verifier = options.verifier ?? fakeVerifier();
	const state = { answer: (_input: AuthorityLoadInput): Answer => ({}) };
	const provider: AuthorityProvider = {
		load: async (input) => {
			calls.push(input);
			const answer = state.answer(input);
			if (answer === "throw") throw new Error("authority source exploded");
			if (answer instanceof Promise) return answer;
			if (isLoadResult(answer)) return answer;
			return { kind: "complete", bytes: p1(documentObject(input, answer, clock)) };
		},
	};
	const scope = (scopeId: string, overrides: Partial<ScopeDeployment> = {}): ScopeDeployment => ({
		scopeId,
		generation: `${scopeId}-gen-1`,
		modelId: "model-main",
		policyGeneration: "policy-1",
		policyP1: POLICY_BYTES,
		authorityProfileId: PROFILE,
		provider,
		maxFactAgeMs: options.maxFactAgeMs ?? 5000,
		...overrides,
	});
	const registry = (
		overrides: Partial<{ grants: CredentialGrant[]; scopes: ScopeDeployment[] }> = {},
	): Registry => ({
		grants: overrides.grants ?? [
			{
				credentialId: "cred-alice",
				actorId: "svc-alice",
				scopeId: "acme",
				operations: ["check", "check_batch"],
				subjectSelector: { kind: "any_in_scope" },
			},
			{
				credentialId: "cred-bound",
				actorId: "svc-bound",
				scopeId: "acme",
				operations: ["check", "check_batch"],
				subjectSelector: { kind: "bound", subject: { ...ALICE } },
			},
			{
				credentialId: "cred-globex",
				actorId: "svc-globex",
				scopeId: "globex",
				operations: ["check", "check_batch"],
				subjectSelector: { kind: "any_in_scope" },
			},
			{
				credentialId: "cred-check",
				actorId: "svc-check",
				scopeId: "acme",
				operations: ["check"],
				subjectSelector: { kind: "any_in_scope" },
			},
		],
		scopes: overrides.scopes ?? [scope("acme"), scope("globex")],
	});
	const config = {
		clock,
		randomBytes: options.randomBytes ?? countingRandom,
		credentialVerifier: verifier,
		initialRegistry: registry(),
		onDiagnostic:
			options.onDiagnostic ?? ((event: DiagnosticEvent) => void diagnostics.push(event)),
		...options.extraConfig,
	} as DecisionServiceConfig;
	const service = createDecisionService(config);
	services.add(service);
	return {
		service,
		clock,
		calls,
		verifier,
		diagnostics,
		provider,
		get answer() {
			return state.answer;
		},
		set answer(next) {
			state.answer = next;
		},
		registry,
		scope,
	};
}

/** Settles every outstanding deferred and closes every service created by `setup`. */
export async function cleanup(): Promise<void> {
	// Deleting the visited entry during Set iteration is well defined.
	for (const entry of pending) entry.resolve({ kind: "unavailable" } as never);
	const closing = [...services].map((service) => service.close());
	services.clear();
	await Promise.all(closing);
}

export const HEADER = {
	contract: "rolebook/decision-service/v1",
	semanticProfile: "rolebook/core-v4",
	scalarProfile: "rolebook/scalars-p1/v1",
	model: { kind: "current" },
	freshness: { kind: "captured_inputs" },
} as const;

export function item(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return { subject: { ...ALICE }, resource: { ...P1_REF }, action: "read", ...overrides };
}

export function envelope(check: unknown = item()): Record<string, unknown> {
	return { ...HEADER, check };
}

export function batchEnvelope(checks: readonly unknown[]): Record<string, unknown> {
	return { ...HEADER, checks };
}

export const checkPath = (scope = "acme"): string => `/v1/scopes/${scope}/decisions:check`;
export const batchPath = (scope = "acme"): string => `/v1/scopes/${scope}/decisions:checkBatch`;

export interface PostOptions {
	readonly token?: string | null;
	readonly headers?: Readonly<Record<string, string>>;
	readonly omit?: readonly string[];
	readonly method?: string;
	readonly signal?: AbortSignal;
	readonly url?: string;
}

export function post(path: string, body: unknown, options: PostOptions = {}): Request {
	const headers = new Headers({ "content-type": MEDIA });
	if (options.token !== null) headers.set("authorization", options.token ?? ALICE_TOKEN);
	for (const [name, value] of Object.entries(options.headers ?? {})) headers.set(name, value);
	for (const name of options.omit ?? []) headers.delete(name);
	const method = options.method ?? "POST";
	const raw =
		body instanceof Uint8Array || body instanceof ReadableStream || typeof body === "string"
			? body
			: JSON.stringify(body);
	const init: Record<string, unknown> = { method, headers };
	if (method !== "GET" && method !== "HEAD") {
		init["body"] = raw;
		init["duplex"] = "half";
	}
	if (options.signal !== undefined) init["signal"] = options.signal;
	return new Request(options.url ?? BASE + path, init as RequestInit);
}

export async function json(response: Response): Promise<Record<string, unknown>> {
	return JSON.parse(await response.text()) as Record<string, unknown>;
}

export async function send(
	harness: Harness,
	path: string,
	body: unknown,
	options: PostOptions = {},
): Promise<{ status: number; body: Record<string, unknown>; response: Response }> {
	const response = await harness.service.fetch(post(path, body, options));
	return { status: response.status, body: await json(response), response };
}

export const sleep = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));

export async function until(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) throw new Error("condition not reached in time");
		await sleep(2);
	}
}

/** A stream that yields the given chunks, then optionally hangs instead of closing. */
export function chunkStream(
	chunks: readonly Uint8Array[],
	options: { readonly hang?: boolean; readonly onCancel?: () => void } = {},
): ReadableStream<Uint8Array> {
	let index = 0;
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			if (index < chunks.length) {
				controller.enqueue(chunks[index++] as Uint8Array);
				return;
			}
			if (options.hang) return new Promise<void>(() => undefined);
			controller.close();
			return;
		},
		cancel() {
			options.onCancel?.();
		},
	});
}

export function decision(body: Record<string, unknown>): { allowed: unknown; code: unknown } {
	return { allowed: body["allowed"], code: body["code"] };
}
