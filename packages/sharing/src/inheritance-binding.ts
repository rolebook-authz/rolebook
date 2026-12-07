/**
 * `sharing.inheritance/1` IN-1 binding: the opted-in type set and each opted-in type's role
 * mapping, public actions and resolved management permissions, as one digest. The hierarchy command configuration generation includes it (so a remapped
 * role label or a changed type set needs a new activation and its inventory), and an inherited read
 * enabled through the public entry point compares the evaluating definition's binding with the one
 * the adapter was enabled with, and the type set with the admission's inheriting types, before any
 * ancestor grant is projected.
 */
import { createHash } from "node:crypto";
import { canonicalValueJson } from "@rolebook/core";

export interface InheritanceBinding {
	/** The opted-in Sharing types, sorted. */
	readonly types: readonly string[];
	/** `sha256:` of the types with their sorted member-role mapping and ownership role. */
	readonly digest: string;
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Bind the opted-in types and the role and permission mappings that can supply their inherited authority. */
export function inheritanceBindingOf(resources: unknown): InheritanceBinding {
	const catalog = (resources ?? {}) as Readonly<Record<string, unknown>>;
	const entries: unknown[] = [];
	const sources: unknown[] = [];
	const types: string[] = [];
	for (const type of Object.keys(catalog).sort(compare)) {
		const configuration = catalog[type] as
			| {
					readonly inheritance?: unknown;
					readonly memberRoles?: Readonly<Record<string, string>>;
					readonly ownershipRole?: unknown;
					readonly actions?: Readonly<Record<string, string>>;
					readonly management?: Readonly<Record<string, string | undefined>>;
			  }
			| undefined;
		if (!configuration) continue;
		const inherits = configuration.inheritance === "ancestors";
		if (inherits) types.push(type);
		(inherits ? entries : sources).push([
			type,
			// A tenant runtime merges its custom labels (`custom:*`) into `memberRoles`; they are bound by
			// the tenant-role revision the admission already records, so only the static mapping counts.
			Object.entries(configuration.memberRoles ?? {})
				.filter(([label]) => !label.startsWith("custom:"))
				.sort(([a], [b]) => compare(a, b)),
			configuration.ownershipRole ?? null,
			// Every public action and the resolved management permissions: a definition that lowers
			// who may manage, invite, transfer or inspect, or remaps an action, is another binding.
			Object.entries(configuration.actions ?? {}).sort(([a], [b]) => compare(a, b)),
			[
				configuration.management?.members ?? null,
				configuration.management?.invitations ?? null,
				configuration.management?.ownership ?? null,
				configuration.management?.inspect ?? configuration.management?.members ?? null,
			],
		]);
	}
	const digest = `sha256:${createHash("sha256")
		.update(
			canonicalValueJson({
				version: "sharing.inheritance/1",
				types: entries,
				...(types.length && sources.length ? { sources } : {}),
			}),
			"utf8",
		)
		.digest("hex")}`;
	return Object.freeze({ types: Object.freeze(types), digest });
}

/** Whether two type lists hold the same set. */
export function sameTypeSet(left: readonly string[], right: Iterable<string>): boolean {
	const a = new Set(left);
	const b = new Set(right);
	if (a.size !== b.size) return false;
	for (const type of a) if (!b.has(type)) return false;
	return true;
}
