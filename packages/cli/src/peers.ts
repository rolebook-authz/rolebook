import type { AuthorizationRequest, RolebookPolicy } from "@rolebook/core";
import { CliError } from "./io.js";

/*
 * The optional peers `what-if` reads, typed here by the part of their API it calls. They are
 * imported by a constant specifier, so this package type-checks and builds without them; each is
 * loaded only when its section of the report is asked for.
 */
const GUARDRAILS = "@rolebook/guardrails";
const MIGRATE = "@rolebook/migrate";

export type GuardrailEffectName = "block" | "requireApproval" | "notify" | "exception";

export interface GuardrailSimulation {
	readonly policyId: string;
	readonly scanned: number;
	readonly considered: number;
	readonly matched: number;
	readonly byEffect: Readonly<Record<GuardrailEffectName, number>>;
	readonly uncertain: number;
	readonly distinctSubjects: number;
	readonly matchesPerDay: number;
	readonly samples: readonly unknown[];
	readonly truncated: boolean;
}

export interface GuardrailsPeer {
	simulateGuardrail(
		policy: unknown,
		records: readonly unknown[],
		options: { readonly since: Date; readonly until: Date },
	): GuardrailSimulation;
}

export type ShadowBucketName =
	| "match_allow"
	| "match_deny"
	| "false_allow"
	| "false_deny"
	| "rolebook_error_legacy_allow"
	| "rolebook_error_legacy_deny"
	| "noncomparable";

export interface ShadowReportShape {
	readonly runId: string;
	readonly policyDigest: string;
	readonly counts: Readonly<Record<ShadowBucketName, number>>;
	readonly noncomparable: Readonly<Record<string, number>>;
	readonly compared: number;
	readonly dropped: Readonly<Record<ShadowBucketName, number>>;
	readonly samples: readonly unknown[];
	readonly saturated: boolean;
}

export interface MigratePeer {
	createShadowComparison(options: {
		readonly policy: RolebookPolicy;
		readonly maxSamples: number;
		readonly runId: string;
	}): {
		compare(input: {
			readonly request: AuthorizationRequest;
			readonly legacy: "allow" | "deny" | "unknown";
			readonly comparability: unknown;
		}): void;
		report(): ShadowReportShape;
	};
	assessCutover(input: {
		readonly report: ShadowReportShape;
		readonly explainedFalseAllows: readonly unknown[];
		readonly falseDenyBudget: number;
		readonly dispositions: Readonly<Record<string, string>>;
	}): { readonly ready: boolean; readonly blockers: readonly string[] };
}

/**
 * Imports an optional peer. A missing package is MISSING_PEER, with the package to install; any
 * other failure is PEER_FAILED. Neither message repeats the loader's own text.
 */
export async function loadPeer<T>(
	name: string,
	purpose: string,
	load: () => Promise<unknown>,
): Promise<T> {
	try {
		return (await load()) as T;
	} catch (error) {
		// Bun reports a failed resolution with a ResolveMessage, which is not an Error.
		const fields = (error ?? {}) as { code?: unknown; message?: unknown };
		const text = `${String(fields.code ?? "")} ${String(fields.message ?? "")}`;
		if (/ERR_MODULE_NOT_FOUND|Cannot find (?:package|module)/.test(text) && text.includes(name)) {
			throw new CliError(
				"MISSING_PEER",
				`${purpose} needs the ${name} package in your project, next to @rolebook/cli`,
			);
		}
		throw new CliError("PEER_FAILED", `The installed ${name} package could not be loaded`);
	}
}

export function loadGuardrails(
	load: () => Promise<unknown> = () => import(GUARDRAILS),
): Promise<GuardrailsPeer> {
	return loadPeer<GuardrailsPeer>(GUARDRAILS, "The guardrail simulation", load);
}

export function loadMigrate(
	load: () => Promise<unknown> = () => import(MIGRATE),
): Promise<MigratePeer> {
	return loadPeer<MigratePeer>(MIGRATE, "The migration shadow comparison", load);
}
