import type { AuthorizationRequest, RolebookPolicy } from "@rolebook/core";
import { CliError } from "./io.js";

/*
 * The optional peers `what-if` and `migrate casbin` read, typed here by the part of their API they
 * call. They are imported by a constant specifier, so this package type-checks and builds without
 * them; each is loaded only when its section of the report, or its command, is asked for.
 */
const GUARDRAILS = "@rolebook/guardrails";
const MIGRATE = "@rolebook/migrate";
const MIGRATE_CASBIN = "@rolebook/migrate/casbin";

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

export interface CasbinReportShape {
	readonly status: string;
	readonly profile: string;
	readonly modelDigest: string;
	readonly policyDigest: string;
	readonly counts: {
		readonly rows: number;
		readonly policyRows: number;
		readonly roleLinks: number;
		readonly allowRows: number;
		readonly denyRows: number;
		readonly users: number;
		readonly roles: number;
		readonly domains: number;
		readonly objects: number;
		readonly actions: number;
		readonly maxRoleDepth: number;
	};
	readonly findings: readonly {
		readonly code: string;
		readonly severity: string;
		readonly source: string;
		readonly line?: number;
	}[];
	readonly truncated: boolean;
	readonly note: string;
}

/** What `planCasbinImport` returns. The command prints it whole and reads only these fields. */
export type CasbinPlanResultShape =
	| {
			readonly ok: true;
			readonly plan: {
				readonly tenants: readonly {
					readonly plan: { readonly assignments: readonly unknown[] };
				}[];
			};
	  }
	| { readonly ok: false };

export interface CasbinPeer {
	analyzeCasbin(input: { readonly model: string; readonly policy: string }): CasbinReportShape;
	readonly CASBIN_FINDING_GUIDANCE: Readonly<Record<string, string>>;
	readonly CASBIN_LIMITS: { readonly modelBytes: number; readonly policyBytes: number };
	/** Absent in a build of the peer that only has the analyzer. */
	readonly planCasbinImport?: (input: {
		readonly model: string;
		readonly policy: string;
		readonly importId: string;
		readonly resourceType: string;
		readonly domainType?: string;
	}) => CasbinPlanResultShape;
}

/** The code and message of a loader failure. Bun reports one with a ResolveMessage, not an Error. */
function loaderText(error: unknown): string {
	const fields = (error ?? {}) as { code?: unknown; message?: unknown };
	return `${String(fields.code ?? "")} ${String(fields.message ?? "")}`;
}

function isMissing(text: string, name: string): boolean {
	return /ERR_MODULE_NOT_FOUND|Cannot find (?:package|module)/.test(text) && text.includes(name);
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
		if (isMissing(loaderText(error), name)) {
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

/**
 * The Casbin analyzer. A release of the peer without the `./casbin` entry is MISSING_PEER, like no
 * peer at all: Node reports an export that does not exist, and Bun the same error as for a missing
 * package, so one message covers both.
 */
export async function loadMigrateCasbin(
	load: () => Promise<unknown> = () => import(MIGRATE_CASBIN),
): Promise<CasbinPeer> {
	try {
		return (await load()) as CasbinPeer;
	} catch (error) {
		const text = loaderText(error);
		if (
			isMissing(text, MIGRATE) ||
			(text.includes("ERR_PACKAGE_PATH_NOT_EXPORTED") && text.includes("./casbin"))
		) {
			throw new CliError(
				"MISSING_PEER",
				`The Casbin analysis needs ${MIGRATE} 1.1.0 or later in your project, next to @rolebook/cli`,
			);
		}
		throw new CliError("PEER_FAILED", `The installed ${MIGRATE} package could not be loaded`);
	}
}

/** The planner of a loaded analyzer. A peer without one is MISSING_PEER, like one that is too old. */
export function casbinPlanner({
	planCasbinImport,
}: CasbinPeer): NonNullable<CasbinPeer["planCasbinImport"]> {
	if (typeof planCasbinImport === "function") return planCasbinImport;
	throw new CliError(
		"MISSING_PEER",
		`--emit-plan needs a version of ${MIGRATE} that has planCasbinImport (1.1.0 or later) in your project, next to @rolebook/cli`,
	);
}
