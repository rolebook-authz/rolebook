import { failureMessageKey, type SharingMessageKey } from "./messages.js";
import type { SharingMutationOutcome } from "./mutations.js";

/**
 * How a component announces an outcome: `status` is polite (live region), `alert` is assertive and
 * takes focus. Only local message keys come out of here; no server text.
 */
export interface OutcomeAnnouncement {
	readonly tone: "status" | "alert";
	readonly key: SharingMessageKey;
}

export function describeOutcome(outcome: SharingMutationOutcome): OutcomeAnnouncement {
	switch (outcome.status) {
		case "applied":
			if (outcome.recordRetained) return { tone: "alert", key: "outcome.recordRetained" };
			if (outcome.invitation?.delivery === "token_lost")
				return { tone: "alert", key: "invite.tokenLost" };
			if (outcome.invitation?.delivery === "failed")
				return { tone: "alert", key: "invite.deliveryFailed" };
			if (outcome.code === "ALREADY_APPLIED")
				return { tone: "status", key: "outcome.alreadyApplied" };
			if (outcome.code === "RESOLVED_APPLIED")
				return { tone: "status", key: "outcome.resolvedApplied" };
			if (outcome.kind === "issueInvitation") return { tone: "status", key: "invite.sent" };
			if (outcome.kind === "transferOwnership") return { tone: "status", key: "transfer.done" };
			return { tone: "status", key: "outcome.applied" };
		case "not_applied":
			return outcome.code === "RESOLVED_NOT_APPLIED"
				? { tone: "status", key: "outcome.notApplied" }
				: { tone: "alert", key: failureMessageKey(outcome.code) };
		case "unknown":
			return {
				tone: "alert",
				key: outcome.retryRefusedCode === undefined ? "outcome.unknown" : "outcome.retryRefused",
			};
		case "blocked":
			return { tone: "alert", key: `blocked.${outcome.reason}` };
		case "unavailable":
			return { tone: "alert", key: `unavailable.${outcome.code}` };
		case "invalid":
			return { tone: "alert", key: "invalid.COMMAND_INVALID" };
		case "storage_fault":
			return { tone: "alert", key: "outcome.storageFault" };
		case "abandoned":
			return { tone: "status", key: "outcome.abandoned" };
		case "released":
			return { tone: "status", key: "outcome.released" };
	}
}
