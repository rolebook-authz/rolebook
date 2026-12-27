import { validOpaqueId } from "@rolebook/sharing";
import type { MutationReceipt } from "./mutation-journal.js";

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

/** Adapter-only. The returned object is the only handle `createSqliteProtectedWriteReceipts` accepts. */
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
 * `createSqliteProtectedWriteAdapter(...).receiptRoute()`. Bind scope and actor from
 * authenticated server context, never request parameters. A missing or foreign token throws
 * before any journal read.
 */
export function createSqliteProtectedWriteReceipts(options: { readonly receiptRoute: object }) {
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
				/**
				 * The committed outcome, or `undefined` when the current gate succeeds and no outcome is
				 * stored. `undefined` does not prove a rollback: a write whose `COMMIT` is still in flight
				 * (on the worker executor, one running on another worker) may yet commit.
				 */
				lookup(input: { readonly idempotencyKey: string }): Promise<MutationReceipt | undefined> {
					// Capture once so validation and routing inspect the same key. An agent run's key is
					// longer than an opaque ID can be, so it is refused here before any SQL starts.
					const key = input?.idempotencyKey;
					// Reject the promise. A synchronous throw breaks callers that use `rejects`.
					if (!validOpaqueId(key) || key.includes("\0"))
						return Promise.reject(new TypeError("Invalid receipt idempotency key"));
					return binding.routedOutcomeLookup(captured, key);
				},
			});
		},
	});
}
