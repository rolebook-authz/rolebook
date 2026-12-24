/**
 * Internal (no package export): the frozen types and constants of the Phase 1C tenancy contract.
 *
 * Types and constants only. This module imports nothing at runtime, so the browser graph, the
 * public entries and the Wave 4 tracks (server, client, ORM bindings) can name the contract without
 * reaching the tenancy kit's registries, its composition root or any membership module. The one
 * import is type-only and erased: the organization kit shape a bound kit carries.
 */
import type {
	BetterAuthSharingResources,
	BoundBetterAuthSharingKit,
	BoundTenancyMarker,
} from "./factory.js";

/** The three tenancy modes a kit runs in. */
export type TenancyMode = "organization" | "single" | "membership-table";

/** The authenticated session facts admission reads: never headers, a body or a client choice. */
export type SessionFacts = Readonly<{
	actor: string;
	activeOrganizationId?: string;
	sessionCurrent?: () => Promise<boolean>;
}>;

/** The application's tenant choice for an actor in `membership-table` mode. */
export type ResolveTenant = (
	input: Readonly<{ actor: string }>,
) => string | null | undefined | Promise<string | null | undefined>;

/** How the tenant of one admission is selected. */
export type Selection =
	| Readonly<{ kind: "session" }>
	| Readonly<{ kind: "active"; resolveTenant: ResolveTenant }>
	| Readonly<{ kind: "route"; tenantId: string }>;

declare const ticketBrand: unique symbol;

/** An opaque admission: minted only by the kit registry, never constructible by a caller. */
export type AdmissionTicket = Readonly<{ [ticketBrand]: true }>;

/** The result of one admission. A refusal never says why. */
export type Admission =
	| Readonly<{ status: "no_active_organization" }>
	| Readonly<{ status: "ready"; actor: string; tenant: string; ticket: AdmissionTicket }>;

/** The ORM kinds a bound kit can be built on. */
export type TenancyOrmKind = "drizzle" | "prisma";

/** The proof runner a bound ORM kit carries. A proof result is never cached. */
export type TenancyOrmRunner = Readonly<{
	kind: TenancyOrmKind;
	dialect: "postgres" | "sqlite";
	/** Runs at construction and again before migration DDL. */
	prove(): Promise<void>;
	/** The exact registered adapter, with joins off. */
	assertAuthDatabase(database: unknown): void;
}>;

/** The route a bound kit refuses before any SQL, as `UNSUPPORTED_ROUTE` reasons. */
export const BOUND_REFUSED_ROUTES = Object.freeze([
	"emailInvitation",
	"crossTenantMove",
	"thirdPartyTransfer",
	"mutationHooks",
	"nestedLifecycle",
] as const);

/** The most participants one bound verification carries (the bridge's own limit). */
export const MAX_BOUND_PARTICIPANTS = 64;

/** The two bound modes. Runtime authority stays exclusively in `kitMode`. */
export type BoundMode = "single" | "membership-table";

/**
 * A bound kit: the organization kit's shape plus the public, required, declaration-only marker
 * for its mode (`BoundBetterAuthSharingKit`). The marker exists only in types (no runtime
 * property); it never widens a checked kit to the legacy raw adapter interface.
 */
export type BoundKit<
	R extends BetterAuthSharingResources = BetterAuthSharingResources,
	M extends BoundMode = BoundMode,
> = BoundBetterAuthSharingKit<R, M>;

/** The mode a typed bound kit carries; `never` for anything else. */
export type BoundKitMode<K> = K extends BoundTenancyMarker<infer M extends BoundMode> ? M : never;

/**
 * The mode literal of typed construction options: `tenancy.mode` when it is exactly one bound mode,
 * otherwise (unknown, loose or a union) both.
 */
export type BoundModeOf<O> = O extends { readonly tenancy: { readonly mode: infer M } }
	? [M] extends ["single"]
		? "single"
		: [M] extends ["membership-table"]
			? "membership-table"
			: BoundMode
	: BoundMode;

/** What Better Auth's initialization passes to the bound database check. */
export type BoundAuthDatabase = Readonly<{
	database: unknown;
	adapterId: unknown;
	joins?: unknown;
}>;

/** The offline enrollment's answer (by identity with the internal enroller's result). */
export type BoundEnrollment =
	| Readonly<{ enrolled: true; status: "created" | "already_enrolled" }>
	| Readonly<{
			enrolled: false;
			reason:
				| "boundary_unproven"
				| "anchor_mismatch"
				| "ledger_partial"
				| "ledger_incompatible"
				| "schema_incompatible"
				| "privilege_missing"
				| "catalog_mismatch"
				| "unsupported_state"
				| "state_nonempty"
				| "source_invalid"
				| "batch_limit"
				| "enrollment_mismatch";
	  }>;

/** The operator-pinned reconciliation seal a kit is armed with, once. */
export type ReconciliationSeal = Readonly<{
	epoch: string;
	layout: string;
	count: string;
	witness: string;
}>;

/** One subject without a binding at arming, admitted from live source evidence. */
export type FirstAdmissionRequest = Readonly<{ tenantId: string; subjectId: string }>;

/** The first admission's answer. */
export type FirstAdmission =
	| Readonly<{ status: "admitted" | "already_admitted"; generation: bigint }>
	| Readonly<{
			status: "refused";
			/**
			 * `busy`: the attempts or the time budget ended first, usually because other writers of this
			 * tenant were ahead. Nothing was written. Try again.
			 */
			reason:
				| "not_found"
				| "bound"
				| "conflict"
				| "unproven"
				| "unsupported"
				| "exhausted"
				| "busy";
	  }>;

/** The three phases of one reconciliation. */
export type ReconciliationPhase = "start" | "step" | "finish";

/**
 * One reconciliation's authority facts, supplied by the trusted operator. The kit issues a
 * phase-specific mandate from them and revokes it when the phase settles.
 */
export type ReconciliationMandate = Readonly<{
	tenantId: string;
	subjectId: string;
	operationId: string;
	expectedGeneration: bigint;
	intent: "remove" | "replace" | "rejoin";
	nextM: string | null;
	nextU: string | null;
	actor: string;
	actorGeneration: bigint;
	oldM: string | null;
	oldU: string | null;
	permanent: boolean;
	proof: string;
	sessionsInvalidated: boolean;
}>;

/** One reconciliation phase's answer. */
export type Reconciliation =
	| Readonly<{ status: "blocked" | "progress" | "retired" | "rebound" | "already_applied" }>
	| Readonly<{
			status: "refused";
			reason:
				| "invalid_authority"
				| "unproven"
				| "conflict"
				| "owned"
				| "authorization_required"
				| "unsupported"
				| "exhausted"
				/**
				 * The attempts or the time budget of this phase ended first, usually because other
				 * writers of this tenant were ahead. This phase wrote nothing; earlier ones may have.
				 * Try again.
				 */
				| "busy";
	  }>;

/**
 * The private operator capabilities of one bound kit (Track 2A and Phase 3 wrap them; never an
 * application command parameter). None may run inside admitted work or a Sharing transaction.
 */
export type BoundOperator = Readonly<{
	activate(
		operationId: string,
	): Promise<import("./tenancy-operations.js").RolebookActivationResult>;
	lifecycle(): import("./tenancy-lifecycle-types.js").RolebookMembershipLifecycle;
	/** The offline enrollment, over the kit's captured connection. */
	enroll(): Promise<BoundEnrollment>;
	/** Arm the kit with the seal the offline operator pinned, once. */
	arm(seal: ReconciliationSeal): void;
	/** Admit one subject that had no binding at arming. */
	admitFirst(request: FirstAdmissionRequest): Promise<FirstAdmission>;
	/** Run one reconciliation phase under a phase-specific mandate. */
	reconcile(phase: ReconciliationPhase, mandate: ReconciliationMandate): Promise<Reconciliation>;
}>;
