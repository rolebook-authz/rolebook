import type { WireMutationResult, WireResourcePermissionsResult } from "@rolebook/client";
import type { SharingKitClient } from "../src/core/client.js";
import type { IntentLockManager, IntentWebStorage } from "../src/core/intent-store.js";
import type { SharingScope } from "../src/core/scope.js";

export const scope: SharingScope = Object.freeze({
	actor: "user:owner",
	tenant: "tenant_a",
	policy: "p1",
});
export const project = Object.freeze({ type: "project", id: "project_1" });

export interface Deferred<T> {
	readonly promise: Promise<T>;
	resolve(value: T): void;
	reject(error: unknown): void;
}

export function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** A thrown error shaped like `SharingHttpError` from `@rolebook/client`. */
export function httpError(status: number, code: string): Error {
	const error = new Error("server text that must never be shown") as Error & {
		status: number;
		code: string;
	};
	error.name = "SharingHttpError";
	error.status = status;
	error.code = code;
	return error;
}

export const APPLIED: WireMutationResult = Object.freeze({
	ok: true,
	code: "APPLIED",
	sharingRevision: "2",
});
export const ALREADY: WireMutationResult = Object.freeze({
	ok: true,
	code: "ALREADY_APPLIED",
	sharingRevision: "2",
});

type ExecuteAnswer = WireMutationResult | Error | Promise<WireMutationResult>;

/**
 * A scripted client. `execute` answers from `answers` in order (an `Error` is thrown), and records
 * every command it was sent, exactly as received.
 */
export function scriptedClient(
	answers: ExecuteAnswer[] = [],
	options: { permissions?: () => Promise<WireResourcePermissionsResult> } = {},
): SharingKitClient & { readonly sent: unknown[] } {
	const sent: unknown[] = [];
	return {
		sent,
		async execute(command) {
			sent.push(structuredClone(command));
			const answer = answers.shift() ?? APPLIED;
			if (answer instanceof Error) throw answer;
			return answer;
		},
		async permissions({ resource }) {
			if (options.permissions !== undefined) return options.permissions();
			return {
				ok: true,
				code: "EVALUATED",
				permissions: { resource, sharingRevision: "1", allowed: {}, decisions: {} },
			};
		},
		async describeAccess() {
			return { ok: false, code: "NOT_FOUND_OR_DENIED" };
		},
		async auditHistory() {
			return { ok: false, code: "NOT_FOUND_OR_DENIED" };
		},
	};
}

/** Web Storage over a Map, shared by every "tab" given the same object. */
export function mapStorage(): IntentWebStorage & { readonly values: Map<string, string> } {
	const values = new Map<string, string>();
	return {
		values,
		get length() {
			return values.size;
		},
		key: (index) => [...values.keys()][index] ?? null,
		getItem: (key) => values.get(key) ?? null,
		setItem: (key, value) => {
			values.set(key, String(value));
		},
		removeItem: (key) => {
			values.delete(key);
		},
	};
}

/**
 * An exclusive Web Locks manager shared by every "tab" given the same object: FIFO per name, the
 * next holder starts only after the previous callback's promise settles. Every grant is deferred
 * to a later macrotask so callers interleave as they would across tabs.
 */
export function sharedLocks(): IntentLockManager & { readonly granted: string[] } {
	const tails = new Map<string, Promise<void>>();
	const granted: string[] = [];
	return {
		granted,
		request<T>(
			name: string,
			_options: { readonly mode: "exclusive" },
			callback: () => Promise<T> | T,
		) {
			const previous = tails.get(name) ?? Promise.resolve();
			const run = previous.then(
				() =>
					new Promise<T>((resolve, reject) => {
						setTimeout(() => {
							granted.push(name);
							Promise.resolve().then(callback).then(resolve, reject);
						}, 0);
					}),
			);
			tails.set(
				name,
				run.then(
					() => undefined,
					() => undefined,
				),
			);
			return run;
		},
	};
}

/** Hide a global for the duration of `run`, then restore it exactly. */
export async function withoutGlobal<T>(name: string, run: () => Promise<T>): Promise<T> {
	const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
	Object.defineProperty(globalThis, name, { value: undefined, configurable: true, writable: true });
	try {
		return await run();
	} finally {
		if (descriptor === undefined) delete (globalThis as Record<string, unknown>)[name];
		else Object.defineProperty(globalThis, name, descriptor);
	}
}

/** Every string a JSON value contains, keys included. */
export function allText(values: Iterable<string>): string {
	return [...values].join("\n");
}
