/**
 * Trusted OFFLINE tenant-key codec repair (codec packet v3 "Offline repair, including quarantine";
 * normative v2 "Legacy data"). C1 maintenance API — not an actor, command or public facade, and not
 * exported from the package entry.
 *
 * Documented preconditions (NOT checked by any online coexistence claim): every old writer, command
 * process and policy publisher of the profile is drained and stays stopped until this returns; the
 * caller connects as the control relations' owner. The repair takes ACCESS EXCLUSIVE maintenance
 * locks in the order registry (T0) → codec header → B → A → H → link → inventory → principal
 * generation, so nothing can observe intermediate rows even if the precondition is violated: a
 * store transaction reads the header before B, so it blocks (or completes) first and then sees the
 * result — the header-before-B order leaves no lock cycle with it.
 *
 * In ONE transaction:
 * 1. header must be `repair_required` (else nothing to do);
 * 2. the codec is the unanimous decode of the complete descriptor registry (never operator-supplied);
 *    a mixed/empty/malformed registry refuses;
 * 3. the full control inventory (B, A, H, link, inventory, principal generation) is read; every key
 *    must be valid under the codec; keys are grouped by canonical form;
 * 4. per group: an authority-bearing key is one with A or a sticky B. Two or more ⇒ collision ⇒
 *    refused atomically. A and sticky B must coincide on that one key (the sole coherent sticky
 *    lifecycle), else refused. Nonsticky B aliases are inert and merge into one canonical B whose
 *    revision is max(group revisions) + 1 (never an admission). Rows of a non-authority key in any
 *    A-referential/enrolled relation are refused (incomplete inventory);
 * 5. an authority key that is not canonical is rewritten by an in-table copy/swap that keeps every
 *    relation, FK, trigger, CHECK and index exactly as migrated: canonical B/A/H/link/principal
 *    generation rows are inserted (FK parents first; all links in one statement so the
 *    self-referential parent FK is checked at statement end), then the alias rows are deleted
 *    (links deepest-first because the parent FK is ON DELETE RESTRICT). The permanence triggers on
 *    B/A refuse row DELETE, so the two named triggers are disabled for the alias deletes and
 *    re-enabled in the same transaction (DDL is transactional; ACCESS EXCLUSIVE is already held, so
 *    no other session can observe the window; nothing else about the shape changes).
 *    The new A gets lifecycle generation = the merged B revision; building/active ⇒ `building`;
 *    quarantined STAYS quarantined with its quarantine tuple and `resumes = building`; both receipt
 *    digests and the inheriting types are cleared; the write-once bootstrap descriptor digest and
 *    issuer columns are kept. Inventory/verifier/repair progress of the old spelling is deleted (it
 *    is derived evidence); control receipts do not exist yet in this profile. Flat journal/receipt
 *    rows are never rewritten;
 * 6. every key is re-validated canonical, A ⇔ sticky B coherence is re-proved, and the header moves
 *    `repair_required → bound(codec)` in the same transaction (the deferred admission guard then
 *    holds at commit).
 * Any refusal throws inside the transaction: nothing is written and the header stays
 * `repair_required` (the profile stays unavailable).
 */
import { type HierarchyControlProfile, hierarchyControlTables } from "./hierarchy-profile.js";
import { asString } from "./rows.js";
import { quoteIdentifier } from "./schema.js";
import {
	type ParameterizedSqlExecutor,
	type SerializablePostgresTransaction,
	type SqlRow,
	withSerializableRetry,
} from "./sql.js";
import {
	normalizeControlTenantKey,
	type PostgresTenantCodec,
	readCodecHeader,
	readRegistryCodec,
} from "./tenant-key-codec.js";

export type TenantKeyCodecRepairRefusal =
	| "registry_nonuniform"
	| "invalid_key"
	| "authority_collision"
	| "incoherent_authority"
	| "incomplete_inventory";

export type TenantKeyCodecRepairResult =
	| { readonly status: "not_required"; readonly state: "unbound" | "bound" }
	| {
			readonly status: "bound";
			readonly codec: PostgresTenantCodec;
			/** Authority keys rewritten to their canonical key (A demoted / kept quarantined). */
			readonly rewritten: readonly { readonly from: string; readonly to: string }[];
			/** Inert nonsticky B aliases merged into one canonical B. */
			readonly merged: readonly { readonly from: readonly string[]; readonly to: string }[];
	  }
	| { readonly status: "refused"; readonly reason: TenantKeyCodecRepairRefusal };

export interface RepairPostgresTenantKeyCodecOptions {
	readonly executor: ParameterizedSqlExecutor;
	readonly profile: HierarchyControlProfile;
}

class RepairRefused extends Error {
	constructor(readonly reason: TenantKeyCodecRepairRefusal) {
		super(`Tenant key codec repair refused: ${reason}`);
	}
}

const COUNTER = /^(0|[1-9][0-9]*)$/;

interface Group {
	readonly canonical: string;
	readonly keys: Set<string>;
}

export async function repairPostgresTenantKeyCodec(
	options: RepairPostgresTenantKeyCodecOptions,
): Promise<TenantKeyCodecRepairResult> {
	const tables = hierarchyControlTables(options.profile);
	const q = (name: string) => quoteIdentifier(name);
	const registry = q(tables.descriptorProfile);
	const header = q(tables.tenantKeyCodec);
	const barrier = q(tables.barrier);
	const admission = q(tables.admission);
	const hierarchy = q(tables.hierarchyTenant);
	const link = q(tables.link);
	const semantics = q(tables.authoritySemantics);
	const inventory = q(tables.inventory);
	const generation = q(tables.principalGeneration);
	// C1: control receipts J and verifier progress are tenant-keyed,
	// A-referential, history/derived state. They join the full inventory and the exclusive locks, and
	// for a rewritten tenant they are DELETED (never copied or re-keyed) before the old A disappears.
	const receipt = q(tables.controlReceipt);
	const progress = q(tables.verifierProgress);
	const barrierPermanence = quoteIdentifier(`${tables.names.barrier}_refuse_delete`);
	const admissionPermanence = quoteIdentifier(`${tables.names.admission}_refuse_delete`);
	try {
		return await withSerializableRetry(
			options.executor,
			async (tx: SerializablePostgresTransaction): Promise<TenantKeyCodecRepairResult> => {
				// Exclusive maintenance locks: registry (T0), then the codec HEADER, then B and the rest of
				// the control family (C0-2). Every store/adapter transaction reads the header (profile
				// binding) BEFORE it reaches B, so taking the header before B leaves no header-then-B
				// cycle: such a transaction blocks on the header (or, already holding it, finishes before
				// repair proceeds) and then sees the completed repair — never a deadlock abort.
				for (const relation of [
					registry,
					header,
					barrier,
					admission,
					hierarchy,
					link,
					semantics,
					inventory,
					receipt,
					progress,
					generation,
				])
					await tx.query(`LOCK TABLE ${relation} IN ACCESS EXCLUSIVE MODE`);
				const state = await readCodecHeader(tx, tables, "update");
				if (state.state !== "repair_required")
					return Object.freeze({ status: "not_required" as const, state: state.state });
				const codec = await readRegistryCodec(tx, tables);
				if (codec === "mixed" || codec === "empty") throw new RepairRefused("registry_nonuniform");
				// Full inventory (every control relation that carries a tenant key).
				const keysOf = async (relation: string) =>
					(await tx.query<SqlRow>(`SELECT DISTINCT tenant_id FROM ${relation}`)).rows.map(
						(row) => asString(row.tenant_id) ?? "",
					);
				const barriers = new Map<string, { revision: bigint; sticky: string | null }>();
				for (const row of (
					await tx.query<SqlRow>(
						`SELECT tenant_id, revision::text AS revision, enrollment_lifecycle::text AS sticky FROM ${barrier}`,
					)
				).rows) {
					const revision = asString(row.revision);
					if (revision === undefined || !COUNTER.test(revision))
						throw new RepairRefused("incomplete_inventory");
					barriers.set(asString(row.tenant_id) ?? "", {
						revision: BigInt(revision),
						sticky: row.sticky === null ? null : (asString(row.sticky) ?? null),
					});
				}
				const admitted = new Set(await keysOf(admission));
				const referential = {
					hierarchy: new Set(await keysOf(hierarchy)),
					link: new Set(await keysOf(link)),
					semantics: new Set(await keysOf(semantics)),
					inventory: new Set(await keysOf(inventory)),
					receipt: new Set(await keysOf(receipt)),
					progress: new Set(await keysOf(progress)),
					generation: new Set(await keysOf(generation)),
				};
				const groups = new Map<string, Group>();
				const every = new Set<string>([
					...barriers.keys(),
					...admitted,
					...Object.values(referential).flatMap((set) => [...set]),
				]);
				for (const key of every) {
					const canonical = normalizeControlTenantKey(key, codec);
					if (canonical === undefined) throw new RepairRefused("invalid_key");
					const group = groups.get(canonical) ?? { canonical, keys: new Set<string>() };
					group.keys.add(key);
					groups.set(canonical, group);
				}
				const rewritten: { from: string; to: string }[] = [];
				const merged: { from: string[]; to: string }[] = [];
				const plans: (() => Promise<void>)[] = [];
				let triggersDisabled = false;
				const disablePermanence = async () => {
					if (triggersDisabled) return;
					triggersDisabled = true;
					await tx.query(`ALTER TABLE ${barrier} DISABLE TRIGGER ${barrierPermanence}`);
					await tx.query(`ALTER TABLE ${admission} DISABLE TRIGGER ${admissionPermanence}`);
				};
				for (const group of groups.values()) {
					const keys = [...group.keys].sort();
					const authority = keys.filter(
						(key) => admitted.has(key) || (barriers.get(key)?.sticky ?? null) !== null,
					);
					if (authority.length > 1) throw new RepairRefused("authority_collision");
					const owner = authority[0];
					// Enrolled/A-referential evidence may exist only under the authority key.
					for (const key of keys)
						if (
							key !== owner &&
							(referential.hierarchy.has(key) ||
								referential.link.has(key) ||
								referential.inventory.has(key) ||
								referential.semantics.has(key) ||
								referential.receipt.has(key) ||
								referential.progress.has(key) ||
								referential.generation.has(key))
						)
							throw new RepairRefused("incomplete_inventory");
					if (owner !== undefined) {
						const sticky = barriers.get(owner)?.sticky ?? null;
						if (!admitted.has(owner) || sticky === null)
							throw new RepairRefused("incoherent_authority");
					}
					const revisions = keys.map((key) => barriers.get(key)?.revision ?? 0n);
					const next = (revisions.reduce((a, b) => (a > b ? a : b), 0n) + 1n).toString();
					const canonical = group.canonical;
					const aliases = keys.filter((key) => key !== canonical);
					if (owner !== undefined && owner !== canonical) {
						rewritten.push({ from: owner, to: canonical });
						const sticky = barriers.get(owner)?.sticky as string;
						plans.push(async () => {
							await disablePermanence();
							// B: one canonical row, revision max+1, the sole coherent sticky lifecycle.
							await tx.query(
								`INSERT INTO ${barrier} (tenant_id, revision, enrollment_lifecycle) VALUES ($1, $2::bigint, $3::bigint)
ON CONFLICT (tenant_id) DO UPDATE SET revision = EXCLUDED.revision, enrollment_lifecycle = EXCLUDED.enrollment_lifecycle`,
								[canonical, next, sticky],
							);
							// A: copied column-for-column under the canonical key, new lifecycle generation,
							// building (quarantined stays quarantined, resumes building), receipts cleared.
							await tx.query(
								`INSERT INTO ${admission}
SELECT (jsonb_populate_record(NULL::${admission}, to_jsonb(a) || jsonb_build_object(
  'tenant_id', $2::text,
  'lifecycle_generation', $3::bigint,
  'state', CASE WHEN a.state = 'quarantined' THEN 'quarantined' ELSE 'building' END,
  'resumes_state', CASE WHEN a.state = 'quarantined' THEN 'building' ELSE NULL END,
  'receipt_digest', NULL,'last_admitted_receipt_digest',NULL,'last_admitted_lifecycle_generation',NULL,
  'receipt_bootstrap_digest', NULL,
  'inheriting_types', '[]'))).*
FROM ${admission} a WHERE a.tenant_id = $1`,
								[owner, canonical, next],
							);
							// H (A-referential): copied; its revision advances so no cached link revision
							// of the old spelling can match.
							await tx.query(
								`INSERT INTO ${hierarchy}
SELECT (jsonb_populate_record(NULL::${hierarchy}, to_jsonb(h) || jsonb_build_object(
  'tenant_id', $2::text, 'revision', h.revision + 1))).*
FROM ${hierarchy} h WHERE h.tenant_id = $1`,
								[owner, canonical],
							);
							// Links: ONE statement (the self-referential parent FK is checked at its end).
							await tx.query(
								`INSERT INTO ${link}
SELECT (jsonb_populate_record(NULL::${link}, to_jsonb(l) || jsonb_build_object('tenant_id', $2::text))).*
FROM ${link} l WHERE l.tenant_id = $1`,
								[owner, canonical],
							);
							// Principal generations are monotonic fences: carried over, never reset.
							await tx.query(
								`INSERT INTO ${generation}
SELECT (jsonb_populate_record(NULL::${generation}, to_jsonb(p) || jsonb_build_object('tenant_id', $2::text))).*
FROM ${generation} p WHERE p.tenant_id = $1`,
								[owner, canonical],
							);
							// Swap out the old spelling: derived progress first, links deepest-first
							// (ON DELETE RESTRICT parent FK), then H, A and every alias B.
							await tx.query(`DELETE FROM ${semantics} WHERE tenant_id=$1`, [owner]);
							await tx.query(`DELETE FROM ${inventory} WHERE tenant_id = $1`, [owner]);
							// J (history) and verifier progress (derived) of the old spelling: deleted,
							// never carried to the canonical key.
							await tx.query(`DELETE FROM ${receipt} WHERE tenant_id = $1`, [owner]);
							await tx.query(`DELETE FROM ${progress} WHERE tenant_id = $1`, [owner]);
							await tx.query(`DELETE FROM ${generation} WHERE tenant_id = $1`, [owner]);
							for (;;) {
								const removed = await tx.query(
									`DELETE FROM ${link} l WHERE l.tenant_id = $1 AND NOT EXISTS (
  SELECT 1 FROM ${link} c WHERE c.tenant_id = l.tenant_id AND c.parent_type = l.resource_type AND c.parent_id = l.resource_id)`,
									[owner],
								);
								if ((removed.rowCount ?? 0) === 0) break;
							}
							await tx.query(`DELETE FROM ${hierarchy} WHERE tenant_id = $1`, [owner]);
							await tx.query(`DELETE FROM ${admission} WHERE tenant_id = $1`, [owner]);
							for (const alias of aliases)
								await tx.query(`DELETE FROM ${barrier} WHERE tenant_id = $1`, [alias]);
						});
					} else if (aliases.some((key) => barriers.has(key))) {
						// Inert nonsticky aliases only (the authority, if any, is already canonical):
						// one canonical B at max+1, its own sticky lifecycle (if any) kept. No admission.
						merged.push({ from: aliases, to: canonical });
						plans.push(async () => {
							await disablePermanence();
							await tx.query(
								`INSERT INTO ${barrier} (tenant_id, revision, enrollment_lifecycle) VALUES ($1, $2::bigint, NULL)
ON CONFLICT (tenant_id) DO UPDATE SET revision = EXCLUDED.revision`,
								[canonical, next],
							);
							for (const alias of aliases)
								await tx.query(`DELETE FROM ${barrier} WHERE tenant_id = $1`, [alias]);
						});
					}
				}
				// Disabled before the first copy (no deferred event may be pending at an ALTER TABLE).
				if (plans.length > 0) await disablePermanence();
				for (const plan of plans) await plan();
				// Canonical validation of the complete inventory, then A ⇔ sticky B coherence.
				for (const relation of [
					barrier,
					admission,
					hierarchy,
					link,
					semantics,
					inventory,
					receipt,
					progress,
					generation,
				])
					for (const key of await keysOf(relation))
						if (normalizeControlTenantKey(key, codec) !== key)
							throw new RepairRefused("invalid_key");
				const incoherent = await tx.query<SqlRow>(
					`SELECT 1 AS bad FROM ${admission} a LEFT JOIN ${barrier} b ON b.tenant_id = a.tenant_id
WHERE b.enrollment_lifecycle IS NULL
UNION ALL
SELECT 1 FROM ${barrier} b WHERE b.enrollment_lifecycle IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM ${admission} a WHERE a.tenant_id = b.tenant_id)
LIMIT 1`,
				);
				if (incoherent.rows.length !== 0) throw new RepairRefused("incoherent_authority");
				const bound = await tx.query(
					`UPDATE ${header} SET state = 'bound', codec = $1 WHERE state = 'repair_required' RETURNING 1`,
					[codec],
				);
				if (bound.rows.length !== 1) throw new RepairRefused("incomplete_inventory");
				// The deferred admission codec guard now runs (header bound, canonical keys), so no
				// event is pending when the permanence triggers are re-enabled in this transaction.
				await tx.query("SET CONSTRAINTS ALL IMMEDIATE");
				if (triggersDisabled) {
					await tx.query(`ALTER TABLE ${barrier} ENABLE TRIGGER ${barrierPermanence}`);
					await tx.query(`ALTER TABLE ${admission} ENABLE TRIGGER ${admissionPermanence}`);
				}
				return Object.freeze({
					status: "bound" as const,
					codec,
					rewritten: Object.freeze(rewritten.map((entry) => Object.freeze(entry))),
					merged: Object.freeze(
						merged.map((entry) =>
							Object.freeze({ from: Object.freeze([...entry.from]), to: entry.to }),
						),
					),
				});
			},
			{ attempts: 1 },
		);
	} catch (error) {
		if (error instanceof RepairRefused)
			return Object.freeze({ status: "refused" as const, reason: error.reason });
		throw error;
	}
}
