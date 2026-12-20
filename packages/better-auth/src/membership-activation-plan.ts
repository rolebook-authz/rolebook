import { randomUUID } from "node:crypto";
import type { CapturedBinding } from "./membership-binding-config.js";
import type { EnrollmentPlan } from "./membership-enrollment-plan.js";
import { postgresEnrollment } from "./membership-enrollment-postgres.js";
import { sqliteEnrollment } from "./membership-enrollment-sqlite.js";
import { pgErrorCode } from "./membership-inspection-postgres-identity.js";
import type { InspectionQuery } from "./membership-inspection-sqlite-metadata.js";
import {
	digest,
	one,
	opaque,
	Refusal,
	requireFact,
	session,
	table,
	type Session,
} from "./membership-reconciliation-layout.js";
import {
	enrollmentWitness,
	LIVE_USER_SQL,
	planReconciliation,
	verifyDeployment,
	verifyActivationIdentity,
	type EnrollmentWitness,
} from "./membership-reconciliation-plan.js";
import { postgresLayout, withPinnedSearchPath } from "./membership-reconciliation-postgres.js";
import { sqliteLayout } from "./membership-reconciliation-sqlite.js";
import { quote } from "./tables.js";
import type { ReconciliationSeal } from "./tenancy-contract.js";

export type ActivationResult =
	| Readonly<{ status: "activated" | "already_activated"; seal: ReconciliationSeal }>
	| Readonly<{ status: "refused"; reason: string }>;

function refused(reason: string): ActivationResult {
	return Object.freeze({ status: "refused", reason });
}

async function marker(s: Session): Promise<ReconciliationSeal> {
	const fields = s.textColumns([
		"deployment_id",
		"restore_epoch",
		"sha256_digest",
		"layout_digest",
	]);
	const row = one(
		await fields.query(
			`SELECT singleton,format_version,${fields.sql},CAST(initial_count AS text) AS n FROM ${s.rec.arming} LIMIT 2`,
			[],
		),
	);
	requireFact(
		String(row.singleton) === "1" &&
			String(row.format_version) === "1" &&
			row.deployment_id === s.c.deploymentId,
	);
	const { restore_epoch: epoch, n: count, sha256_digest: witness, layout_digest: layout } = row;
	opaque(epoch);
	requireFact(
		typeof count === "string" && /^(0|[1-9][0-9]{0,5})$/.test(count) && Number(count) <= 100000,
	);
	for (const d of [layout, witness]) requireFact(typeof d === "string" && /^[0-9a-f]{64}$/.test(d));
	return Object.freeze({ epoch, count, witness: witness as string, layout: layout as string });
}

function matches(a: ReconciliationSeal, b: ReconciliationSeal) {
	return (
		a.epoch === b.epoch && a.count === b.count && a.layout === b.layout && a.witness === b.witness
	);
}

export async function verifyActivation(
	binding: CapturedBinding,
	seal: ReconciliationSeal,
	query: InspectionQuery,
) {
	const s = session(binding, query);
	await withPinnedSearchPath(
		s,
		async () => {
			requireFact(
				(s.pg ? await postgresLayout(s, "inspection") : await sqliteLayout(s, true)) ===
					seal.layout,
			);
			requireFact(matches(await marker(s), seal));
			await verifyActivationIdentity(s);
		},
		true,
	);
}

export async function activateEnrollment(
	plan: EnrollmentPlan,
	query: InspectionQuery,
	taint: (() => void) | undefined,
	operationId: string,
	expected: ReconciliationSeal | undefined,
	runtimeRole: string | undefined,
): Promise<ActivationResult> {
	const { c, bareUser } = plan;
	const s = session(c, query);
	try {
		opaque(operationId);
		if (runtimeRole !== undefined)
			requireFact(
				s.pg &&
					typeof runtimeRole === "string" &&
					/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(runtimeRole) &&
					runtimeRole.toLowerCase() !== "public",
			);
		// The random installation identity and operation/configuration digest are
		// persisted together in the immutable epoch. Live rows are deliberately
		// absent from the retry key. Their initial witness is verified from history.
		const fingerprint = digest("activation", [
			operationId,
			c.dialect,
			c.deploymentId,
			c.expectedSource,
			c.expectedCatalog,
			c.ledger.deployment.sql,
			c.ledger.families.sql,
			c.ledger.bindings.sql,
			String(bareUser),
			runtimeRole ?? null,
		]);
		let witness: EnrollmentWitness | undefined;
		const enrollment: EnrollmentPlan = {
			...plan,
			witness(source) {
				witness = enrollmentWitness(
					c,
					source.map((e) => ({
						tenant_id: e.tenantId,
						subject_id: e.userId,
						tenure: e.mode === "membership-table" ? e.membershipIncarnation : null,
						account: e.userIncarnation ?? null,
					})),
				);
			},
		};
		let result;
		if (s.pg) {
			requireFact(taint);
			result = await postgresEnrollment(enrollment)(query, taint);
		} else result = await sqliteEnrollment(enrollment)(query);
		if (!result.enrolled) {
			if (result.reason !== "boundary_unproven") return refused(result.reason);
			// Enrollment has acquired its global advisory fence (SQLite: BEGIN IMMEDIATE).
			// A reserved namespace is never a reason to provision a second installation.
			const present = await query(
				s.pg
					? `SELECT c.relowner OPERATOR(pg_catalog.=)
 (SELECT oid FROM pg_catalog.pg_roles WHERE rolname OPERATOR(pg_catalog.=) CURRENT_USER) AS owner
 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace
 WHERE n.nspname OPERATOR(pg_catalog.=) 'rolebook_reconciliation'
 AND c.relname OPERATOR(pg_catalog.=) 'rblm_rec_arming' AND c.relkind OPERATOR(pg_catalog.=) 'r'`
					: "SELECT 1 FROM main.sqlite_schema WHERE name='rblm_rec_arming' AND type='table'",
				[],
			);
			if (present.length !== 1) return refused(result.reason);
			if (s.pg && present[0]?.owner !== true) return refused("privilege_missing");
			if (bareUser) {
				const user = c.catalog.relations.find((r) => r.role === "source_user");
				requireFact(
					user && one(await query(LIVE_USER_SQL, [quote(user.name), table(user)])).same === true,
				);
			}
			return await withPinnedSearchPath(
				s,
				async () => {
					const seal = await marker(s);
					if (
						!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.[a-f0-9]{64}$/.test(
							seal.epoch,
						) ||
						seal.epoch.slice(36) !== `.${fingerprint}` ||
						(expected !== undefined && !matches(expected, seal))
					)
						return refused("activation_mismatch");
					await verifyDeployment(s, seal, true);
					return Object.freeze({ status: "already_activated" as const, seal });
				},
				true,
			);
		}
		if (expected !== undefined || result.status !== "created")
			return refused("activation_mismatch");
		requireFact(witness);
		const epoch = `${randomUUID()}.${fingerprint}`;
		const seal = await planReconciliation(c, epoch, { bareUser }).arm(query, witness, {
			runtimeRole,
		});
		return Object.freeze({ status: "activated", seal });
	} catch (error) {
		if (error instanceof Refusal)
			return refused(
				error.reason === "authorization_required" ? "privilege_missing" : "layout_changed",
			);
		if (pgErrorCode(error) === "42501") return refused("privilege_missing");
		throw error;
	}
}
