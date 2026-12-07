/** R6 ranks for one governed attempt. A lower rank after a higher one restarts that attempt. */
export const GOVERNANCE_LOCK_RANKS = Object.freeze([
	"B",
	"A",
	"H",
	"Gg",
	"R",
	"G",
	"T",
	"E",
	"I",
	"P",
	"request",
	"approval",
	"consent",
	"outcome",
] as const);

export type GovernanceLockRank = (typeof GOVERNANCE_LOCK_RANKS)[number];

const RANK_INDEX = new Map<string, number>(
	GOVERNANCE_LOCK_RANKS.map((rank, index) => [rank, index]),
);

/**
 * The attempt discovered an earlier-rank key after a later one was taken. The transaction rolls
 * back and the caller runs it again with that key in the first lock set.
 */
export class GovernanceLockRestart extends Error {
	readonly code = "GOVERNANCE_LOCK_RESTART" as const;
	constructor(readonly lockKey: string) {
		super("Governance lock order restart");
		this.name = "GovernanceLockRestart";
	}
}

export interface GovernanceLockLedger {
	hold(rank: GovernanceLockRank, key: string): void;
}

/** Re-holding an identical key is the same lock. A new key of an earlier rank restarts. */
export function createGovernanceLockLedger(): GovernanceLockLedger {
	const held = new Set<string>();
	let highest = -1;
	return {
		hold(rank, key) {
			const index = RANK_INDEX.get(rank);
			if (index === undefined || key.length === 0) throw new GovernanceLockRestart(key);
			const id = rank + String.fromCharCode(0) + key;
			if (held.has(id)) return;
			if (index < highest) throw new GovernanceLockRestart(`${rank}:${key}`);
			held.add(id);
			if (index > highest) highest = index;
		},
	};
}

/**
 * Run work again when it throws GovernanceLockRestart, at most bound restarts. The failing
 * attempt transaction must already have rolled back. Past the bound the restart escapes.
 */
export async function withGovernanceLockRestart<T>(work: () => Promise<T>, bound = 3): Promise<T> {
	if (!Number.isInteger(bound) || bound < 0 || bound > 8)
		throw new RangeError("Governance lock restart bound must be 0..8");
	let restarts = 0;
	for (;;) {
		try {
			return await work();
		} catch (error) {
			if (!(error instanceof GovernanceLockRestart) || restarts >= bound) throw error;
			restarts += 1;
		}
	}
}

/**
 * Tenant-wide owner tables, then member tables. Identifiers sort by code unit, which is the
 * physical table order: the primary resource and the registration order are not inputs. Each
 * entry remains the caller's own relation. Row order inside one table stays on the existing read.
 */
export function planGovernanceTableAcquisition<
	T extends { readonly ownerTable: string; readonly memberTable: string },
>(relations: readonly T[]): { readonly owners: readonly T[]; readonly members: readonly T[] } {
	const byTable = (table: (relation: T) => string) =>
		[...relations].sort((left, right) => {
			const a = table(left);
			const b = table(right);
			if (a < b) return -1;
			if (a > b) return 1;
			return 0;
		});
	return {
		owners: byTable((relation) => relation.ownerTable),
		members: byTable((relation) => relation.memberTable),
	};
}
