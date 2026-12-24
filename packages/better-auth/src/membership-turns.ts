import { Refusal } from "./membership-reconciliation-layout.js";

/**
 * The turns of one host pool's transaction owners, by tenant. Every such owner updates its tenant's
 * one barrier row, so two at once in a tenant only abort each other. They wait here instead, before
 * they take a connection: a waiting owner holds nothing another tenant needs. Owners in another
 * process, or on another pool, are not seen; the database and the retries settle those.
 */
export class TenantTurns {
	/** A tenant is present while an owner has its turn, with the owners behind it in order. */
	readonly #tenants: Map<string, (() => void)[]>;

	// Written out because Bun's coverage counts an implicit constructor as a function never called.
	constructor() {
		this.#tenants = new Map();
	}

	/** The tenants with an owner at work: an idle tenant keeps no entry. */
	get size(): number {
		return this.#tenants.size;
	}

	/** Run `work` in the tenant's next turn, or refuse `busy` once the budget ends in the queue. */
	async run<T>(tenantId: string, remainingMs: () => number, work: () => Promise<T>): Promise<T> {
		const ahead = this.#tenants.get(tenantId);
		const waiting = ahead ?? [];
		if (ahead) await queued(waiting, remainingMs());
		else this.#tenants.set(tenantId, waiting);
		try {
			return await work();
		} finally {
			// The turn passes on directly, so a newcomer never overtakes the queue.
			const next = waiting.shift();
			if (next) next();
			else this.#tenants.delete(tenantId);
		}
	}
}

function queued(waiting: (() => void)[], ms: number): Promise<void> {
	return new Promise((resolve, reject) => {
		const enter = () => {
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(
			() => {
				waiting.splice(waiting.indexOf(enter), 1);
				reject(new Refusal("busy"));
			},
			Math.max(0, ms),
		);
		waiting.push(enter);
	});
}

const pools = new WeakMap<object, TenantTurns>();

/** The turns every owner on `pool` shares. */
export function turnsOf(pool: object): TenantTurns {
	let turns = pools.get(pool);
	if (!turns) pools.set(pool, (turns = new TenantTurns()));
	return turns;
}
