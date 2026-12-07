const grants = new WeakSet<object>();

export const GOVERNED_EFFECT_COMMANDS = Object.freeze([
	"grantRole",
	"changeRole",
	"revokeMember",
	"transferOwnership",
] as const);

export type GovernedEffectCommand = (typeof GOVERNED_EFFECT_COMMANDS)[number];

/** One command, minted by the governance effect. Object identity is the authorization. */
export interface GovernedEffectGrant {
	readonly command: GovernedEffectCommand;
}

export function createGovernedEffectGrant(command: GovernedEffectCommand): GovernedEffectGrant {
	const grant = Object.freeze({ command });
	grants.add(grant);
	return grant;
}

/** True only for a grant this module minted for this exact command. */
export function governedEffectGrant(
	grant: object | undefined,
	command: string,
): grant is GovernedEffectGrant {
	return (
		grant !== undefined &&
		grants.has(grant) &&
		(GOVERNED_EFFECT_COMMANDS as readonly string[]).includes(command) &&
		"command" in grant &&
		(grant as GovernedEffectGrant).command === command
	);
}
