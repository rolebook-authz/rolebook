/**
 * Freeze B type-surface checks, compiled by `bun run typecheck:tests` (never executed). The public
 * factories accept no bound tenancy field; an admission narrows on `status`; a ticket is opaque and
 * cannot be built by hand.
 */
import type { CreateBetterAuthSharingOptions } from "../src/factory.js";
import type { MembershipEnrollment } from "../src/membership-enrollment.js";
import type { Mandate } from "../src/membership-reconciliation-intent.js";
import type { Seal } from "../src/membership-reconciliation-layout.js";
import type {
	AdmissionRequest,
	AdmissionResult,
	ReconcileResult,
} from "../src/membership-reconciliation.js";
import type { CreatePostgresBetterAuthSharingOptions } from "../src/postgres.js";
import type { CreateSqliteBetterAuthSharingOptions } from "../src/sqlite.js";
import type {
	Admission,
	AdmissionTicket,
	BoundEnrollment,
	BoundKit,
	BoundKitMode,
	BoundModeOf,
	FirstAdmission,
	FirstAdmissionRequest,
	Reconciliation,
	ReconciliationMandate,
	ReconciliationPhase,
	ReconciliationSeal,
	Selection,
} from "../src/tenancy-contract.js";
import type { buildTenancyKit } from "../src/tenancy-runtime.js";

export function publicFactoryOptions(
	base: CreateBetterAuthSharingOptions,
	sqlite: CreateSqliteBetterAuthSharingOptions,
	postgres: CreatePostgresBetterAuthSharingOptions,
) {
	const options: CreateBetterAuthSharingOptions[] = [
		// @ts-expect-error a public factory has no tenancy option
		{ ...base, tenancy: { mode: "single" } },
		// @ts-expect-error a public factory has no deploymentId option
		{ ...base, deploymentId: "deployment-1" },
		// @ts-expect-error a public factory has no ledger option
		{ ...base, ledger: {} },
		// @ts-expect-error a public factory has no catalog option
		{ ...base, catalog: {} },
	];
	// @ts-expect-error the SQLite factory has no tenancy option either
	const sq: CreateSqliteBetterAuthSharingOptions = { ...sqlite, tenancy: { mode: "single" } };
	// @ts-expect-error the PostgreSQL factory has no deploymentId option either
	const pg: CreatePostgresBetterAuthSharingOptions = { ...postgres, deploymentId: "deployment-1" };
	return [options, sq, pg];
}

export function admissionNarrowing(admission: Admission): string {
	// @ts-expect-error the tenant exists only once the admission is ready
	void admission.tenant;
	if (admission.status === "no_active_organization") {
		// @ts-expect-error a refusal carries no ticket
		void admission.ticket;
		return "none";
	}
	const ticket: AdmissionTicket = admission.ticket;
	void ticket;
	return `${admission.actor}@${admission.tenant}`;
}

export function ticketsAreOpaque(): void {
	// @ts-expect-error a ticket cannot be built from an empty object
	const empty: AdmissionTicket = {};
	// @ts-expect-error nor from a lookalike brand key
	const lookalike: AdmissionTicket = { brand: true };
	// @ts-expect-error nor by widening an unrelated frozen object
	const frozen: AdmissionTicket = Object.freeze({ status: "ready" });
	void [empty, lookalike, frozen];
}

export function selections(): Selection[] {
	return [
		{ kind: "session" },
		{ kind: "route", tenantId: "acme" },
		{ kind: "active", resolveTenant: async () => "acme" },
		// @ts-expect-error a route selection needs its tenant
		{ kind: "route" },
		// @ts-expect-error no other selection kind exists
		{ kind: "organization", tenantId: "acme" },
	];
}

// ---------------------------------------------------------------------------------------------
// Q2: the bound kit's mode is a declaration-only brand with a private extractor; the private R19
// operator types are by identity with the Wave 2 internals they forward.
// ---------------------------------------------------------------------------------------------

type Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
function assertType<T extends true>(): T | undefined {
	return undefined;
}

export function boundModeBrand(
	single: BoundKit<never, "single">,
	table: BoundKit<never, "membership-table">,
	either: BoundKit,
) {
	assertType<Equal<BoundKitMode<typeof single>, "single">>();
	assertType<Equal<BoundKitMode<typeof table>, "membership-table">>();
	assertType<Equal<BoundKitMode<typeof either>, "single" | "membership-table">>();
	assertType<Equal<BoundKitMode<{ mode: "single" }>, never>>();
	// @ts-expect-error a membership-table kit is not a single kit
	const wrong: BoundKit<never, "single"> = table;
	// @ts-expect-error the brand cannot be forged with a lookalike property
	const forged: BoundKit<never, "single"> = { ...single, mode: "single" } as Omit<
		typeof single,
		never
	> & { brand: "single" };
	void [wrong, forged];
}

export function boundModeOfOptions() {
	assertType<Equal<BoundModeOf<{ tenancy: { mode: "single" } }>, "single">>();
	assertType<Equal<BoundModeOf<{ tenancy: { mode: "membership-table" } }>, "membership-table">>();
	assertType<
		Equal<BoundModeOf<{ tenancy: { mode: "single" | "membership-table" } }>, BoundModeOf<unknown>>
	>();
	assertType<Equal<BoundModeOf<{ tenancy: { mode: string } }>, "single" | "membership-table">>();
	type Built = Awaited<ReturnType<typeof buildTenancyKit<never, { tenancy: { mode: "single" } }>>>;
	assertType<Equal<BoundKitMode<Built>, "single">>();
}

export function operatorTypesForwardWaveTwo() {
	assertType<Equal<BoundEnrollment, MembershipEnrollment>>();
	assertType<Equal<ReconciliationSeal, Readonly<Seal>>>();
	assertType<Equal<FirstAdmissionRequest, AdmissionRequest>>();
	assertType<Equal<FirstAdmission, AdmissionResult>>();
	assertType<Equal<Reconciliation, ReconcileResult>>();
	assertType<Equal<ReconciliationPhase, Mandate["phase"]>>();
	assertType<Equal<ReconciliationMandate, Readonly<Omit<Mandate, "phase">>>>();
}
