import { ConsistencyUnavailableError } from "@rolebook/sharing";
/**
 * Internal (no package export): the fixed plan of the 1B.2d.3 combined catalog inspection,
 * documented in `membership-catalog-inspection.ts`. Pure: it never opens, owns or ends a
 * transaction, and consumes only the statement function the owner hands it. One captured binding
 * builds the schema, structure and registration plans, the seed, state and inventory plans, once.
 *
 * `postgres` and `sqlite` are the standalone inspection. `compose` is the private seam for a later
 * phase of one transaction (1B.2f): `lockPostgres` takes every pre-snapshot lock (with the fixed
 * timeout, or the closed `"timeout_already_set"` mode for a transaction that already set it), and
 * `verifyPostgres` / `verifySqlite` run identity through state against the locks already held,
 * accounting for `prior`, the independently verified identities of an earlier phase of the same
 * transaction (empty standalone). Their success answer is a frozen observation with the verified
 * identities and presence facts, valid only inside that transaction; a refusal is the reduced
 * result. No stage takes a raw allowlist, a callback or a precomputed success.
 */
import type { CapturedBinding } from "./membership-binding-config.js";
import {
	inventoryPostgres,
	inventoryScope,
	inventorySqlite,
} from "./membership-catalog-inventory.js";
import type { InventoryFinding, InventoryIdentity } from "./membership-catalog-inventory.js";
import {
	checkPostgresSeeds,
	checkSqliteCaches,
	type PgSeedSpec,
	type SeedOutcome,
	type SeedRefusal,
	type SeedRelationRole,
	sqliteCacheSpecs,
} from "./membership-catalog-seeds.js";
import {
	observeState,
	planState,
	type ProbeTarget,
	type StateObservation,
	type StateProbe,
} from "./membership-catalog-state.js";
import type { CatalogRelationRole } from "./membership-catalog.js";
import { type Dialect, invalid } from "./membership-evidence.js";
import {
	planSchemaInspection,
	type SchemaIncompatibility,
	type SchemaInspection,
	type SchemaRelationRole,
} from "./membership-inspection-checks.js";
import { isOid, PG_LOCK_TIMEOUT } from "./membership-inspection-postgres-identity.js";
import { PgReadGuard, pgFinalResolution } from "./membership-inspection-postgres-reads.js";
import type { InspectionQuery } from "./membership-inspection-sqlite-metadata.js";
import {
	planRegistrationInspection,
	type RegistrationInspection,
	type RegistrationRefusal,
	type RegistrationRelationRole,
} from "./membership-registration-inspection-checks.js";
import {
	planStructureInspection,
	type StructureInspection,
	type StructureRefusal,
	type StructureRelationRole,
	type VerifiedRelation,
} from "./membership-structure-inspection-checks.js";
import { quote } from "./tables.js";

function fail(): never {
	throw new ConsistencyUnavailableError("dependency_unavailable");
}

/** The source and ledger relations, by their catalog role. */
export type CatalogSchemaRole = Extract<
	CatalogRelationRole,
	"ledger_deployment" | "ledger_families" | "source_membership" | "source_user" | "ledger_bindings"
>;

/**
 * The combined observation. `catalogMatches: true` is the narrow empty baseline: every planned
 * resource and state table empty, registries, seeds and caches exact, and nothing unaccounted for
 * in the bounded inventory. Each refusal names its phase; only the state phase reports
 * `resourceRows`, and never for a table it did not observe.
 */
export type CatalogInspection =
	| { readonly catalogMatches: true; readonly resourceRows: false }
	| {
			readonly catalogMatches: false;
			readonly phase: "schema";
			readonly relation: CatalogSchemaRole;
			readonly familyIndex: null;
			readonly reason: SchemaIncompatibility | "tenant_type_mismatch";
	  }
	| {
			readonly catalogMatches: false;
			readonly phase: "structure";
			readonly relation: StructureRelationRole;
			readonly familyIndex: number | null;
			readonly reason: StructureRefusal;
	  }
	| {
			readonly catalogMatches: false;
			readonly phase: "registration";
			readonly relation: RegistrationRelationRole;
			readonly familyIndex: null;
			readonly reason: RegistrationRefusal;
	  }
	| {
			readonly catalogMatches: false;
			readonly phase: "seed";
			readonly relation: SeedRelationRole;
			readonly familyIndex: number | null;
			readonly reason: SeedRefusal;
	  }
	| {
			readonly catalogMatches: false;
			readonly phase: "inventory";
			readonly relation: null;
			readonly familyIndex: null;
			readonly reason: InventoryFinding;
	  }
	| {
			readonly catalogMatches: false;
			readonly phase: "state";
			readonly relation: CatalogRelationRole;
			readonly familyIndex: number | null;
			readonly reason: "state_nonempty" | "resource_rows_present";
			readonly resourceRows: boolean;
	  };

type Refusal = Exclude<CatalogInspection, { readonly catalogMatches: true }>;

/** One relation verified in the composing transaction, for immediate private use. */
export interface CatalogVerifiedRelation {
	readonly relation: CatalogRelationRole;
	readonly familyIndex: number | null;
	readonly schema: string;
	readonly name: string;
	/** PostgreSQL: the verified OID. SQLite: `null`. */
	readonly oid: string | null;
}

/** The composed success answer: verified identities and presence, or the reduced refusal. */
export type ComposedCatalogInspection =
	| {
			readonly observed: true;
			readonly verified: readonly CatalogVerifiedRelation[];
			readonly resourceRows: boolean;
			readonly deploymentPresent: boolean;
			readonly familiesPresent: boolean;
			readonly bindingsPresent: boolean;
			/** The first nonempty state role in the fixed order, or `null`. */
			readonly firstState: StateObservation["firstState"];
			readonly firstNonLedgerState: StateObservation["firstState"];
			/** The first populated resource's family index, or `null`. */
			readonly firstResource: number | null;
	  }
	| { readonly observed: false; readonly refusal: Refusal };

/** One independently verified identity of an earlier phase of the same transaction. */
export interface PriorIdentity {
	readonly schema: string;
	readonly name: string;
	/** PostgreSQL: its verified OID. SQLite: `null`. */
	readonly oid: string | null;
}

export interface CatalogInspectionPlan {
	readonly dialect: Dialect;
	postgres(query: InspectionQuery): Promise<CatalogInspection>;
	sqlite(query: InspectionQuery): Promise<CatalogInspection>;
	readonly compose: {
		lockPostgres(
			query: InspectionQuery,
			mode?: "timeout_already_set",
		): Promise<CatalogInspection | undefined>;
		verifyPostgres(
			query: InspectionQuery,
			prior: readonly PriorIdentity[],
		): Promise<ComposedCatalogInspection>;
		verifySqlite(
			query: InspectionQuery,
			prior: readonly PriorIdentity[],
		): Promise<ComposedCatalogInspection>;
	};
}

const MATCH: CatalogInspection = Object.freeze({ catalogMatches: true, resourceRows: false });

const SCHEMA_ROLES: Readonly<Record<SchemaRelationRole, CatalogSchemaRole>> = Object.freeze({
	deployment: "ledger_deployment",
	families: "ledger_families",
	membership: "source_membership",
	user: "source_user",
	bindings: "ledger_bindings",
});

const SCHEMA_REASONS: ReadonlySet<string> = new Set<SchemaIncompatibility>([
	"relation_missing",
	"relation_kind",
	"relation_inheritance",
	"relation_rules",
	"relation_security",
	"trigger_present",
	"column_missing",
	"column_unexpected",
	"column_type",
	"column_generated",
	"column_default",
	"column_nullability",
	"column_collation",
	"key_missing",
	"privilege_missing",
]);

/** A finite value reconstructed from the closed set it belongs to; anything else throws. */
function closed<T extends string>(value: unknown, allowed: ReadonlySet<string>): T {
	if (typeof value !== "string" || !allowed.has(value)) fail();
	return value as T;
}

function familyIndexOf(value: unknown): number | null {
	if (value === null) return null;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) fail();
	return value;
}

/**
 * The schema refusal on its catalog role. The optional `column`, which can be a database-supplied
 * unexpected name, is dropped.
 */
function schemaRefusal(result: Extract<SchemaInspection, { compatible: false }>): Refusal {
	const relation = SCHEMA_ROLES[result.relation];
	if (relation === undefined) fail();
	return Object.freeze({
		catalogMatches: false,
		phase: "schema",
		relation,
		familyIndex: null,
		reason: closed<SchemaIncompatibility>(result.reason, SCHEMA_REASONS),
	});
}

const STRUCTURE_REASONS: ReadonlySet<string> = new Set<StructureRefusal>([
	"relation_missing",
	"relation_incompatible",
	"resolution_mismatch",
	"privilege_missing",
	"column_mismatch",
	"collation_mismatch",
	"default_mismatch",
	"primary_key_mismatch",
	"resource_key_mismatch",
	"index_mismatch",
	"foreign_key_mismatch",
	"check_mismatch",
	"trigger_mismatch",
]);
const REGISTRATION_REASONS: ReadonlySet<string> = new Set<RegistrationRefusal>([
	"relation_missing",
	"relation_incompatible",
	"resolution_mismatch",
	"privilege_missing",
	"registration_mismatch",
]);
const REGISTRATION_ROLES: ReadonlySet<string> = new Set<RegistrationRelationRole>([
	"sharing_descriptor_binding",
	"control_descriptorProfile",
	"descriptor_hierarchy_binding",
]);
const SEED_ROLES: ReadonlySet<string> = new Set<SeedRelationRole>([
	"access_delivery_origin",
	"control_tenantKeyCodec",
	"sharing_descriptor_binding",
]);
const SEED_REASONS: ReadonlySet<string> = new Set<SeedRefusal>([
	"seed_incomplete",
	"seed_mismatch",
	"cache_incomplete",
	"cache_mismatch",
	"privilege_missing",
]);
const INVENTORY_REASONS: ReadonlySet<string> = new Set<InventoryFinding>([
	"extra_family",
	"extra_control",
	"unsupported_extension",
	"boundary_unproven",
]);

function structureRefusal(
	result: Extract<StructureInspection, { structureMatches: false }>,
	roles: ReadonlySet<string>,
): Refusal {
	return Object.freeze({
		catalogMatches: false,
		phase: "structure",
		relation: closed<StructureRelationRole>(result.relation, roles),
		familyIndex: familyIndexOf(result.familyIndex),
		reason: closed<StructureRefusal>(result.reason, STRUCTURE_REASONS),
	});
}

function registrationRefusal(
	result: Extract<RegistrationInspection, { registrationsMatch: false }>,
): Refusal {
	return Object.freeze({
		catalogMatches: false,
		phase: "registration",
		relation: closed<RegistrationRelationRole>(result.relation, REGISTRATION_ROLES),
		familyIndex: null,
		reason: closed<RegistrationRefusal>(result.reason, REGISTRATION_REASONS),
	});
}

function seedRefusal(result: Extract<SeedOutcome, { ok: false }>): Refusal {
	return Object.freeze({
		catalogMatches: false,
		phase: "seed",
		relation: closed<SeedRelationRole>(result.relation, SEED_ROLES),
		familyIndex: familyIndexOf(result.familyIndex),
		reason: closed<SeedRefusal>(result.reason, SEED_REASONS),
	});
}

function inventoryRefusal(finding: InventoryFinding): Refusal {
	return Object.freeze({
		catalogMatches: false,
		phase: "inventory",
		relation: null,
		familyIndex: null,
		reason: closed<InventoryFinding>(finding, INVENTORY_REASONS),
	});
}

const refused = (refusal: Refusal): ComposedCatalogInspection =>
	Object.freeze({ observed: false, refusal });

/** The standalone answer of a composed observation. */
function reduce(composed: ComposedCatalogInspection): CatalogInspection {
	if (!composed.observed) return composed.refusal;
	const observation = composed;
	if (observation.firstState !== null)
		return Object.freeze({
			catalogMatches: false,
			phase: "state",
			relation: observation.firstState.relation,
			familyIndex: familyIndexOf(observation.firstState.familyIndex),
			reason: "state_nonempty",
			resourceRows: observation.resourceRows,
		}) as CatalogInspection;
	if (observation.resourceRows)
		return Object.freeze({
			catalogMatches: false,
			phase: "state",
			relation: "resource",
			familyIndex: familyIndexOf(observation.firstResource),
			reason: "resource_rows_present",
			resourceRows: true,
		}) as CatalogInspection;
	return MATCH;
}

/** Validate the prior identities before any conversion to a set. */
function priorIdentities(
	prior: readonly PriorIdentity[],
	dialect: Dialect,
): readonly PriorIdentity[] {
	if (!Array.isArray(prior)) fail();
	const seen = new Set<string>();
	return Object.freeze(
		prior.map((identity) => {
			const { schema, name, oid } = identity;
			if (typeof schema !== "string" || typeof name !== "string") fail();
			if (dialect === "postgres") {
				if (!isOid(oid) || seen.has(oid)) fail();
				seen.add(oid);
			} else if (oid !== null || schema !== "main") fail();
			return Object.freeze({ schema, name, oid });
		}),
	);
}

const key = (relation: string, familyIndex: number | null) => `${relation}\0${familyIndex ?? ""}`;

/**
 * The fixed plan for one captured binding. Every phase's plan is built here, from the same
 * captured object; a contradiction is a `RolebookConfigurationError` before any connection.
 */
export function planCatalogInspection(captured: CapturedBinding): CatalogInspectionPlan {
	const { dialect } = captured;
	const plan = captured.catalog;
	const scope = inventoryScope(plan);
	const schema = planSchemaInspection(captured);
	const structure = planStructureInspection(captured);
	const registration = planRegistrationInspection(captured);
	const state = planState(captured);
	const structureRoles = new Set<string>(
		plan.relations
			.map((relation) => relation.role)
			.filter((role) => !role.startsWith("source_") && !role.startsWith("ledger_")),
	);
	// The planned bare names Sharing consumers resolve through `search_path`.
	const bare = new Map<string, string | null>();
	for (const relation of plan.relations)
		bare.set(
			`${relation.schema}\0${relation.name}`,
			relation.resolvedUnqualified ? quote(relation.name) : null,
		);
	const registrations = plan.registrations;
	if (dialect === "postgres") {
		if (registrations.dialect !== "postgres" || plan.tenantSqlType === null)
			invalid("catalog inspection: the PostgreSQL plan lacks its seeds or tenant type");
		if (registrations.accessDeliveryOrigins.length !== plan.families.length)
			invalid("catalog inspection: the plan does not seed every family's delivery origin");
	} else if (plan.tenantSqlType !== null || registrations.dialect !== "sqlite")
		invalid("catalog inspection: the SQLite plan names a native tenant type");
	const cacheSpecs = sqliteCacheSpecs(plan.families);

	/** Each verified relation by (role, family index). */
	const indexVerified = (verified: readonly CatalogVerifiedRelation[]) => {
		const byKey = new Map<string, CatalogVerifiedRelation>();
		for (const relation of verified) {
			const entry = key(relation.relation, relation.familyIndex);
			if (byKey.has(entry)) fail();
			byKey.set(entry, relation);
		}
		return (relation: string, familyIndex: number | null) =>
			byKey.get(key(relation, familyIndex)) ?? fail();
	};

	/** The schema relations and the structure's verified relations, as catalog identities. */
	const merge = (
		sources: readonly {
			readonly role: SchemaRelationRole;
			readonly schema: string;
			readonly name: string;
			readonly oid: string | null;
		}[],
		verified: readonly VerifiedRelation[],
	): readonly CatalogVerifiedRelation[] => {
		if (verified.length !== 9 * plan.families.length + 18) fail();
		return Object.freeze([
			...sources.map((source) =>
				Object.freeze({
					relation: SCHEMA_ROLES[source.role],
					familyIndex: null,
					schema: source.schema,
					name: source.name,
					oid: source.oid,
				}),
			),
			...verified.map((relation) => {
				if (!structureRoles.has(relation.relation)) fail();
				return Object.freeze({
					relation: relation.relation,
					familyIndex: familyIndexOf(relation.familyIndex),
					schema: relation.schema,
					name: relation.name,
					oid: relation.oid,
				});
			}),
		]);
	};

	const observation = (
		verified: readonly CatalogVerifiedRelation[],
		observed: StateObservation,
	): ComposedCatalogInspection =>
		Object.freeze({
			observed: true,
			verified,
			resourceRows: observed.resourceRows,
			deploymentPresent: observed.deploymentPresent,
			familiesPresent: observed.familiesPresent,
			bindingsPresent: observed.bindingsPresent,
			firstState: observed.firstState,
			firstNonLedgerState: observed.firstNonLedgerState,
			firstResource: observed.firstResource,
		});

	async function lockPostgres(
		query: InspectionQuery,
		mode?: "timeout_already_set",
	): Promise<CatalogInspection | undefined> {
		if (mode === undefined) await query(PG_LOCK_TIMEOUT, []);
		else if (mode !== "timeout_already_set") fail();
		const sources = await schema.compose.lockPostgres(query);
		if (!sources.compatible) return schemaRefusal(sources);
		const locked = await structure.compose.lockPostgres(query, "timeout_already_set");
		if (!locked.structureMatches) return structureRefusal(locked, structureRoles);
		return undefined;
	}

	async function verifyPostgres(
		query: InspectionQuery,
		priorInput: readonly PriorIdentity[],
	): Promise<ComposedCatalogInspection> {
		const prior = priorIdentities(priorInput, "postgres");
		const priorOids = prior.map((identity) => identity.oid as string);
		// 3. Identity of the source and ledger relations, disjoint from the prior phase.
		const headers = await schema.compose.identifyPostgres(query);
		for (const header of headers) if (priorOids.includes(header.oid)) fail();
		// 4. The structure verifier against prior, source and ledger OIDs only.
		const structural = await structure.compose.verifyPostgres(query, [
			...priorOids,
			...headers.map((header) => header.oid),
		]);
		if (!structural.structureMatches) return refused(structureRefusal(structural, structureRoles));
		const verified = merge(headers, structural.verified);
		const at = indexVerified(verified);
		// 5. Source and ledger metadata, the tenant representation, then the privilege probes.
		const metadata = await schema.compose.verifyPostgres(query, headers);
		if ("compatible" in metadata) return refused(schemaRefusal(metadata));
		if (
			captured.source.mode === "membership-table" &&
			(metadata.tenantType === "uuid") !== (plan.tenantSqlType === "uuid")
		)
			return refused(
				Object.freeze({
					catalogMatches: false,
					phase: "schema",
					relation: "source_membership",
					familyIndex: null,
					reason: "tenant_type_mismatch",
				}),
			);
		const guard = await PgReadGuard.create(query, [
			...priorOids,
			...verified.map((relation) => relation.oid as string),
		]);
		const probed = await schema.compose.probePostgres(query, headers, guard);
		if (!probed.compatible) return refused(schemaRefusal(probed));
		// 6. Registration rows, seeds, inventory and state, then the final resolution.
		const registered = await registration.compose.readPostgres(query, structural.verified, guard);
		if (!registered.registrationsMatch) return refused(registrationRefusal(registered));
		const target = (relation: string, familyIndex: number | null = null) => {
			const found = at(relation, familyIndex);
			return { oid: found.oid as string, sql: `${quote(found.schema)}.${quote(found.name)}` };
		};
		const pgRegistrations = registrations as Extract<typeof registrations, { dialect: "postgres" }>;
		const seedSpec: PgSeedSpec = {
			origin: target("access_delivery_origin"),
			codec: target("control_tenantKeyCodec"),
			auditTables: pgRegistrations.accessDeliveryOrigins.map((origin) => origin.auditTable),
			profileId: pgRegistrations.tenantKeyCodec.profileId,
			tenantType: plan.tenantSqlType as "text" | "uuid",
		};
		const seeds = await checkPostgresSeeds(query, seedSpec, guard);
		if (!seeds.ok) return refused(seedRefusal(seeds));
		const finding = await inventoryPostgres(
			query,
			[...prior, ...verified.map((relation): InventoryIdentity => relation)],
			scope,
		);
		if (finding !== undefined) return refused(inventoryRefusal(finding));
		const observed = await observeState(
			query,
			state,
			(probe: StateProbe): ProbeTarget => ({
				dialect: "postgres",
				target: target(probe.relation, probe.familyIndex),
			}),
			seeds.codecState,
			guard,
		);
		if ("refused" in observed) {
			const { relation, familyIndex } = observed.refused;
			if (
				relation === "ledger_deployment" ||
				relation === "ledger_families" ||
				relation === "ledger_bindings"
			)
				return refused(
					Object.freeze({
						catalogMatches: false,
						phase: "schema",
						relation,
						familyIndex: null,
						reason: "privilege_missing",
					}),
				);
			return refused(
				Object.freeze({
					catalogMatches: false,
					phase: "structure",
					relation: closed<StructureRelationRole>(relation, structureRoles),
					familyIndex: familyIndexOf(familyIndex),
					reason: "privilege_missing",
				}),
			);
		}
		await pgFinalResolution(
			query,
			verified.map((relation) => ({
				oid: relation.oid as string,
				sql: `${quote(relation.schema)}.${quote(relation.name)}`,
				bare: bare.get(`${relation.schema}\0${relation.name}`) ?? null,
			})),
			guard,
		);
		return observation(verified, observed);
	}

	async function verifySqlite(
		query: InspectionQuery,
		priorInput: readonly PriorIdentity[],
	): Promise<ComposedCatalogInspection> {
		const prior = priorIdentities(priorInput, "sqlite");
		const sources = await schema.sqlite(query);
		if (!sources.compatible) return refused(schemaRefusal(sources));
		const structural = await structure.compose.verifySqlite(query);
		if (!structural.structureMatches) return refused(structureRefusal(structural, structureRoles));
		const verified = merge(
			schema.compose.relations.map((relation) => ({ ...relation, oid: null })),
			structural.verified,
		);
		const at = indexVerified(verified);
		for (const relation of verified) if (relation.schema !== "main") fail();
		const registered = await registration.compose.readSqlite(query, structural.verified);
		if (!registered.registrationsMatch) return refused(registrationRefusal(registered));
		// The caches, by the verified `main` names re-quoted here.
		const name = (relation: string, familyIndex: number | null = null) =>
			at(relation, familyIndex).name;
		const caches = cacheSpecs.map((spec, familyIndex) => {
			if (
				spec.application !== name("resource", familyIndex) ||
				spec.prefix !== plan.families[familyIndex]?.storage.sharingTablePrefix
			)
				fail();
			return spec;
		});
		const seeds = await checkSqliteCaches(
			query,
			`main.${quote(name("sharing_descriptor_binding"))}`,
			caches,
		);
		if (!seeds.ok) return refused(seedRefusal(seeds));
		const finding = await inventorySqlite(query, [...prior, ...verified], scope);
		if (finding !== undefined) return refused(inventoryRefusal(finding));
		const observed = await observeState(
			query,
			state,
			(probe: StateProbe): ProbeTarget => ({
				dialect: "sqlite",
				name: name(probe.relation, probe.familyIndex),
			}),
			false,
		);
		if ("refused" in observed) fail();
		return observation(verified, observed);
	}

	const compose = Object.freeze({ lockPostgres, verifyPostgres, verifySqlite });
	return Object.freeze({
		dialect,
		async postgres(query: InspectionQuery): Promise<CatalogInspection> {
			const locked = await lockPostgres(query);
			if (locked !== undefined) return locked;
			const composed = await verifyPostgres(query, []);
			return reduce(composed);
		},
		async sqlite(query: InspectionQuery): Promise<CatalogInspection> {
			const composed = await verifySqlite(query, []);
			return reduce(composed);
		},
		compose,
	});
}
