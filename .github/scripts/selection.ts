import { readFileSync } from "node:fs";
import { join } from "node:path";

type AffectedPolicy = {
	readonly components: Readonly<Record<string, { readonly native?: boolean }>>;
	readonly workspaces?: readonly string[];
	readonly excluded?: readonly string[];
};

export const defaultAffectedPolicyPath = join(import.meta.dir, "../ci/affected.json");

/**
 * Directories an affected-check selection file may name that are not JavaScript workspaces, so
 * the workspace and package-consumer runners skip them instead of failing. All come from
 * affected.json: native SDK components (they have their own CI jobs), non-workspace components
 * (such as scripts/docs), and any excluded folders.
 */
export function nonWorkspaceDirectories(policyPath = defaultAffectedPolicyPath): Set<string> {
	const policy = JSON.parse(readFileSync(policyPath, "utf8")) as AffectedPolicy;
	const workspaces = new Set(policy.workspaces ?? []);
	const ignored = new Set<string>(policy.excluded ?? []);
	for (const [directory, config] of Object.entries(policy.components)) {
		if (config.native === true || !workspaces.has(directory)) ignored.add(directory);
	}
	return ignored;
}
