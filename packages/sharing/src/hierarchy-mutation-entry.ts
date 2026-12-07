/**
 * W3: the construction-time first-party enrolled-mutation sentinel. Every
 * first-party PostgreSQL/SQLite adapter registers one at construction, whether or not an enrolled
 * mutation runner is configured. Sharing's `executeCaptured` (versioned AND plain instances) enters
 * it FIRST with the raw tenant/actor/command — before `principalFor`, replay lookup, invitation
 * token or recipient processing, and `applyMutation`:
 *
 * - `flat`: proved in one adapter transaction (writer barrier B S + admission-absent probe). It is
 *   only a routing token: it resolved no identity and decided nothing; the generic route then runs
 *   unchanged and its own `applyMutation` re-probes B/A, refusing a tenant that enrolled in between.
 * - `enrolled`: the adapter's registered enrolled runner answered inside its own transaction, or the
 *   entry threw `HierarchyUnavailableError` (no runner configured ⇒ `enrolled`; probe faults ⇒ their
 *   exact typed reason). Never a generic fallback.
 *
 * Package-internal registry: a structurally similar public object is never an entry.
 */
import type { CapturedSharingCommand } from "./commands.js";
import { isGovernedExecutionKey } from "./governance-foundation-state.js";
import type { EnrolledMutationIO } from "./hierarchy-mutation-runner.js";
import type { HierarchyReadRuntime } from "./hierarchy-runtime.js";
import type { MutationTransactionHooks } from "./mutation-transaction.js";
import type { SharingMutationResult } from "./types.js";

export type HierarchyEnteredMutation =
	| { readonly kind: "flat" }
	| { readonly kind: "enrolled"; readonly result: SharingMutationResult }
	/**
	 * The tenant key is statically impossible for this adapter (no SQL ran, nothing was proved):
	 * Sharing answers the uniform closed refusal of a missing resource, never the generic route.
	 */
	| { readonly kind: "closed" };

export interface HierarchyMutationEntry {
	mutate(input: {
		readonly tenantId: string;
		readonly actor: { readonly type: string; readonly id: string };
		readonly resourceId: string;
		readonly command: CapturedSharingCommand;
		/** The evaluating runtime (versioned instances); `undefined` ⇒ enrolled tenants unavailable. */
		readonly hierarchy: HierarchyReadRuntime | undefined;
		/**
		 * The Sharing instance's ordinary planner bound to this command, run by the adapter INSIDE
		 * its writer transaction after the enrolled prefix (`runEnrolledMutation`).
		 */
		readonly run: (io: EnrolledMutationIO) => Promise<SharingMutationResult>;
		/**
		 * A trusted caller's hooks (`MutationTransactionHooks`): the routing transaction is bounded by
		 * their deadline, and an enrolled writer runs `enter` before its effects and `beforeCommit`
		 * before its final seal.
		 */
		readonly hooks?: MutationTransactionHooks;
	}): Promise<HierarchyEnteredMutation>;
}

const entries = new WeakMap<object, HierarchyMutationEntry>();

/** First-party adapters only, at construction (package-internal). */
export function registerHierarchyMutationEntry(
	adapter: object,
	entry: HierarchyMutationEntry,
): void {
	if (entries.has(adapter)) throw new TypeError("Hierarchy mutation entry already registered");
	const mutate = entry.mutate;
	entries.set(
		adapter,
		Object.freeze({
			async mutate(input: Parameters<HierarchyMutationEntry["mutate"]>[0]) {
				if (isGovernedExecutionKey(input.command.idempotencyKey))
					return Object.freeze({ kind: "closed" as const });
				return mutate(input);
			},
		}),
	);
}

export function hierarchyMutationEntry(adapter: unknown): HierarchyMutationEntry | undefined {
	return adapter !== null && typeof adapter === "object" ? entries.get(adapter) : undefined;
}
