import type { OfflineFailure } from "./types.js";

/** Internal control flow for a typed refusal. Never exported from the package. */
export class Refusal extends Error {
	readonly reason: OfflineFailure;
	constructor(reason: OfflineFailure) {
		super(reason);
		this.reason = reason;
	}
}

export function refuse(reason: OfflineFailure): never {
	throw new Refusal(reason);
}

/** A refusal keeps its reason; any other throw is an unexpected library fault. */
export function reasonOf(error: unknown): OfflineFailure {
	return error instanceof Refusal ? error.reason : "internal_fault";
}
