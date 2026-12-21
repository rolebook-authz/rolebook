import { RolebookConfigurationError } from "./errors.js";
import type { ReconciliationSeal } from "./tenancy-contract.js";

/** Only storage verification gives this portable, server-only pin any authority. */
export function encodeActivation(seal: ReconciliationSeal): string {
	return ["rb-activation", "v1", seal.epoch, seal.count, seal.layout, seal.witness].join(".");
}

export function decodeActivation(value: unknown): ReconciliationSeal {
	if (typeof value === "string" && value.length < 300) {
		const [prefix, version, id, fingerprint, count, layout, witness] = value.split(".");
		const digest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
		if (
			prefix === "rb-activation" &&
			version === "v1" &&
			id &&
			/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id) &&
			digest(fingerprint) &&
			count &&
			/^(0|[1-9][0-9]{0,5})$/.test(count) &&
			Number(count) <= 100000 &&
			digest(layout) &&
			digest(witness)
		) {
			const seal = Object.freeze({ epoch: `${id}.${fingerprint}`, count, layout, witness });
			if (encodeActivation(seal) === value) return seal;
		}
	}
	throw new RolebookConfigurationError(
		"INVALID_OPTIONS",
		"tenancy.activation must be a versioned activation marker",
	);
}
