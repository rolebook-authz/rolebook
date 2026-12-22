import { validOpaqueId } from "@rolebook/sharing";
import * as delegationRuntime from "@rolebook/sharing/internal/delegation";
import type { MutationReceipt } from "./mutation-journal.js";

/**
 * Whether a key belongs to the reserved agent-run keyspace. Looked up at run time because older
 * Sharing peers do not export the check; the pattern keeps this lookup closed for them too.
 */
function isReservedKey(idempotencyKey: string): boolean {
	const check: unknown = Reflect.get(delegationRuntime, "isAgentRunKey");
	return typeof check === "function"
		? check(idempotencyKey) !== false
		: /^agrun\.v[1-9][0-9]*\.[0-9a-f]{64}$/.test(idempotencyKey);
}

/** Actor scope the adapter-owned route already treats as trusted server context. */
export interface ReceiptLookupScope {
	readonly tenantId: string;
	readonly actor: { readonly type: string; readonly id: string };
}

/**
 * Captured with the adapter that minted the opaque token. Callers cannot supply a prefix,
 * environment, executor, or lookup callback: those exist only inside this binding.
 */
export interface ReceiptRouteBinding {
	readonly resourceType: string;
	readonly tablePrefix: string;
	readonly environmentId: string;
	readonly routedOutcomeLookup: (
		scope: ReceiptLookupScope,
		idempotencyKey: string,
	) => Promise<MutationReceipt | undefined>;
}

const receiptRoutes = new WeakMap<object, ReceiptRouteBinding>();

/** Adapter-only. The returned object is the only handle `createPostgresProtectedWriteReceipts` accepts. */
export function bindProtectedReceiptRoute(binding: ReceiptRouteBinding): object {
	const token = Object.freeze(Object.create(null));
	receiptRoutes.set(
		token,
		Object.freeze({
			resourceType: binding.resourceType,
			tablePrefix: binding.tablePrefix,
			environmentId: binding.environmentId,
			routedOutcomeLookup: binding.routedOutcomeLookup,
		}),
	);
	return token;
}

/**
 * Trusted application API. The route token is the opaque object from
 * `createPostgresProtectedWriteAdapter(...).receiptRoute()`. Bind scope and actor from
 * authenticated server context, never request parameters. A missing or foreign token throws
 * before any journal read.
 */
export function createPostgresProtectedWriteReceipts(options: { readonly receiptRoute: object }) {
	if (
		options === null ||
		typeof options !== "object" ||
		typeof options.receiptRoute !== "object" ||
		options.receiptRoute === null
	)
		throw new TypeError("Invalid protected receipt route");
	const binding = receiptRoutes.get(options.receiptRoute);
	if (!binding) throw new TypeError("Invalid protected receipt route");
	return Object.freeze({
		forScope(scope: ReceiptLookupScope) {
			const scopeId = scope?.tenantId;
			const actorType = scope?.actor?.type;
			const actorId = scope?.actor?.id;
			if (![scopeId, actorType, actorId].every(validOpaqueId))
				throw new TypeError("Invalid receipt scope/actor");
			const captured = Object.freeze({
				tenantId: scopeId,
				actor: Object.freeze({ type: actorType, id: actorId }),
			});
			return Object.freeze({
				lookup(input: { readonly idempotencyKey: string }): Promise<MutationReceipt | undefined> {
					// Reject the promise. A synchronous throw breaks callers that use `rejects`.
					// The check still finishes before `routedOutcomeLookup`, so no SQL starts.
					// A reserved agent-run key is invalid here rather than absent: `undefined` would read as
					// evidence about a run's write, which only `BoundRun.recover()` may answer.
					const idempotencyKey = input?.idempotencyKey;
					if (
						!validOpaqueId(idempotencyKey) ||
						idempotencyKey.includes("\0") ||
						isReservedKey(idempotencyKey)
					)
						return Promise.reject(new TypeError("Invalid receipt idempotency key"));
					return binding.routedOutcomeLookup(captured, idempotencyKey);
				},
			});
		},
	});
}
