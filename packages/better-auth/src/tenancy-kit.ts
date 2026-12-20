/**
 * Internal (no package export): the tenancy kit registries and dispatch (Phase 1C, Freeze B).
 *
 * The one place a server, client or ORM track asks "which mode is this kit in", admits an
 * authenticated actor into a tenant, runs work under an admission, reaches the checked tenant
 * facade or derives the scope policy label. Organization kits answer from the existing factory
 * registry (`isKit`) and keep their behavior exactly; bound kits answer through the frozen handle
 * their composition root (`tenancy-runtime.ts`) registered, once.
 *
 * This module holds no SQL, verifier, executor, transaction or membership import: it keeps two
 * `WeakMap`s (kit → handle, ticket → admission) and forwards. Tickets are fresh frozen
 * null-prototype objects, recognized by identity only: a structurally equal copy is foreign.
 *
 * The private operator capabilities (offline enrollment, arming, first admission, reconciliation)
 * and the Better Auth database check are reached only here, for Track 2A and Phase 3; a bound kit
 * is never registered in the organization registry, so every public entry still refuses it.
 */
import { createHash } from "node:crypto";
import type { TenantSharing } from "@rolebook/sharing";
import { kitClosedError, refuse } from "./errors.js";
import {
	type AnyBetterAuthSharingKit,
	classifyRegisteredAuth,
	isKit,
	kitClosed,
} from "./factory.js";
import type { ResolvedBetterAuthTables } from "./tables.js";
import type {
	Admission,
	AdmissionTicket,
	BoundAuthDatabase,
	BoundOperator,
	SessionFacts,
	Selection,
	TenancyMode,
	TenancyOrmRunner,
} from "./tenancy-contract.js";
import {
	boundPolicyLabelInput,
	formatBoundPolicyLabel,
	isScopeActor,
	isScopeTenant,
} from "./tenancy-wire.js";

/** What a bound handle answers for one admission: the private grant, or a refusal. */
export type BoundAdmission =
	| Readonly<{ status: "no_active_organization" }>
	| Readonly<{ status: "ready"; grant: AdmittedGrant }>;

/**
 * One admitted actor in one tenant at one generation. Created by the bound handle, held privately
 * by this registry behind the ticket and handed back to the same handle only.
 */
export type AdmittedGrant = Readonly<{
	actor: string;
	tenant: string;
	deploymentId: string;
	/** Canonical decimal text of the actor's binding generation. */
	generation: string;
	restoreEpoch?: string;
	lifecycleEpoch?: string;
	sessionCurrent?: () => Promise<boolean>;
}>;

/**
 * The closures a bound kit's composition root registers. Frozen, null-prototype, exactly these
 * keys. `tenancy-kit.ts` never calls anything else on a bound kit.
 */
export type BoundKitHandle = Readonly<{
	mode: "single" | "membership-table";
	/** The static policy identity the scope label is derived from. */
	policy: string;
	closed(): boolean;
	admit(session: SessionFacts, selection: Selection): Promise<BoundAdmission>;
	run<T>(grant: AdmittedGrant, work: () => Promise<T>): Promise<T>;
	tenant(grant: AdmittedGrant): unknown;
	/** Better Auth's resolved user model against the captured one: tables only, I/O-free. */
	assertAuthModels(resolved: ResolvedBetterAuthTables): void;
	/** Whether `database` is the exact database the built-in arm captured. */
	sameDatabase(database: unknown): boolean;
	ormRunner: TenancyOrmRunner | undefined;
	operator: BoundOperator;
}>;

const HANDLE_KEYS = [
	"mode",
	"policy",
	"closed",
	"admit",
	"run",
	"tenant",
	"assertAuthModels",
	"sameDatabase",
	"ormRunner",
	"operator",
] as const;

interface TicketState {
	readonly kit: object;
	readonly grant: AdmittedGrant | undefined;
	readonly organization: Readonly<{ actor: string; tenant: string }> | undefined;
}

const handles = new WeakMap<object, BoundKitHandle>();
const tickets = new WeakMap<object, TicketState>();

function foreign(message = "the kit was not built by this package"): never {
	refuse("FOREIGN_KIT", message);
}

function closedKit(): never {
	throw kitClosedError();
}

/** An exact frozen null-prototype record of the handle keys, functions where expected. */
function checkedHandle(value: unknown): BoundKitHandle {
	if (
		typeof value !== "object" ||
		value === null ||
		Object.getPrototypeOf(value) !== null ||
		!Object.isFrozen(value)
	)
		refuse("INVALID_OPTIONS", "a bound kit handle must be a frozen record");
	const keys = Reflect.ownKeys(value);
	const record = value as Record<string, unknown>;
	if (
		keys.length !== HANDLE_KEYS.length ||
		HANDLE_KEYS.some((key) => {
			const descriptor = Object.getOwnPropertyDescriptor(value, key);
			return descriptor === undefined || !("value" in descriptor);
		}) ||
		(record.mode !== "single" && record.mode !== "membership-table") ||
		typeof record.policy !== "string" ||
		["closed", "admit", "run", "tenant", "assertAuthModels", "sameDatabase"].some(
			(key) => typeof record[key] !== "function",
		) ||
		(record.ormRunner !== undefined &&
			(typeof record.ormRunner !== "object" || record.ormRunner === null)) ||
		typeof record.operator !== "object" ||
		record.operator === null ||
		!Object.isFrozen(record.operator)
	)
		refuse("INVALID_OPTIONS", "a bound kit handle must carry exactly the bound closures");
	return value as BoundKitHandle;
}

/**
 * Register a bound kit, once, with the handle its composition root built. An organization kit, an
 * already registered kit or a malformed handle is refused.
 */
export function registerBoundKit(kit: object, handle: BoundKitHandle): void {
	if (typeof kit !== "object" || kit === null || isKit(kit) || handles.has(kit))
		refuse("INVALID_OPTIONS", "a bound kit registers once, and never as an organization kit");
	handles.set(kit, checkedHandle(handle));
}

function handleOf(kit: unknown): BoundKitHandle | undefined {
	return typeof kit === "object" && kit !== null ? handles.get(kit) : undefined;
}

/** The kit's tenancy mode: `isKit` → organization, a registered bound kit → its mode. */
export function kitMode(kit: unknown): TenancyMode {
	if (isKit(kit)) return "organization";
	const handle = handleOf(kit);
	if (handle === undefined) foreign();
	return handle.mode;
}

/** A fresh opaque ticket bound to `state`. */
function mint(state: TicketState): AdmissionTicket {
	const ticket = Object.freeze(Object.create(null)) as AdmissionTicket;
	tickets.set(ticket, state);
	return ticket;
}

/**
 * Admit the session's actor into one tenant. Organization kits answer from the session (no ledger
 * read); bound kits through their handle, which preflights the binding in one statement. A thrown
 * driver error propagates and is never a refusal.
 */
export async function admit(
	kit: unknown,
	session: SessionFacts,
	selection: Selection,
): Promise<Admission> {
	const none = Object.freeze({ status: "no_active_organization" as const });
	if (isKit(kit)) {
		if (kitClosed(kit)) closedKit();
		const actor = session?.actor;
		const tenant = session?.activeOrganizationId;
		if (!isScopeActor(actor) || !isScopeTenant(tenant)) return none;
		const organization = Object.freeze({ actor, tenant });
		return Object.freeze({
			status: "ready" as const,
			actor,
			tenant,
			ticket: mint({ kit, grant: undefined, organization }),
		});
	}
	const handle = handleOf(kit);
	if (handle === undefined) foreign();
	if (handle.closed()) closedKit();
	const answer = await handle.admit(session, selection);
	// A close that landed during the admission's awaits wins: no ticket is minted after it.
	if (handle.closed()) closedKit();
	if (answer.status !== "ready") return none;
	const { grant } = answer;
	return Object.freeze({
		status: "ready" as const,
		actor: grant.actor,
		tenant: grant.tenant,
		ticket: mint({ kit: kit as object, grant, organization: undefined }),
	});
}

/** The ticket's private state, refused unless it was minted for `kit` and the kit is open. */
function stateOf(kit: unknown, ticket: unknown): TicketState {
	const state = typeof ticket === "object" && ticket !== null ? tickets.get(ticket) : undefined;
	if (state === undefined || state.kit !== kit) foreign("the admission ticket is not this kit's");
	if (isKit(kit)) {
		if (kitClosed(kit)) closedKit();
	} else if ((handleOf(kit) as BoundKitHandle).closed()) closedKit();
	return state;
}

/** Copy only the authenticated peer evidence from an activated admission. */
export function peerForAdmission(kit: unknown, ticket: AdmissionTicket) {
	const { grant } = stateOf(kit, ticket);
	if (!grant?.restoreEpoch || !grant.sessionCurrent)
		refuse("INVALID_OPTIONS", "pinPeer requires an activated session admission");
	return Object.freeze({
		actor: grant.actor,
		tenantId: grant.tenant,
		actorGeneration: BigInt(grant.generation),
		deploymentId: grant.deploymentId,
		restoreEpoch: grant.restoreEpoch,
	});
}

/** Run `work` once under the admission. Organization kits run it unchanged. */
export async function runAdmitted<T>(
	kit: unknown,
	ticket: AdmissionTicket,
	work: () => Promise<T>,
): Promise<T> {
	const state = stateOf(kit, ticket);
	if (typeof work !== "function") refuse("INVALID_OPTIONS", "runAdmitted requires work");
	if (state.grant === undefined) return work();
	return (handleOf(kit) as BoundKitHandle).run(state.grant, work);
}

/** The checked tenant facade of the admission. */
export function tenantForAdmission<R = unknown>(
	kit: unknown,
	ticket: AdmissionTicket,
): TenantSharing<R & never> {
	const state = stateOf(kit, ticket);
	if (state.grant === undefined) {
		const { actor, tenant } = state.organization as NonNullable<TicketState["organization"]>;
		return (kit as AnyBetterAuthSharingKit).sharing.forTenant({
			tenantId: tenant,
			actor: { type: "user", id: actor },
		}) as never;
	}
	return (handleOf(kit) as BoundKitHandle).tenant(state.grant) as never;
}

/** The scope policy label: derived from the ticket only, never an incarnation. */
export function scopePolicy(kit: unknown, ticket: AdmissionTicket): string {
	const state = stateOf(kit, ticket);
	if (state.grant === undefined) return (kit as AnyBetterAuthSharingKit).policyLabel();
	const handle = handleOf(kit) as BoundKitHandle;
	const digest = createHash("sha256")
		.update(
			boundPolicyLabelInput({
				policy: handle.policy,
				deploymentId: state.grant.deploymentId,
				generation: state.grant.generation,
			}),
		)
		.digest();
	return formatBoundPolicyLabel(new Uint8Array(digest));
}

/**
 * Check Better Auth's resolved physical models against the kit. Organization kits keep the
 * plugin's existing checks (nothing here); bound kits check their own captured user table and
 * reserved relation names, I/O-free. Sessions and plugin composition are the server track's.
 */
export function assertAuthModels(kit: unknown, resolved: ResolvedBetterAuthTables): void {
	if (isKit(kit)) return;
	const handle = handleOf(kit);
	if (handle === undefined) foreign();
	handle.assertAuthModels(resolved);
}

/**
 * Check the database Better Auth initializes with against a bound kit, I/O-free: the options'
 * database, Better Auth's adapter ID and its `advanced.database.joins` value. Truthy joins are
 * refused on both bound arms. The built-in arm requires Better Auth's own Kysely adapter over the
 * exact captured pool or database (`DATABASE_MISMATCH` for another); a bound ORM kit requires its
 * registered tenancy adapter and dispatches to its runner, which requires the exact binding. A
 * registered ORM database never falls through to the built-in arm. Organization kits keep the
 * plugin's existing checks (nothing here).
 */
export function assertAuthDatabase(kit: unknown, input: BoundAuthDatabase): void {
	if (isKit(kit)) return;
	const handle = handleOf(kit);
	if (handle === undefined) foreign();
	if (typeof input !== "object" || input === null)
		refuse("INVALID_OPTIONS", "the Better Auth database check needs its database facts");
	const { database, adapterId, joins } = input;
	if (joins) refuse("ADAPTER_UNSUPPORTED", "a bound kit refuses Better Auth database joins");
	const kind = classifyRegisteredAuth(database);
	const runner = handle.ormRunner;
	if (runner === undefined) {
		if (kind !== "direct" || adapterId !== "kysely")
			refuse(
				"ADAPTER_UNSUPPORTED",
				"a bound kit built on the built-in storage requires Better Auth's built-in Kysely database",
			);
		if (!handle.sameDatabase(database))
			refuse("DATABASE_MISMATCH", "Better Auth's database must be the kit's captured database");
		return;
	}
	if (kind !== "tenancy" || adapterId !== runner.kind)
		refuse(
			"ADAPTER_UNSUPPORTED",
			`a bound ${runner.kind} kit requires its registered tenancy adapter`,
		);
	runner.assertAuthDatabase(database);
}

/**
 * The private operator capabilities of a bound kit. An organization kit or a foreign object is
 * `FOREIGN_KIT`; a closed kit is `KIT_CLOSED`.
 */
export function boundOperator(kit: unknown): BoundOperator {
	if (isKit(kit)) foreign("an organization kit has no bound operator");
	const handle = handleOf(kit);
	if (handle === undefined) foreign();
	if (handle.closed()) closedKit();
	return handle.operator;
}

/** The bound ORM kit's proof runner, when it has one. */
export function tenancyOrmRunnerOf(kit: unknown): TenancyOrmRunner | undefined {
	if (isKit(kit)) return undefined;
	const handle = handleOf(kit);
	if (handle === undefined) foreign();
	return handle.ormRunner;
}
