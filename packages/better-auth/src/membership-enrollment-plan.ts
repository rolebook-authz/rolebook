import { ConsistencyUnavailableError } from "@rolebook/sharing";
import type { CapturedBinding } from "./membership-binding-config.js";
import type { MembershipBindingVerifier } from "./membership-binding.js";
import {
	planCatalogInspection,
	type ComposedCatalogInspection,
} from "./membership-catalog-inspection-checks.js";
import { planDeploymentAnchor, type LedgerTuple } from "./membership-deployment-anchor-plan.js";
import type { EnrollmentRefusal, MembershipEnrollment } from "./membership-enrollment.js";
import { invalid, type MembershipEvidence } from "./membership-evidence.js";
import { planSchemaInspection } from "./membership-inspection-checks.js";
import { fold } from "./membership-inspection-sqlite-metadata.js";
import { planLedgerMigration } from "./membership-ledger-migration-plan.js";
import { structureSpecs } from "./membership-structure-specs.js";

export type EnrollmentPlan = ReturnType<typeof planEnrollment> & {
	readonly witness?: (source: readonly MembershipEvidence[]) => void;
};

export function planEnrollment(
	c: CapturedBinding,
	verifier: (pins?: ReadonlyMap<string, string>) => MembershipBindingVerifier,
	/** PostgreSQL built-in kits: Better Auth names the user table bare, through `search_path`. */
	bareUser = false,
) {
	const { catalog, ledger, dialect } = c;
	for (const item of [...catalog.relations, ...catalog.indexes, ...catalog.triggers]) {
		if (item.schema === "rolebook_reconciliation" || fold(item.name).startsWith("rblm_rec_"))
			invalid("Reserved reconciliation placement");
	}
	const names: LedgerTuple = [ledger.deployment.name, ledger.families.name, ledger.bindings.name];
	const migration = planLedgerMigration({
		dialect,
		ledger: {
			...(ledger.schema === undefined ? {} : { schema: ledger.schema }),
			deployment: names[0],
			families: names[1],
			bindings: names[2],
		},
	});
	return Object.freeze({
		c,
		verifier,
		bareUser: bareUser && dialect === "postgres",
		names,
		migration,
		anchor: planDeploymentAnchor(c).compose,
		catalog: planCatalogInspection(c).compose,
		schema: planSchemaInspection(c).compose,
		structure: structureSpecs(c),
	});
}

export function fail(): never {
	throw new ConsistencyUnavailableError("dependency_unavailable");
}

export function refuse(reason: EnrollmentRefusal): MembershipEnrollment {
	return Object.freeze({ enrolled: false, reason });
}

export function baseline(
	observation: ComposedCatalogInspection,
	replay: boolean,
): EnrollmentRefusal | undefined {
	if (!observation.observed) {
		const { phase, reason } = observation.refusal;
		if (reason === "privilege_missing" || reason === "boundary_unproven") return reason;
		if (phase === "schema") return "schema_incompatible";
		if (reason === "unsupported_extension") return "unsupported_state";
		return "catalog_mismatch";
	}
	if (observation.resourceRows || observation.firstNonLedgerState !== null) return "state_nonempty";
	if (!replay && observation.firstState !== null) return "anchor_mismatch";
	if (replay && (!observation.deploymentPresent || !observation.familiesPresent))
		return "enrollment_mismatch";
	return undefined;
}
