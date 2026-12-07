/**
 * ROLEBOOK-71 acceptance: an independent checker for the SHAPE rules of the
 * `core.recursive-ancestry/1` contract (docs/SECURITY_MODEL.md). It answers two questions and nothing else:
 *
 * - is a policy's resource-type graph well formed (`checkGrammar`);
 * - is a resource's ancestor chain the complete typed chain that policy describes (`checkChain`).
 *
 * It is not an authorization evaluator: it never reads a role, a rule, an assignment or a subject,
 * and it cannot produce an allow. It imports nothing from Core, so the acceptance test can compare
 * it with the real Core wherever Core can answer. Test-only: outside every `src/`, not exported.
 */

export interface ShapeRef {
	readonly type: string;
	readonly id: string;
}

/** The part of a resource definition the shape rules read. `recursive` is valid only as `true`. */
export interface ShapeResource {
	readonly parent?: string;
	readonly recursive?: unknown;
}

export type ShapeResources = Readonly<Record<string, ShapeResource>>;

/** Core's existing ancestry cap (`MAX.ancestry`); it counts every ancestor of every type. */
export const MAX_ANCESTORS = 16;

export type GrammarRefusal =
	| "resource definition is malformed"
	| "resource parents contain a cycle"
	| "resource parent chain exceeds the ancestry limit";

export type GrammarVerdict =
	| { readonly ok: true }
	| { readonly ok: false; readonly message: GrammarRefusal };

const DEFINITION_KEYS: ReadonlySet<string> = new Set(["actions", "parent", "recursive"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * The resource-type grammar. Every definition is judged before any parent chain, as Core does:
 * a definition may hold only `actions`, `parent` and `recursive`; `recursive`, when present, is the
 * literal `true`; `parent` names another declared type. Then every type's parent chain must end,
 * within the cap, at a type without a parent. A type naming itself as parent is a cycle whether or
 * not it is recursive: recursion is the flag, never the parent.
 */
export function checkGrammar(resources: unknown): GrammarVerdict {
	const malformed: GrammarVerdict = { ok: false, message: "resource definition is malformed" };
	if (!isRecord(resources)) return malformed;
	const types = Object.keys(resources);
	for (const type of types) {
		const definition = resources[type];
		if (!isRecord(definition)) return malformed;
		if (Object.keys(definition).some((key) => !DEFINITION_KEYS.has(key))) return malformed;
		if (Object.hasOwn(definition, "recursive") && definition.recursive !== true) return malformed;
		if (
			Object.hasOwn(definition, "parent") &&
			(typeof definition.parent !== "string" || !Object.hasOwn(resources, definition.parent))
		)
			return malformed;
	}
	const parentOf = (type: string): string | undefined => {
		const definition = resources[type];
		return isRecord(definition) && typeof definition.parent === "string"
			? definition.parent
			: undefined;
	};
	for (const type of types) {
		// A walk over distinct types cannot take more steps than there are types.
		let steps = 0;
		for (let parent = parentOf(type); parent !== undefined; parent = parentOf(parent)) {
			steps += 1;
			if (steps > types.length) return { ok: false, message: "resource parents contain a cycle" };
		}
		if (steps > MAX_ANCESTORS)
			return { ok: false, message: "resource parent chain exceeds the ancestry limit" };
	}
	return { ok: true };
}

export type ChainVerdict =
	| { readonly ok: true }
	| {
			readonly ok: false;
			readonly code: "RESOURCE_MISMATCH" | "INVALID_REQUEST";
			readonly reason: string;
	  };

function mismatch(detail: string): ChainVerdict {
	return {
		ok: false,
		code: "RESOURCE_MISMATCH",
		reason: `The resource or its ancestry is malformed (${detail}).`,
	};
}

function keyOf(ref: ShapeRef): string {
	return JSON.stringify([ref.type, ref.id]);
}

/**
 * The chain rule, in the order the contract fixes its refusals:
 *
 * 1. a resource of an undeclared type cannot be asked about at all;
 * 2. more than `MAX_ANCESTORS` entries is refused before any entry is read;
 * 3. entries are read from the immediate parent outward. Entry `i` must be of the declared parent
 *    type of the level below it (the chain advances), or of the same type as that level when the
 *    type is `recursive: true` (the chain stays). Only then is it compared with the resource and
 *    every earlier entry, and refused if it repeats one;
 * 4. the last level reached must be a type without a parent.
 *
 * The declared parent is never the type itself, so "advance" and "stay" cannot both apply.
 */
export function checkChain(
	resources: ShapeResources,
	ref: ShapeRef,
	ancestors: readonly ShapeRef[],
): ChainVerdict {
	if (!Object.hasOwn(resources, ref.type))
		return {
			ok: false,
			code: "INVALID_REQUEST",
			reason: "The requested permission is not declared by this policy.",
		};
	if (ancestors.length > MAX_ANCESTORS) return mismatch("its ancestors are malformed");
	const seen = new Set<string>([keyOf(ref)]);
	let level = ref.type;
	for (const [index, ancestor] of ancestors.entries()) {
		const definition = resources[level];
		const advances = definition?.parent !== undefined && ancestor.type === definition.parent;
		const stays = ancestor.type === level && definition?.recursive === true;
		if (!advances && !stays) return mismatch(`ancestor ${index} is not the declared parent type`);
		if (seen.has(keyOf(ancestor))) return mismatch(`ancestor ${index} repeats a resource`);
		seen.add(keyOf(ancestor));
		level = ancestor.type;
	}
	return resources[level]?.parent === undefined
		? { ok: true }
		: mismatch("its ancestry stops before the root");
}
