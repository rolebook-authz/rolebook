import type { CapturedBinding } from "./membership-binding-config.js";
import type { Dialect } from "./membership-evidence.js";
import type { InspectionQuery } from "./membership-inspection-sqlite-metadata.js";
import { lockPostgresStructure, verifyPostgresStructure } from "./membership-structure-postgres.js";
import {
	type ComposedStructureInspection,
	type StructureInspection,
	structureSpecs,
} from "./membership-structure-specs.js";
import { verifySqliteStructure } from "./membership-structure-sqlite.js";
/**
 * Internal (no package export): the fixed plan of the 1B.2d.2 structure inspection. Pure: it
 * never opens, owns or ends a transaction. The specs are assembled once from the captured
 * binding; every function of the plan runs them through the statement function the transaction
 * owner hands it, and no function here takes or returns another callback.
 *
 * `postgres` and `sqlite` are the standalone inspection (`membership-structure-inspection.ts`).
 * `compose` is the seam for later phases of one combined transaction (1B.2d.3, 1B.2f):
 * `lockPostgres` takes the planned locks before any snapshot, `verifyPostgres` verifies the locked
 * relations (also allowing the OIDs an earlier phase of the same transaction verified and locked),
 * and `verifySqlite` verifies inside the caller's `BEGIN IMMEDIATE`; the verified relations they
 * return are valid only inside that transaction.
 */

export type {
	ComposedStructureInspection,
	StructureInspection,
	StructureRefusal,
	StructureRelationRole,
	VerifiedRelation,
} from "./membership-structure-specs.js";

export interface StructureInspectionPlan {
	readonly dialect: Dialect;
	postgres(query: InspectionQuery): Promise<StructureInspection>;
	sqlite(query: InspectionQuery): Promise<StructureInspection>;
	readonly compose: {
		/**
		 * `"timeout_already_set"`: the composing transaction already set the fixed lock timeout;
		 * only the `SET` is skipped, the lock loop is identical.
		 */
		lockPostgres(
			query: InspectionQuery,
			mode?: "timeout_already_set",
		): Promise<StructureInspection>;
		verifyPostgres(
			query: InspectionQuery,
			preLockedOids: Iterable<string>,
		): Promise<ComposedStructureInspection>;
		verifySqlite(query: InspectionQuery): Promise<ComposedStructureInspection>;
	};
}

const MATCH: StructureInspection = Object.freeze({ structureMatches: true });

/** The standalone answer: the bare match, or the refusal itself. */
const standalone = (result: ComposedStructureInspection): StructureInspection =>
	result.structureMatches ? MATCH : result;

/** The fixed plan for one captured binding; a configuration contradiction throws here. */
export function planStructureInspection(captured: CapturedBinding): StructureInspectionPlan {
	const specs = structureSpecs(captured);
	const compose = Object.freeze({
		lockPostgres: (query: InspectionQuery, mode?: "timeout_already_set") =>
			lockPostgresStructure(query, specs, mode),
		verifyPostgres: (query: InspectionQuery, preLockedOids: Iterable<string>) =>
			verifyPostgresStructure(query, specs, new Set(preLockedOids)),
		verifySqlite: (query: InspectionQuery) => verifySqliteStructure(query, specs),
	});
	return Object.freeze({
		dialect: captured.dialect,
		async postgres(query: InspectionQuery): Promise<StructureInspection> {
			const locked = await compose.lockPostgres(query);
			if (!locked.structureMatches) return locked;
			return standalone(await compose.verifyPostgres(query, []));
		},
		async sqlite(query: InspectionQuery): Promise<StructureInspection> {
			return standalone(await compose.verifySqlite(query));
		},
		compose,
	});
}
