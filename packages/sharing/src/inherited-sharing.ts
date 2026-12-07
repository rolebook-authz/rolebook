/**
 * The public opt-in to inherited access (`sharing.inheritance/1`, IN-1). A type inherits only when
 * its Sharing configuration says `inheritance: "ancestors"`. The command map covers those types
 * and their managed ancestors. Tenant activation records the narrower set of inheriting types.
 */
import {
	bindHierarchyCommandConfiguration,
	hierarchyCommandConfigurationGeneration,
} from "./hierarchy-command-runner.js";
import type { HierarchyCommandsInput } from "./hierarchy-commands.js";
import { isInheritingScope } from "./hierarchy-inheritance.js";
import { hierarchyTypeGraph } from "./hierarchy-structure.js";
import type { SharingDefinition, SharingResourceConfigurations } from "./types.js";

/** Thrown when the inheriting types and the hierarchy command map disagree. */
export class InheritanceConfigurationError extends TypeError {
	constructor(message: string) {
		super(`Inheritance configuration: ${message}`);
		this.name = "InheritanceConfigurationError";
	}
}

/** The Sharing types that opted in, sorted. */
export function inheritingSharingTypes(
	resources: SharingResourceConfigurations,
): readonly string[] {
	return Object.freeze(
		Object.keys(resources)
			.filter((type) => resources[type]?.inheritance === "ancestors")
			.sort(),
	);
}

/**
 * Require commands for each inheriting type and each managed ancestor, excluding unrelated types.
 */
export function assertInheritanceMatchesCommands(
	resources: SharingResourceConfigurations,
	commands: HierarchyCommandsInput,
	policy: SharingDefinition["policy"],
): void {
	const inheriting = inheritingSharingTypes(resources);
	if (inheriting.length === 0)
		throw new InheritanceConfigurationError('no Sharing type sets inheritance: "ancestors"');
	const commandTypes = Object.keys(commands?.types ?? {}).sort();
	const graph = hierarchyTypeGraph(policy.resources);
	const types = new Set(inheriting);
	for (const type of commandTypes)
		if (
			!types.has(type) &&
			!(Object.hasOwn(resources, type) && isInheritingScope(graph, types, type))
		)
			throw new InheritanceConfigurationError(
				`hierarchy command type ${type} must set inheritance: "ancestors"`,
			);
	for (const type of Object.keys(resources))
		if ((types.has(type) || isInheritingScope(graph, types, type)) && !commandTypes.includes(type))
			throw new InheritanceConfigurationError(
				`inheriting type ${type} needs hierarchy commands (delete and move)`,
			);
}

/**
 * The configuration generation of one inherited-access deployment: `${label}#cmd-${digest}`, where
 * the digest binds the validated hierarchy command map and each type's `management.members`. Pass
 * the same value to every adapter's inherited-read configuration and to the hierarchy control
 * facade; a tenant activated under another generation is refused, never read flat. Change `label`
 * to force re-activation after a deployment change the digest does not see.
 */
export function hierarchyConfigurationGeneration(input: {
	readonly label: string;
	readonly definition: SharingDefinition;
	readonly commands: HierarchyCommandsInput;
}): string {
	const definition = input?.definition;
	assertInheritanceMatchesCommands(definition.resources, input.commands, definition.policy);
	const bound = bindHierarchyCommandConfiguration(
		definition.policy,
		definition.resources,
		input.commands,
	);
	return hierarchyCommandConfigurationGeneration(input.label, bound);
}
