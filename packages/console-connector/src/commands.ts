import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import {
	type Capability,
	type Change,
	type Command,
	type CommandName,
	type CommandParams,
	type CommandResult,
	canonicalJson,
	commandSchemas,
	type ExecuteOutcome,
	type Explanation,
	MAX_INSTANCE_SKEW_MS,
	MUTATION_TX_DEADLINE_MS,
} from "@rolebook/console-protocol";
import type { RolebookPolicy } from "@rolebook/core";
import {
	type InspectionDecision,
	type SharingCommand,
	type SharingExecutionLookupResult,
	type SharingMutationResult,
	type SharingResourceConfigurations,
} from "@rolebook/sharing";
import {
	accessForPersonCommand,
	delegationGrantsCommand,
	describeAccessCommand,
	governanceListCommand,
	policyPreviewCommand,
	previewChangeCommand,
	ReadRefusal,
	tenantRolesPreviewCommand,
	tenantRolesUsageCommand,
} from "./admin-reads.js";
import { type AuditClose, auditList } from "./audit-read.js";
import { bounded, CallTimedOut, retryableBeforeEffect, serializationFailure } from "./bound.js";
import { type ConsoleConnectorEvent, ignore } from "./events.js";
import {
	type FenceOutcome,
	type FencePlan,
	fenceHooks,
	fenceRejection,
	planFence,
	proveAbsence,
	startCall,
} from "./fence.js";
import {
	GUARDRAILS_KEY,
	type GuardrailsInternals,
	guardrailsHash,
	guardrailsInternals,
	parseStoredGuardrails,
	storedGuardrails,
} from "./guardrails.js";
import type { ResolvedOptions } from "./options.js";
import { completeRoleSet, type ConsoleRole, isLive, roleKey } from "./role-set.js";
import type { ConnectorReceipt } from "./state-store.js";

type MutationFailureCode = Extract<ExecuteOutcome["mutation"], { ok: false }>["code"];

type ErrorCode =
	| "COMMAND_EXPIRED"
	| "CLOCK_SKEW"
	| "INVALID_PARAMS"
	| "DUPLICATE_MISMATCH"
	| "STALE"
	| "UNSUPPORTED_COMMAND"
	| "NOT_FOUND"
	| "TENANT_NOT_ENABLED"
	| "POLICY_INVALID"
	| "POLICY_SOURCE_CODE"
	| "GUARDRAILS_INVALID"
	| "BUSY"
	| "INTERNAL";

/** A refusal with a fixed code. `message` never carries an identifier or library text. */
export class CommandFailure extends Error {
	constructor(
		readonly code: ErrorCode,
		readonly retryable = false,
		readonly details?: unknown,
		message: string = code,
	) {
		super(message);
	}
}

/** Only the result format changes. Use the same capability, authorization and handler for each read. */
function baseCommand(name: CommandName) {
	switch (name) {
		case "access.describe.v2":
			return "access.describe";
		case "access.forPerson.v2":
			return "access.forPerson";
		case "policy.preview.v2":
			return "policy.preview";
		case "tenantRoles.preview.v2":
			return "tenantRoles.preview";
		default:
			return name;
	}
}

/** The command each capability covers. A command outside an advertised capability is refused. */
const CAPABILITY_OF: Readonly<Record<ReturnType<typeof baseCommand>, Capability>> = {
	"directory.listCustomers": "directory",
	"directory.getCustomer": "directory",
	"directory.searchPeople": "directory",
	"directory.getPeople": "directory",
	"directory.listResources": "directory",
	"access.describe": "access.read",
	"access.forPerson": "access.read",
	"access.previewChange": "access.read",
	"access.explain": "access.explain",
	"policy.preview": "policy.preview",
	"tenantRoles.preview": "tenantRoles",
	"tenantRoles.usage": "tenantRoles",
	// Appended under the existing capability, so `hello` stays readable by older consoles.
	"governance.listRequests": "access.read",
	"delegation.listGrants": "access.read",
	// Advertised only with the `auditRead` option; without it the command is refused.
	"audit.list": "audit.read",
	"command.lookup": "command.lookup",
	"sharing.execute": "sharing.execute",
	"policy.activate": "policy.console",
	"guardrails.activate": "guardrails",
	"tenantRoles.set": "tenantRoles",
};

/** Commands this connector answers. Every other command is `UNSUPPORTED_COMMAND`. */
const IMPLEMENTED: ReadonlySet<CommandName> = new Set<CommandName>([
	"directory.listCustomers",
	"directory.getCustomer",
	"directory.searchPeople",
	"directory.getPeople",
	"directory.listResources",
	"access.explain",
	"access.describe",
	"access.forPerson",
	"access.previewChange",
	"policy.preview",
	"tenantRoles.preview",
	"tenantRoles.usage",
	"governance.listRequests",
	"delegation.listGrants",
	"audit.list",
	"command.lookup",
	"sharing.execute",
	"policy.activate",
	"guardrails.activate",
	"tenantRoles.set",
]);

/** Commands that change local state; they run one at a time, in arrival order. */
export const ORDERED: ReadonlySet<CommandName> = new Set<CommandName>([
	"sharing.execute",
	"policy.activate",
	"guardrails.activate",
	"tenantRoles.set",
]);

export function capabilities(options: ResolvedOptions): Capability[] {
	const result: Capability[] = ["sharing.execute", "command.lookup"];
	if (options.directory) result.push("directory");
	if (options.inspection === true && options.sharing.inspectionEnabled === true)
		result.push("access.explain");
	// Sharing does not authorize policy or custom-role administration, so these need the host's check.
	const administered = typeof options.authorizeAdministration === "function";
	if (administered && policyConsole(options)) result.push("policy.console");
	// Reads and previews are opt-in (default off), so an existing deployment never widens what the
	// console may read; each command is still put to the host's check.
	if (administered && options.accessRead === true) result.push("access.read");
	if (
		administered &&
		options.policyPreview === true &&
		typeof options.previewSample === "function" &&
		typeof options.sharing.policies?.previewImpact === "function" &&
		typeof options.sharing.current === "function"
	)
		result.push("policy.preview");
	// A set is recorded only where something runs it: the application's guardrails instance.
	if (administered && options.guardrails) result.push("guardrails");
	// A role set is applied in one `customRoles.set` call, so a Sharing instance without it (a
	// policy store that does not implement `writeTenantRoleSet`) does not offer role sets.
	if (administered && typeof options.sharing.customRoles?.set === "function")
		result.push("tenantRoles");
	if (
		options.readDetails === true &&
		(result.includes("access.read") ||
			result.includes("policy.preview") ||
			result.includes("tenantRoles"))
	)
		result.push("read.v2");
	if (options.enableDecisionEvents === true) result.push("decision.events");
	if (options.audit) result.push("audit.outbox");
	if (options.auditReadSettings) result.push("audit.read");
	return result;
}

function policyConsole(options: ResolvedOptions) {
	const sharing = options.sharing;
	return (
		options.schema.policySource === "console" &&
		!!sharing.policies &&
		typeof sharing.current === "function"
	);
}

export const sha256 = (value: unknown) =>
	createHash("sha256").update(canonicalJson(value)).digest("hex");

const enc = encodeURIComponent;
export const POLICY_KEY = "policy";
const POLICY_INTENT_PREFIX = "policy/intent/";
const policyIntentKey = (number: number) => `${POLICY_INTENT_PREFIX}${number}`;
export const TENANT_ROLES_PREFIX = "tenantRoles/";
/** The state store's key bound (`MAX_KEY_LENGTH` in `state-store.ts`). */
const MAX_STATE_KEY_LENGTH = 512;
/** Marks a hashed tenant key. `encodeURIComponent` always escapes `#`, so no encoded key has one. */
const HASHED = "#";

/**
 * The state key of one tenant's record under `prefix`: the URI-encoded tenant ID while that fits
 * the store's key bound, which every key written before hashed keys existed did, and otherwise
 * `#` and the SHA-256 of the tenant ID's JSON string, a fixed 65 characters. A 128-character
 * tenant ID can encode to 1,152 characters (nine per CJK character), past the bound, so it is
 * hashed, as is an ID with a lone surrogate, which has no URI encoding; the record then carries
 * `tenantId` itself.
 */
export function tenantStateKey(prefix: string, tenantId: string): string {
	// An ID with a lone surrogate cannot be URI-encoded at all, so it is hashed too.
	const encoded = tenantId.isWellFormed() ? `${prefix}${enc(tenantId)}` : undefined;
	if (encoded !== undefined && encoded.length <= MAX_STATE_KEY_LENGTH) return encoded;
	const digest = createHash("sha256").update(JSON.stringify(tenantId)).digest("hex");
	return `${prefix}${HASHED}${digest}`;
}

/**
 * The tenant a `tenantRoles/` key names: decoded from an encoded key, or, for a hashed key, the
 * record's own `tenantId`, accepted only when it hashes to that key. Anything else names none.
 */
function tenantIdOfRolesKey(
	key: string,
	stored: { readonly tenantId?: unknown } | undefined,
): string | undefined {
	const rest = key.slice(TENANT_ROLES_PREFIX.length);
	if (rest.startsWith(HASHED)) {
		const tenantId = stored?.tenantId;
		return typeof tenantId === "string" && tenantStateKey(TENANT_ROLES_PREFIX, tenantId) === key
			? tenantId
			: undefined;
	}
	try {
		return decodeURIComponent(rest);
	} catch {
		return undefined;
	}
}

/**
 * The previous connector version's claim key. It only ever wrote keys within the bound, so a tenant
 * whose key would exceed it has no claim, and none is read.
 */
const legacyClaimKey = (tenantId: string) => {
	if (!tenantId.isWellFormed()) return undefined;
	const key = `roles/${enc(tenantId)}`;
	return key.length <= MAX_STATE_KEY_LENGTH ? key : undefined;
};

interface StoredPolicy {
	readonly number: number;
	readonly hash: string;
	/** The Sharing policy digest this number was published as. */
	readonly digest?: string;
}
/** The reservation of one policy number and hash. Written once, never replaced. */
interface PolicyIntent {
	readonly number: number;
	readonly hash: string;
	/** The generation the draft is published against. */
	readonly generation: string;
	/** The policy digest the draft is built on. */
	readonly base: string;
}
/** The console's revision of one role, and the set revision that recorded it. */
interface RoleRecord {
	readonly revision: number;
	readonly setRevision: number;
}
/**
 * One tenant's role-set record. `revision` and `hash` are the last completed set revision, absent
 * until one completes; `intent` is the set revision whose Sharing call is reserved or being made.
 */
interface StoredTenantRoles {
	/** The tenant, so a hashed key (`tenantStateKey`) can be read back. */
	readonly tenantId?: string;
	readonly revision?: number;
	readonly hash?: string;
	/**
	 * Sharing's tenant-role revision the completed set left. A live revision other than this one
	 * is a local change since then, so `hello` stops reporting the set as the console's.
	 */
	readonly sharingRevision?: string;
	readonly roles?: Readonly<Record<string, RoleRecord>>;
	readonly intent?: RoleSetIntent;
}
/**
 * A reserved set revision. `at` is the earliest Sharing revision a call of this set revision was
 * made against: while it is present, some call of this set revision may have committed. A later
 * attempt keeps it. Only the attempt that set it, when it knows its own call was not made or was
 * refused, clears it, and only while the record is still its own reservation (`attempt`).
 */
interface RoleSetIntent {
	readonly revision: number;
	readonly hash: string;
	readonly at?: string;
	/** Changes on every reservation, so one attempt never releases another's. */
	readonly attempt?: string;
}
/**
 * The claim the previous connector version wrote under `roles/<tenant>` while it applied a set one
 * role at a time. This version never writes it; see `setTenantRoles`.
 */
interface LegacyRoleClaim {
	readonly setRevision: number;
	readonly hash: string;
	/** The Sharing revision its last recorded write left. */
	readonly at?: string;
	readonly roles?: Readonly<Record<string, RoleRecord>>;
	readonly done?: boolean;
	/** Set when its attempt ended before any write. */
	readonly released?: boolean;
}

function parseStored<T>(value: string | undefined): T | undefined {
	if (value === undefined) return undefined;
	return JSON.parse(value) as T;
}

export async function readActivePolicy(options: ResolvedOptions) {
	return parseStored<StoredPolicy>(await options.state.read(POLICY_KEY)) ?? null;
}

/**
 * The `hello` form: the console's number and hash only, and only while Sharing still runs the
 * policy they were published as. A local publish since then supersedes it: the console must not be
 * told its policy is active, so the answer is null. When a stored record carries a digest and live
 * state cannot be read (reader missing or throws), the claim is suppressed rather than failing
 * open. A legacy record from before digests were kept cannot be compared and is reported as it
 * stands.
 *
 * The `hello` readers take `current`, whether the connection the frame is for can still carry it.
 * They ask it before each further host call and stop there once it cannot; the caller then discards
 * what they return.
 */
export async function advertisedPolicy(options: ResolvedOptions, current: () => boolean) {
	const stored = await readActivePolicy(options);
	if (!stored || !current()) return null;
	if (typeof stored.digest === "string") {
		const sharing = options.sharing;
		if (typeof sharing.refresh !== "function" && typeof sharing.current !== "function") return null;
		try {
			const active = await bounded(
				() =>
					typeof sharing.refresh === "function"
						? sharing.refresh()
						: (sharing.current as NonNullable<typeof sharing.current>).call(sharing),
				options.commandTimeoutMs,
			);
			if (active.digest !== stored.digest) return null;
		} catch {
			return null;
		}
	}
	return { number: stored.number, hash: stored.hash };
}

export async function readTenantRoles(options: ResolvedOptions, current: () => boolean) {
	const entries = await options.state.list(TENANT_ROLES_PREFIX);
	// Opaque tenant IDs are keys, so a Map: no ID can find an inherited property.
	const found = new Map<string, { readonly revision: number; readonly hash: string }>();
	for (const [key, value] of entries) {
		if (!current()) break;
		const stored = parseStored<StoredTenantRoles>(value);
		const tenantId = tenantIdOfRolesKey(key, stored);
		// Only a completed set is reported, and only for a tenant the console may act in; a gate that
		// throws hides the tenant. A record holding only a reservation has no revision yet.
		if (
			tenantId !== undefined &&
			typeof stored?.revision === "number" &&
			typeof stored.hash === "string" &&
			(await tenantEnabled(options, tenantId)) &&
			current() &&
			(await rolesStillInPlace(options, tenantId, stored))
		)
			found.set(tenantId, { revision: stored.revision, hash: stored.hash });
	}
	const allowed = await recheck(options, found.keys(), current);
	const result: Record<string, { readonly revision: number; readonly hash: string }> =
		Object.create(null);
	for (const [tenantId, value] of found) if (allowed.has(tenantId)) result[tenantId] = value;
	return { ...result };
}

/**
 * Whether Sharing still holds the tenant's roles exactly as the completed set left them: its live
 * tenant-role revision is the one recorded. A local change since then (a custom role defined or
 * removed outside the console) means the console's set is no longer what runs. When a stored
 * record carries a `sharingRevision` and live state cannot be read (reader missing or throws),
 * the claim is suppressed rather than failing open. A legacy record from before revisions were
 * kept cannot be compared and is reported as it stands; a tenant Sharing does not know is not
 * reported.
 */
async function rolesStillInPlace(
	options: ResolvedOptions,
	tenantId: string,
	stored: StoredTenantRoles,
): Promise<boolean> {
	if (typeof stored.sharingRevision !== "string") return true;
	const customRoles = options.sharing.customRoles;
	if (typeof customRoles?.list !== "function") return false;
	try {
		const listed = await bounded(() => customRoles.list({ tenantId }), options.commandTimeoutMs);
		return listed.ok && listed.revision === stored.sharingRevision;
	} catch {
		return false;
	}
}

/** The capability check, run after the signature and binding checks. */
export function assertSupported(options: ResolvedOptions, name: CommandName) {
	// Policy written in code is not the console's to change, whatever the Sharing instance offers.
	if (name === "policy.activate" && options.schema.policySource === "code")
		throw new CommandFailure("POLICY_SOURCE_CODE");
	const base = baseCommand(name);
	const offered = capabilities(options);
	if (
		!IMPLEMENTED.has(base) ||
		!offered.includes(CAPABILITY_OF[base]) ||
		(base !== name && !offered.includes("read.v2"))
	)
		throw new CommandFailure("UNSUPPORTED_COMMAND");
}

/**
 * Approval is per tenant, not one snapshot: each tenant of a multi-tenant answer is asked again just
 * before release, so one that was disabled while the others were checked is dropped. No further
 * tenant is asked about once `current` says the answer has nowhere to go.
 */
async function recheck(
	options: ResolvedOptions,
	tenantIds: Iterable<string>,
	current: () => boolean = () => true,
) {
	const kept = new Set<string>();
	for (const tenantId of new Set(tenantIds)) {
		if (!current()) break;
		if (await tenantEnabled(options, tenantId)) kept.add(tenantId);
	}
	return kept;
}

export async function tenantEnabled(options: ResolvedOptions, tenantId: string) {
	try {
		return (await options.isTenantEnabled(tenantId)) === true;
	} catch {
		return false;
	}
}

export async function assertTenant(options: ResolvedOptions, params: unknown) {
	if (!params || typeof params !== "object" || !("tenantId" in params)) return;
	const tenantId = (params as { tenantId: unknown }).tenantId;
	let enabled: unknown;
	try {
		enabled = await options.isTenantEnabled(String(tenantId));
	} catch (error) {
		// Nothing ran yet: a gate that timed out or lost a database race asks for a retry.
		throw retryableBeforeEffect(error)
			? new CommandFailure("BUSY", true)
			: new CommandFailure("INTERNAL", true);
	}
	if (enabled !== true) throw new CommandFailure("TENANT_NOT_ENABLED");
}

async function assertAdministration(
	options: ResolvedOptions,
	request:
		| { readonly operation: "policy.activate" }
		| { readonly operation: "guardrails.activate" }
		| { readonly operation: "tenantRoles.set"; readonly tenantId: string }
		| { readonly operation: "access.read"; readonly tenantId: string }
		| { readonly operation: "policy.preview" }
		| {
				readonly operation: "tenantRoles.preview" | "tenantRoles.usage";
				readonly tenantId: string;
		  },
) {
	let allowed: unknown;
	try {
		allowed = await options.authorizeAdministration?.({
			...request,
			principal: options.consolePrincipal,
		});
	} catch (error) {
		throw retryableBeforeEffect(error)
			? new CommandFailure("BUSY", true)
			: new CommandFailure("INTERNAL", true);
	}
	if (allowed !== true)
		throw new CommandFailure("UNSUPPORTED_COMMAND", false, { reason: "NOT_AUTHORIZED" });
}

/**
 * The current time, checked immediately before an effect: an invalid clock refuses, and so does a
 * command past its signed expiry.
 */
function effectTime(options: ResolvedOptions, deadline: number): number {
	const now = options.clock().getTime();
	if (!Number.isFinite(now)) throw new CommandFailure("CLOCK_SKEW");
	if (!(now <= deadline)) throw new CommandFailure("COMMAND_EXPIRED");
	return now;
}

/** The receipt hash: the canonical command name and parameters, never the envelope. */
const commandHash = (frame: Command, params: unknown) => sha256({ name: frame.name, params });

const WIRE_FAILURES: ReadonlySet<string> = new Set<MutationFailureCode>([
	"NOT_FOUND_OR_DENIED",
	"FORBIDDEN",
	"NOT_TENANT_MEMBER",
	"ROLE_NOT_ALLOWED",
	"SELF_PROMOTION",
	"OWNER_TRANSFER_REQUIRED",
	"GROUP_CANNOT_OWN",
	"MEMBER_ALREADY_EXISTS",
	"INVITATION_EXPIRED",
	"INVITATION_RECIPIENT_INVALID",
	"INVITATION_UNAVAILABLE",
	"INVITATION_RECIPIENT_MISMATCH",
	"MEMBERSHIP_EXPIRY_INVALID",
	"CONFLICT",
]);

function toSharingCommand(
	change: Change,
	idempotencyKey: string,
): SharingCommand<SharingResourceConfigurations> {
	const date = (value: string) => new Date(value);
	switch (change.kind) {
		case "grantRole":
			return {
				kind: "grantRole",
				resource: change.resource,
				subject: change.subject,
				role: change.role,
				...(change.expiresAt ? { expiresAt: date(change.expiresAt) } : {}),
				idempotencyKey,
			};
		case "changeRole":
			return {
				kind: "changeRole",
				resource: change.resource,
				subject: change.subject,
				role: change.role,
				...(change.expiresAt === undefined
					? {}
					: { expiresAt: change.expiresAt === null ? null : date(change.expiresAt) }),
				idempotencyKey,
			};
		case "revokeMember":
			return {
				kind: "revokeMember",
				resource: change.resource,
				subject: change.subject,
				idempotencyKey,
			};
		case "transferOwnership":
			return {
				kind: "transferOwnership",
				resource: change.resource,
				to: change.to,
				// Every supplied value is passed on; Sharing validates it.
				...(change.formerOwnerRole === undefined
					? {}
					: { formerOwnerRole: change.formerOwnerRole }),
				idempotencyKey,
			};
		case "issueInvitation":
			return {
				kind: "issueInvitation",
				resource: change.resource,
				recipient: change.recipient,
				role: change.role,
				expiresAt: date(change.expiresAt),
				...(change.membershipExpiresAt
					? { membershipExpiresAt: date(change.membershipExpiresAt) }
					: {}),
				idempotencyKey,
			};
		case "revokeInvitation":
			return {
				kind: "revokeInvitation",
				resource: change.resource,
				invitationId: change.invitationId,
				idempotencyKey,
			};
	}
}

export const OUTCOME_UNKNOWN = "Outcome unknown";
const outcomeUnknown = () => new CommandFailure("INTERNAL", false, undefined, OUTCOME_UNKNOWN);

/** Sharing's idempotency key: scoped to this environment, so another environment never shares it. */
export function idempotencyKey(environmentId: string, commandId: string) {
	return `rbconsole.${sha256([environmentId, commandId])}`;
}

/** The refusal recorded for a fenced change a higher committed sequence stopped. */
const STALE_OUTCOME = "STALE";

/** The answer for an admission that is not `pending`. */
function answer(receipt: ConnectorReceipt): ExecuteOutcome {
	switch (receipt.state) {
		case "committed":
			return {
				mutation: { ok: true, code: "ALREADY_APPLIED", sharingRevision: receipt.outcome ?? "" },
			};
		case "refused":
			// A fenced change rolled back because a higher sequence committed first.
			if (receipt.outcome === STALE_OUTCOME) throw new CommandFailure("STALE");
			if (receipt.outcome !== undefined && WIRE_FAILURES.has(receipt.outcome))
				return { mutation: { ok: false, code: receipt.outcome as MutationFailureCode } };
			// Refused with a code the wire cannot carry: it did not commit and never runs again.
			throw new CommandFailure("INTERNAL", false, undefined, receipt.outcome ?? "INTERNAL");
		case "expired":
			throw new CommandFailure("COMMAND_EXPIRED");
		case "started":
			// Another executor owns the one call; its result is recorded when it returns.
			throw new CommandFailure("BUSY", true);
		default:
			throw outcomeUnknown();
	}
}

/**
 * Read Sharing's own record of this admission's one call through `lookupExecution`, and record a
 * commit it proves. It never executes anything. Only `committed` proves an outcome: `not_found`
 * (pruned, cleared by a move or delete, or a call still running) and `different_command` (a key
 * reused after its record was pruned answers it too) leave the receipt as it is. A Sharing tenant
 * without the lookup, a lookup that throws or is given up on, and a commit that cannot be recorded
 * leave it as it is too. Returns whether a commit was recorded.
 */
async function recordCommitFromSharing(
	options: ResolvedOptions,
	own: { readonly commandId: string; readonly payloadHash: string },
	tenant: ReturnType<ResolvedOptions["sharing"]["forTenant"]>,
	command: SharingCommand<SharingResourceConfigurations>,
): Promise<boolean> {
	const lookup = tenant.lookupExecution;
	if (typeof lookup !== "function") return false;
	let found: SharingExecutionLookupResult;
	try {
		found = await bounded(() => lookup.call(tenant, command), options.commandTimeoutMs);
	} catch {
		return false;
	}
	if (found?.status !== "committed" || typeof found.result?.sharingRevision !== "string")
		return false;
	try {
		await options.state.completeReceipt({ ...own, sharingRevision: found.result.sharingRevision });
		return true;
	} catch {
		return false;
	}
}

/**
 * Run one change. Sharing is called at most once per admission, by the one executor that moved it
 * from `pending` to `started`, and only before its signed expiry. When the connector cannot prove
 * an outcome it answers "Outcome unknown" and does nothing further.
 *
 * 1. A command ID already admitted with a different command (another tenant included) is
 *    `DUPLICATE_MISMATCH`.
 * 2. A command never admitted is checked for expiry, then admitted in one atomic statement that
 *    refuses it `STALE` when another admission has an equal or higher sequence.
 * 3. An admission that is not `pending` answers from its record. One recorded `unknown` is first
 *    looked up in Sharing's idempotency record, and answers as committed when that proves it.
 * 4. A `pending` admission starts only when every admission with a lower sequence has a result.
 */
async function execute(
	options: ResolvedOptions,
	frame: Command,
	deadline: number,
	context: RunContext,
): Promise<ExecuteOutcome> {
	const q = commandSchemas["sharing.execute"].params.parse(frame.params);
	const commandId = frame.commandId;
	if (commandId === null)
		throw new CommandFailure("INTERNAL", false, undefined, "Missing command ID");
	if (frame.seq < 1) throw new CommandFailure("INVALID_PARAMS", false, { code: "SEQUENCE" });
	const state = options.state;
	const payloadHash = commandHash(frame, q);
	const own = { commandId, payloadHash };
	const invitation = q.change.kind === "issueInvitation";
	const exported = options.exportInvitationTokens === true;
	// Nothing has run yet: a store that cannot answer asks for a retry. A stored value that does not
	// decode (a `TypeError`) is not retried: it surfaces as an internal error.
	const beforeEffect = <T>(work: Promise<T>): Promise<T> =>
		work.catch((error): never => {
			if (error instanceof TypeError) throw error;
			throw new CommandFailure("BUSY", true);
		});
	let receipt = await beforeEffect(state.readReceipt(commandId));
	if (!receipt) {
		// A refusal of a command never admitted is definitive only if it is still not admitted: another
		// instance may have admitted (and finished) it meanwhile.
		const refuse = async (failure: CommandFailure) => {
			const current = await beforeEffect(state.readReceipt(commandId));
			if (!current) throw failure;
			return current;
		};
		const at = options.clock().getTime();
		if (invitation && !exported)
			receipt = await refuse(
				new CommandFailure("UNSUPPORTED_COMMAND", false, {
					reason: "INVITATION_TOKENS_NOT_EXPORTED",
				}),
			);
		else if (!Number.isFinite(at)) throw new CommandFailure("CLOCK_SKEW");
		else if (!(at <= deadline)) receipt = await refuse(new CommandFailure("COMMAND_EXPIRED"));
	}
	if (!receipt) {
		const admitted = await state.admitCommand({
			...own,
			tenantId: q.tenantId,
			seq: frame.seq,
			resourceType: q.change.resource.type,
			resourceId: q.change.resource.id,
			expiresAt: deadline,
		});
		if (admitted === "stale") throw new CommandFailure("STALE");
		if (admitted === "jump")
			throw new CommandFailure("INVALID_PARAMS", false, { code: "SEQUENCE_JUMP" });
		receipt = await beforeEffect(state.readReceipt(commandId));
		if (!receipt) throw new CommandFailure("INTERNAL", true);
	}
	if (receipt.payloadHash !== payloadHash) throw new CommandFailure("DUPLICATE_MISMATCH");
	const clockNow = () => {
		const at = options.clock().getTime();
		if (!Number.isFinite(at)) throw new CommandFailure("CLOCK_SKEW");
		return at;
	};
	const admitted: ConnectorReceipt = receipt;
	const reread = async () => (await beforeEffect(state.readReceipt(commandId))) ?? admitted;
	if (admitted.state === "pending" || admitted.state === "started") {
		// Admissions nobody will finish get their final state first (only once a console accepted
		// this instance's clock); every answer below comes from this fresh read or from a
		// conditional write, never from an earlier read.
		const at = clockNow();
		if (context.sweep) await beforeEffect(state.sweep(at, MAX_INSTANCE_SKEW_MS));
		receipt = await reread();
	}
	if (receipt.state === "unknown") {
		// Its one call was made, or may have been, and its outcome was lost. Sharing's record of
		// that call can still prove a commit; anything less leaves it unknown.
		try {
			const tenant = options.sharing.forTenant({
				tenantId: q.tenantId,
				actor: options.consolePrincipal,
			});
			const command = toSharingCommand(q.change, idempotencyKey(options.environmentId, commandId));
			if (await recordCommitFromSharing(options, own, tenant, command)) receipt = await reread();
		} catch {
			// The lookup could not be prepared: the receipt answers as it is.
		}
	}
	if (receipt.state !== "pending") return answer(receipt);
	// Pending: Sharing was never called. This instance does not start an invitation it may not
	// return; another instance may, and an unstarted one expires on its own.
	if (invitation && !exported)
		throw new CommandFailure("BUSY", true, { reason: "INVITATION_TOKENS_NOT_EXPORTED" });
	if (await beforeEffect(state.hasUnresolvedBefore(receipt.seq)))
		throw new CommandFailure("BUSY", true);
	// Both the admission and this delivery must still be inside their signed windows; a token is
	// released only inside the same window.
	const limit = Math.min(receipt.expiresAt, deadline);
	context.tokenDeadline = limit;
	const checked = clockNow();
	if (!(checked <= limit)) {
		const expired =
			checked > receipt.expiresAt &&
			(await state.transition({ ...own, from: ["pending"], to: "expired" }));
		const current = await reread();
		if (expired || current.state !== "pending") return answer(current);
		// This delivery expired but the admission has not: it is not this delivery's to start.
		throw new CommandFailure("BUSY", true);
	}
	// The fenced path, when the store and Sharing's adapter share one database: the receipt then
	// commits in Sharing's own transaction. Decided before the start, which records whether the call
	// runs bounded and claims its guard.
	let plan: FencePlan | undefined;
	try {
		plan = await planFence(
			options,
			options.sharing.forTenant({ tenantId: q.tenantId, actor: options.consolePrincipal }),
			q.change.resource.type,
		);
	} catch {
		plan = undefined;
	}
	// Exactly one executor moves it to `started`. Its owner never calls Sharing after `limit`, so
	// the sweep leaves it alone until `limit` plus the owner's own wait.
	if (!(await startCall(options, plan, { ...own, waitUntil: limit + options.commandTimeoutMs }))) {
		const current = await reread();
		if (current.state === "pending") throw new CommandFailure("BUSY", true);
		return answer(current);
	}
	// The tenant check is asked again now that this executor owns the call. If it no longer allows
	// the tenant (or cannot answer), Sharing was not called and the admission is handed back.
	try {
		await assertTenant(options, q);
	} catch (error) {
		// Sharing was not called: the admission is handed back, once. The write has no owner fence and
		// a store call that failed may still commit, so it is never repeated: if it cannot be
		// recorded, the admission stays started until the sweep records it unknown.
		await state.transition({ ...own, from: ["started"], to: "pending" }).catch(ignore);
		throw error;
	}
	// Everything the call needs is prepared first, so nothing is awaited between the clock check
	// and the call. A failure here leaves no call made, but the start was recorded: it is unknown.
	let tenant: ReturnType<typeof options.sharing.forTenant>;
	let command: SharingCommand<SharingResourceConfigurations>;
	try {
		tenant = options.sharing.forTenant({ tenantId: q.tenantId, actor: options.consolePrincipal });
		command = toSharingCommand(q.change, idempotencyKey(options.environmentId, commandId));
	} catch {
		await state.transition({ ...own, from: ["started"], to: "unknown" }).catch(ignore);
		throw outcomeUnknown();
	}
	// The start write may have waited: the clock is read again immediately before the call.
	const at = options.clock().getTime();
	if (!(Number.isFinite(at) && at <= limit)) {
		// Sharing was not called. Only the admission's own expiry closes it; a delivery that expired,
		// or an invalid clock, hands it back so a later valid delivery can start it.
		const admissionExpired = Number.isFinite(at) && at > receipt.expiresAt;
		const closed = await state
			.transition({ ...own, from: ["started"], to: admissionExpired ? "expired" : "pending" })
			.catch(() => false);
		if (!closed) throw new CommandFailure("BUSY", true);
		if (admissionExpired) throw new CommandFailure("COMMAND_EXPIRED");
		if (!Number.isFinite(at)) throw new CommandFailure("CLOCK_SKEW");
		throw new CommandFailure("BUSY", true);
	}
	const fenced = plan;
	const seen: FenceOutcome = { revision: undefined, rejected: undefined };
	let call: Promise<SharingMutationResult>;
	try {
		if (fenced) {
			// One monotonic budget for the whole call, independent of how long this executor waits.
			const begun = performance.now();
			const hooks = fenceHooks(
				fenced,
				{
					...own,
					tenantId: q.tenantId,
					resourceType: q.change.resource.type,
					resourceId: q.change.resource.id,
					seq: receipt.seq,
					expiresAt: receipt.expiresAt,
				},
				{ remainingMs: () => begun + MUTATION_TX_DEADLINE_MS - performance.now() },
				seen,
			);
			call = Promise.resolve(fenced.port.execute(command, hooks));
		} else call = Promise.resolve(tenant.execute(command));
	} catch (error) {
		call = Promise.reject(error);
	}
	let result: SharingMutationResult;
	try {
		result = await bounded(() => call, options.commandTimeoutMs);
	} catch (error) {
		if (fenced) return await fencedFailure(options, own, error, seen);
		// The call failed or is still running: it may commit, now or later. A commit that is later
		// reported is still recorded. A call that failed, rather than one given up on while it still
		// runs, is looked up at once: one that threw after its transaction committed is recorded
		// committed. The lookup is a read: Sharing is not called again.
		await state.transition({ ...own, from: ["started"], to: "unknown" }).catch(ignore);
		call.then((late) => {
			if (late.ok)
				void state.completeReceipt({ ...own, sharingRevision: late.sharingRevision }).catch(ignore);
		}, ignore);
		if (
			!(error instanceof CallTimedOut) &&
			(await recordCommitFromSharing(options, own, tenant, command))
		) {
			const current = await state.readReceipt(commandId).catch(() => undefined);
			if (current?.state === "committed") return answer(current);
		}
		throw outcomeUnknown();
	}
	if (!result.ok) {
		// The one call was refused, so nothing committed. The refusal is reported only when it was
		// recorded; otherwise the record answers.
		const recorded = await state
			.transition({ ...own, from: ["started"], to: "refused", outcome: result.code })
			.catch(() => false);
		if (!recorded) {
			const current = await state.readReceipt(commandId);
			if (!current || current.state === "started") throw outcomeUnknown();
			return answer(current);
		}
		if (WIRE_FAILURES.has(result.code))
			return { mutation: { ok: false, code: result.code as MutationFailureCode } };
		throw new CommandFailure("INTERNAL", false, undefined, result.code);
	}
	// A fenced commit already holds its receipt. Anything else (a historical replay that ran no
	// completion hook, or an unfenced call) is recorded from the result, as before.
	if (!fenced || seen.revision !== result.sharingRevision) {
		try {
			await state.completeReceipt({ ...own, sharingRevision: result.sharingRevision });
		} catch {
			throw outcomeUnknown();
		}
	}
	const outcome: ExecuteOutcome = {
		mutation: { ok: true, code: result.code, sharingRevision: result.sharingRevision },
	};
	if (result.code === "APPLIED" && result.invitation && invitation)
		outcome.invitation = {
			id: result.invitation.id,
			replayed: false,
			delivery: "not_configured",
			token: result.invitation.token,
		};
	return outcome;
}

/**
 * A fenced call that failed or was given up on. A rejection its own hook threw rolled the whole
 * transaction back, so nothing committed: a higher committed sequence records it refused `STALE`,
 * a closed guard or a passed deadline records it `expired`. Anything else may have committed; it is
 * recorded `unknown` and answered from the primary receipt, which a commit already holds. Nothing
 * waits for a late result: a later commit carries its own receipt.
 */
async function fencedFailure(
	options: ResolvedOptions,
	own: { readonly commandId: string; readonly payloadHash: string },
	error: unknown,
	outcome: FenceOutcome,
): Promise<ExecuteOutcome> {
	const state = options.state;
	const rejected = error instanceof CallTimedOut ? undefined : fenceRejection(error, outcome);
	const recorded =
		rejected?.reason === "stale"
			? state.transition({ ...own, from: ["started"], to: "refused", outcome: STALE_OUTCOME })
			: rejected?.reason === "closed" || rejected?.reason === "expired"
				? state.transition({ ...own, from: ["started"], to: "expired" })
				: state.transition({ ...own, from: ["started"], to: "unknown" });
	await recorded.catch(ignore);
	let current: ConnectorReceipt | undefined;
	try {
		current = await state.readReceipt(own.commandId);
	} catch {
		throw outcomeUnknown();
	}
	if (current && current.state !== "started" && current.state !== "pending") return answer(current);
	throw outcomeUnknown();
}

async function lookup(
	options: ResolvedOptions,
	params: CommandParams<"command.lookup">,
	context: RunContext,
): Promise<CommandResult<"command.lookup">> {
	const receipt = await options.state.readReceipt(params.commandId);
	if (
		receipt?.state === "committed" &&
		receipt.outcome !== undefined &&
		receipt.tenantId === params.tenantId &&
		receipt.resourceType === params.resource.type &&
		receipt.resourceId === params.resource.id
	)
		return { found: true, sharingRevision: receipt.outcome };
	// Absence is definitive only when it is proved: on a verified PostgreSQL 17/18 primary, long
	// enough after the signed expiry, under the command's closed guard. Everywhere else it is not.
	return proveAbsence(options, params, context.sweep);
}

async function activatePolicy(
	options: ResolvedOptions,
	params: CommandParams<"policy.activate">,
	deadline: number,
): Promise<CommandResult<"policy.activate">> {
	await assertAdministration(options, { operation: "policy.activate" });
	const sharing = options.sharing;
	const policies = sharing.policies as NonNullable<typeof sharing.policies>;
	const call = <T>(work: () => Promise<T> | T) => bounded(work, options.commandTimeoutMs);
	let current: { readonly generation: string; readonly digest: string };
	try {
		current = await call(() =>
			sharing.refresh
				? sharing.refresh()
				: (sharing.current as NonNullable<typeof sharing.current>).call(sharing),
		);
	} catch (error) {
		if (retryableBeforeEffect(error)) throw new CommandFailure("BUSY", true);
		throw new CommandFailure("INTERNAL", true, undefined, "Policy unavailable");
	}
	const activeRaw = await options.state.read(POLICY_KEY);
	const active = parseStored<StoredPolicy>(activeRaw);
	if (
		active &&
		(params.number < active.number ||
			(params.number === active.number && params.hash !== active.hash))
	)
		throw new CommandFailure("STALE");
	// Every success path, the idempotent one included, first proves the document matches its
	// signed hash.
	if (sha256(params.document) !== params.hash) throw new CommandFailure("POLICY_INVALID");
	if (active && active.number === params.number) {
		// Confirm only a policy that is still the active one. A local publish since then is not
		// the console's policy, and the console must not be told it is.
		if (active.digest === current.digest) return { number: active.number, hash: active.hash };
		throw new CommandFailure("STALE", false, { code: "POLICY_CHANGED" });
	}
	const actor = options.consolePrincipal;
	// Each number and hash is reserved once, before anything is prepared: the generation it will be
	// published against and the base it is built on. A retry, however late, publishes against that
	// generation, so it can never publish over a policy published after the reservation. An older
	// number is never published once a newer one was reserved, whether or not that one was recorded.
	const newer = async () =>
		(await options.state.list(POLICY_INTENT_PREFIX)).some(
			([, value]) => (parseStored<PolicyIntent>(value)?.number ?? 0) > params.number,
		);
	// One hash per number: the first reservation of a number binds it.
	const intentKey = policyIntentKey(params.number);
	let intentRaw = await options.state.read(intentKey);
	// A number lower than one already reserved is neither reserved, nor drafted, nor published.
	if (await newer()) throw new CommandFailure("STALE", false, { code: "NEWER_POLICY" });
	if (intentRaw === undefined) {
		intentRaw = await options.state.writeOnce(
			intentKey,
			JSON.stringify({
				number: params.number,
				hash: params.hash,
				generation: current.generation,
				base: current.digest,
			} satisfies PolicyIntent),
		);
	}
	const intent = parseStored<PolicyIntent>(intentRaw) as PolicyIntent;
	if (intent.hash !== params.hash)
		throw new CommandFailure("STALE", false, { code: "NUMBER_RESERVED" });
	// The draft is built from the reserved base, so a retry prepares the same draft.
	const base = await call(() => policies.readVersion({ digest: intent.base }));
	if (!base.ok) throw new CommandFailure("INTERNAL", true, undefined, base.code);
	const policy = {
		version: `console-${params.number}`,
		resources: base.policy.resources,
		roles: Object.fromEntries(
			Object.entries(params.document.roles).map(([name, role]) => [
				name,
				{
					scope: role.scope,
					...(role.inherits ? { inherits: role.inherits } : {}),
					rules: role.rules,
				},
			]),
		),
	} as unknown as RolebookPolicy;
	// The host's check is asked again right before each effect, then the clock, then the call.
	await assertAdministration(options, { operation: "policy.activate" });
	effectTime(options, deadline);
	const saved = await call(() =>
		policies.saveDraft({ policy, label: `console ${params.number}`, actor }),
	);
	if (!saved.ok) throw new CommandFailure("POLICY_INVALID", false, { code: saved.code });
	const target = { digest: saved.digest, generation: intent.generation };
	const record = async () => {
		const next = JSON.stringify({
			number: params.number,
			hash: params.hash,
			digest: target.digest,
		} satisfies StoredPolicy);
		// The recorded active policy only moves forward, from the value read above. If the policy is
		// active but cannot be recorded, a retry of the same reservation finds it active and records
		// it, so the answer is retryable.
		let recorded: boolean;
		try {
			recorded = await options.state.compareAndSet(POLICY_KEY, activeRaw, next);
		} catch {
			throw new CommandFailure("INTERNAL", true, undefined, POLICY_NOT_RECORDED);
		}
		if (recorded) return { number: params.number, hash: params.hash };
		throw new CommandFailure("BUSY", true);
	};
	// The earlier attempt's publish took effect and nothing replaced it.
	if (current.digest === target.digest) return record();
	if (await newer()) throw new CommandFailure("STALE", false, { code: "NEWER_POLICY" });
	await assertAdministration(options, { operation: "policy.activate" });
	effectTime(options, deadline);
	let published: Awaited<ReturnType<typeof policies.publish>>;
	try {
		published = await call(() =>
			policies.publish({ digest: target.digest, expectedGeneration: target.generation, actor }),
		);
	} catch {
		throw outcomeUnknown();
	}
	if (published.ok || published.code === "ALREADY_ACTIVE") return record();
	// Another publish won since the draft was prepared. Publishing over it could restore an older
	// policy, so the command fails and the console decides again from the new state.
	if (published.code === "GENERATION_CONFLICT")
		throw new CommandFailure("STALE", false, { code: published.code });
	if (published.code === "DEFINITION_INCOMPATIBLE")
		throw new CommandFailure("POLICY_INVALID", false, { code: published.code });
	throw new CommandFailure("INTERNAL", false, undefined, published.code);
}

/**
 * The `hello` form of the recorded guardrail set: the console's number and hash, once this
 * process has checked that the record is the document its hash names and that its compiler
 * accepts it. A record it cannot run throws, so the connector reports an error, not a guess.
 */
export async function advertisedGuardrails(options: ResolvedOptions, current: () => boolean) {
	const guardrails = guardrailsInternals(options.guardrails) as GuardrailsInternals;
	const raw = await options.state.read(GUARDRAILS_KEY);
	// Verifying runs the host's compiler.
	if (!current()) return null;
	const active = guardrails.verify(raw);
	return active && { number: active.number, hash: active.hash };
}

const GUARDRAILS_OUTCOME_UNKNOWN = "Guardrails write outcome unknown";

/**
 * Whether a stored record's document is the one its hash names. A document that cannot be hashed
 * at all, such as one holding half a surrogate pair, is not: it is damaged, not an error.
 */
function intactGuardrails(stored: { readonly hash: string; readonly document: unknown }) {
	try {
		return guardrailsHash(stored.document) === stored.hash;
	} catch {
		return false;
	}
}

/**
 * Record one console guardrail set as the active one, for the whole environment. The connector's
 * state store holds the one record; nothing else is changed, and every process that shares the
 * store runs the set from its next successful read of it.
 *
 * 1. The administration check.
 * 2. `STALE` for a number below the recorded one or below the one this process runs, or either
 *    number under another hash. A store that went back does not take this process back with it.
 * 3. `GUARDRAILS_INVALID` unless the document is the one its signed hash names, and unless the
 *    application's compiler accepts it. The record is fixed before the compiler sees a copy of
 *    the document, so nothing is recorded that could not be run or that the compiler changed.
 * 4. A repeat of the recorded set is confirmed without another write, however the record is
 *    written, as long as its document is the one its hash names.
 * 5. The administration check and the clock again, then one compare-and-set from the record read
 *    in step 2. A newer record since then answers `BUSY`, and a retry `STALE`. A write whose
 *    outcome is not known answers `INTERNAL`, retryable: the retry confirms it or writes it.
 * 6. This process runs the set at once, dated from before the read or write that showed the
 *    store holds it. If it has meanwhile loaded a newer set, it keeps that one and the answer is
 *    `STALE` (`RUNNING_NEWER`).
 */
async function activateGuardrails(
	options: ResolvedOptions,
	params: CommandParams<"guardrails.activate">,
	deadline: number,
): Promise<CommandResult<"guardrails.activate">> {
	await assertAdministration(options, { operation: "guardrails.activate" });
	// The capability is advertised only with a guardrails instance.
	const guardrails = guardrailsInternals(options.guardrails) as GuardrailsInternals;
	let observedAt = guardrails.now();
	let activeRaw: string | undefined;
	try {
		activeRaw = await options.state.read(GUARDRAILS_KEY);
	} catch (error) {
		// Nothing ran yet, so a store that could not be read asks for a retry.
		throw retryableBeforeEffect(error)
			? new CommandFailure("BUSY", true)
			: new CommandFailure("INTERNAL", true);
	}
	// Below a set, or another set under its number.
	const behind = (known: { readonly number: number; readonly hash: string } | null | undefined) =>
		known != null &&
		(params.number < known.number ||
			(params.number === known.number && params.hash !== known.hash));
	const stored = parseStoredGuardrails(activeRaw);
	if (behind(stored) || behind(guardrails.active())) throw new CommandFailure("STALE");
	// Every success path, the idempotent one included, first proves the document matches its
	// signed hash and can be run.
	if (guardrailsHash(params.document) !== params.hash)
		throw new CommandFailure("GUARDRAILS_INVALID", false, { code: "HASH_MISMATCH" });
	const answer = { number: params.number, hash: params.hash };
	const next = storedGuardrails({ ...answer, document: params.document });
	let compiled: unknown;
	try {
		compiled = guardrails.compile(params.document);
	} catch {
		// The compiler's message may quote the document, so it is not passed on.
		throw new CommandFailure("GUARDRAILS_INVALID", false, { code: "NOT_RUNNABLE" });
	}
	// A repeat: the record is this set already, as the string the connector writes or as the same
	// number and hash over a document that hash names, written another way. Anything else under
	// this number and hash is a damaged record, and is written again.
	const repeat =
		activeRaw === next ||
		(stored !== null &&
			stored.number === params.number &&
			stored.hash === params.hash &&
			intactGuardrails(stored));
	if (!repeat) {
		// The host's check is asked again right before the effect, then the clock, then the write.
		await assertAdministration(options, { operation: "guardrails.activate" });
		effectTime(options, deadline);
		// This process may have loaded a newer set while the check was asked. Asked again here,
		// with nothing awaited before the write.
		if (behind(guardrails.active())) throw new CommandFailure("STALE");
		observedAt = guardrails.now();
		let recorded: boolean;
		try {
			recorded = await options.state.compareAndSet(GUARDRAILS_KEY, activeRaw, next);
		} catch {
			throw new CommandFailure("INTERNAL", true, undefined, GUARDRAILS_OUTCOME_UNKNOWN);
		}
		if (!recorded) throw new CommandFailure("BUSY", true);
	}
	// A success means this process runs the set. One that moved on to a newer set meanwhile does
	// not, whatever the store now holds, and the console is told so.
	if (!guardrails.adopt(answer, compiled, repeat ? (activeRaw as string) : next, observedAt))
		throw new CommandFailure("STALE", false, { code: "RUNNING_NEWER" });
	return answer;
}

type RoleSet = NonNullable<NonNullable<ResolvedOptions["sharing"]["customRoles"]>["set"]>;

/**
 * Apply one console role set as one atomic `customRoles.set` call. Sharing's live roles decide what
 * is in place; the connector's record keeps the set revision, its hash, the console's per-role
 * revisions, and the set revision whose call is being made, so an older set revision is never
 * applied after a newer one was reserved.
 *
 * 1. The administration check, the signed hash and duplicate roles.
 * 2. `STALE` for a set revision below the recorded, reserved or (from the previous connector
 *    version) claimed one, or the same revision under another hash.
 * 3. A repeat of the recorded revision is confirmed only while every role is still in place.
 * 4. The console's per-role revisions are compared.
 * 5. A retry of a reserved set revision whose call may have committed (an unrecorded commit, or a
 *    call given up on) continues only from the Sharing revision that call was made against, or
 *    records the set when it is in place; anything else is a local change it must not overwrite:
 *    `STALE` with `ROLES_CHANGED`.
 * 6. The set revision is reserved by a compare-and-set from the record read in step 2, after the
 *    roles are listed: a newer reservation since then answers `BUSY`, and a retry `STALE`.
 * 7. The tenant check, the administration check, the clock, then one `customRoles.set` of the
 *    complete result: every live role the console does not list, unchanged, and every role it
 *    lists as available; one it lists as unavailable is left out, so Sharing removes it.
 * 8. A commit is recorded by a compare-and-set from the reservation; a refusal clears `at`.
 */
async function setTenantRoles(
	options: ResolvedOptions,
	params: CommandParams<"tenantRoles.set">,
	deadline: number,
): Promise<CommandResult<"tenantRoles.set">> {
	const customRoles = options.sharing.customRoles as NonNullable<
		typeof options.sharing.customRoles
	>;
	// The capability is advertised only when Sharing offers the atomic set.
	const setRoles = customRoles.set as RoleSet;
	const call = <T>(work: () => Promise<T> | T) => bounded(work, options.commandTimeoutMs);
	await assertAdministration(options, { operation: "tenantRoles.set", tenantId: params.tenantId });
	// The console signs the hash of the array it sends; a set that does not match it is refused.
	const received = sha256(params.roles);
	if (received !== params.hash)
		throw new CommandFailure("POLICY_INVALID", false, { code: "HASH_MISMATCH" });
	if (new Set(params.roles.map(roleKey)).size !== params.roles.length)
		throw new CommandFailure("POLICY_INVALID", false, { code: "DUPLICATE_ROLE" });
	const tenantId = params.tenantId;
	const key = tenantStateKey(TENANT_ROLES_PREFIX, tenantId);
	const storedRaw = await options.state.read(key);
	const stored = parseStored<StoredTenantRoles>(storedRaw);
	const completed =
		typeof stored?.revision === "number" && typeof stored.hash === "string"
			? { revision: stored.revision, hash: stored.hash }
			: undefined;
	const below = (other: { readonly revision: number; readonly hash: string } | undefined) =>
		!!other &&
		(params.revision < other.revision ||
			(params.revision === other.revision && received !== other.hash));
	if (below(completed) || below(stored?.intent)) throw new CommandFailure("STALE");
	// A claim the previous connector version left. It is read, never written: its set revision
	// still orders sets, and the per-role revisions it recorded are still the console's.
	const legacyKey = legacyClaimKey(tenantId);
	const legacy =
		legacyKey === undefined
			? undefined
			: parseStored<LegacyRoleClaim>(await options.state.read(legacyKey));
	if (legacy && below({ revision: legacy.setRevision, hash: legacy.hash }))
		throw new CommandFailure("STALE");
	const listed = await call(() => customRoles.list({ tenantId }));
	if (!listed.ok) throw new CommandFailure("NOT_FOUND");
	const find = (role: { resourceType: string; label: string }) =>
		listed.roles.find(
			(view) => view.resourceType === role.resourceType && view.name === role.label,
		);
	// A role is in place when it is live, usable (status `available`) and has these exact contents,
	// or absent when the set removes it.
	const inPlace = (role: ConsoleRole) => {
		const view = find(role);
		if (!role.available) return !isLive(view);
		return (
			isLive(view) &&
			view.status === "available" &&
			view.template === role.template &&
			sha256(view.rules) === sha256(role.rules)
		);
	};
	const result = {
		tenantId,
		revision: params.revision,
		hash: received,
		roles: params.roles.map((role) => ({
			resourceType: role.resourceType,
			label: role.label,
			revision: role.revision,
		})),
	};
	if (completed && params.revision === completed.revision) {
		// A repeat of a completed set is confirmed only while Sharing still holds it. When the
		// managed roles are still in place under a newer Sharing revision (for example after an
		// unrelated local custom role changed), refresh the recorded revision via CAS so the next
		// hello reports this tenant again.
		if (!params.roles.every(inPlace))
			throw new CommandFailure("STALE", false, { code: "ROLES_CHANGED" });
		if (stored && stored.sharingRevision !== listed.revision) {
			let repaired: boolean;
			try {
				repaired = await options.state.compareAndSet(
					key,
					storedRaw,
					JSON.stringify({ ...stored, sharingRevision: listed.revision }),
				);
			} catch {
				repaired = false;
			}
			if (!repaired) {
				let latest: StoredTenantRoles | undefined;
				try {
					latest = parseStored<StoredTenantRoles>(await options.state.read(key));
				} catch {
					latest = undefined;
				}
				const superseded =
					latest !== undefined &&
					((typeof latest.revision === "number" && latest.revision > params.revision) ||
						(latest.revision === params.revision && latest.sharingRevision === listed.revision));
				if (!superseded) {
					throw new CommandFailure("INTERNAL", true, undefined, ROLE_SET_NOT_RECORDED);
				}
			}
		}
		return result;
	}
	// The console's per-role revisions are compared for every role this set revision has not
	// recorded yet, in place or not.
	const records = roleRecords(legacy?.roles, stored?.roles);
	const conflicts = params.roles.flatMap((role) => {
		const record = records[roleKey(role)];
		if (record?.setRevision === params.revision) return [];
		const revision = record?.revision ?? 0;
		return revision === role.expectedRevision
			? []
			: [{ resourceType: role.resourceType, label: role.label, storedRevision: revision }];
	});
	if (conflicts.length) throw new CommandFailure("STALE", false, { conflicts });
	// A previous-version claim of this set revision may have written, up to the Sharing revision it
	// recorded, whether or not it was marked done: its completion record may never have been
	// written. Only a claim released before any write is not outstanding.
	// A claim that recorded no Sharing revision has no revision a write of it could be attributed
	// to: it is outstanding against a baseline no listing can equal, so only an exactly-in-place set
	// is recorded, and that strictness is kept in the reservation written below.
	const unfinished =
		legacy?.setRevision === params.revision && legacy.released !== true
			? typeof legacy.at === "string"
				? legacy.at
				: UNATTRIBUTED
			: undefined;
	const outstanding =
		(stored?.intent?.revision === params.revision ? stored.intent.at : undefined) ?? unfinished;
	if (outstanding !== undefined && outstanding !== listed.revision) {
		// This set revision's earlier call may have committed, and Sharing has moved since it was
		// made. Only a set still exactly in place is attributable; it is recorded below without a
		// write. Anything else may be a local change made after that commit.
		if (!params.roles.every(inPlace))
			throw new CommandFailure("STALE", false, { code: "ROLES_CHANGED" });
	}
	// The complete result: roles the console does not list stay exactly as they are.
	const desired = completeRoleSet(listed.roles, params.roles);
	// Reserve this set revision. The compare-and-set is from the record read before the roles were
	// listed, so a set revision reserved, or recorded, by another executor since then fails it: an
	// executor whose commit this listing saw reserved before that commit.
	// An earlier call of this set revision may have committed: its baseline is kept, never replaced
	// by this attempt's listing, and never cleared by this attempt.
	const reserved: StoredTenantRoles = {
		tenantId,
		...(completed ? { revision: completed.revision, hash: completed.hash } : {}),
		...(typeof stored?.sharingRevision === "string"
			? { sharingRevision: stored.sharingRevision }
			: {}),
		...(stored?.roles ? { roles: stored.roles } : {}),
		intent: {
			revision: params.revision,
			hash: received,
			at: outstanding ?? listed.revision,
			attempt: randomUUID(),
		},
	};
	const reservedRaw = JSON.stringify(reserved);
	if (!(await options.state.compareAndSet(key, storedRaw, reservedRaw)))
		throw new CommandFailure("BUSY", true);
	// Only this attempt's own baseline, with nothing earlier outstanding, is cleared once its call is
	// known not to have been made or to have been refused, and only while the record is still this
	// reservation: another executor's reservation since then is left alone. Best effort: a
	// reservation that keeps `at` only makes a retry stricter.
	const release = async () => {
		if (outstanding !== undefined) return;
		await options.state
			.compareAndSet(
				key,
				reservedRaw,
				JSON.stringify({ ...reserved, intent: { revision: params.revision, hash: received } }),
			)
			.catch(ignore);
	};
	try {
		// The tenant check first and the administration check last, right before the clock and
		// the call: the last answer asked is the freshest.
		await assertTenant(options, params);
		await assertAdministration(options, { operation: "tenantRoles.set", tenantId });
		effectTime(options, deadline);
	} catch (error) {
		await release();
		throw error;
	}
	let set: Awaited<ReturnType<RoleSet>>;
	try {
		set = await call(() =>
			setRoles({
				tenantId,
				roles: desired,
				expectedRevision: listed.revision,
				// The generation the roles were listed under: a publish since then is a conflict.
				expectedGeneration: listed.generation,
				actor: options.consolePrincipal,
			}),
		);
	} catch {
		// It may have committed, now or later, all of it or none of it. A retry lists again and
		// writes only what is not in place.
		throw new CommandFailure("INTERNAL", true, undefined, ROLE_SET_OUTCOME_UNKNOWN);
	}
	if (!set.ok) {
		// Sharing refused the one call and wrote nothing.
		await release();
		throw roleSetFailure(set);
	}
	const recorded: StoredTenantRoles = {
		tenantId,
		revision: params.revision,
		hash: received,
		sharingRevision: set.revision,
		roles: {
			...records,
			...Object.fromEntries(
				params.roles.map((role) => [
					roleKey(role),
					{ revision: role.revision, setRevision: params.revision },
				]),
			),
		},
	};
	let saved: boolean;
	try {
		saved = await options.state.compareAndSet(key, reservedRaw, JSON.stringify(recorded));
	} catch {
		saved = false;
	}
	// The set is in Sharing. A retry of the same set revision finds it in place and records it.
	if (!saved) throw new CommandFailure("INTERNAL", true, undefined, ROLE_SET_NOT_RECORDED);
	return result;
}

/** The console's per-role revisions: the higher set revision wins, so a newer record is kept. */
function roleRecords(
	...sources: (Readonly<Record<string, RoleRecord>> | undefined)[]
): Record<string, RoleRecord> {
	const merged: Record<string, RoleRecord> = Object.create(null);
	for (const source of sources) {
		for (const [key, record] of Object.entries(source ?? {})) {
			const current = merged[key];
			if (!current || record.setRevision >= current.setRevision) merged[key] = record;
		}
	}
	return { ...merged };
}

function roleSetFailure(result: Extract<Awaited<ReturnType<RoleSet>>, { ok: false }>) {
	switch (result.code) {
		case "CEILING_EXCEEDED":
		case "CUSTOM_ROLE_INVALID":
		case "UNKNOWN_RESOURCE_TYPE":
		case "TEMPLATE_UNKNOWN":
		case "TOO_MANY_CUSTOM_ROLES":
		case "CUSTOM_ROLE_NAME_RETIRED":
		case "CUSTOM_ROLE_UNREADABLE":
			return new CommandFailure("POLICY_INVALID", false, {
				code: result.code,
				...("role" in result && result.role
					? { role: { resourceType: result.role.resourceType, label: result.role.name } }
					: {}),
			});
		case "REVISION_CONFLICT":
		case "GENERATION_CONFLICT":
			// A local change or a publish landed first; nothing of the set was written.
			return new CommandFailure("BUSY", true);
		default:
			return new CommandFailure("INTERNAL", false, undefined, result.code);
	}
}

/** A policy that may be published but is not recorded yet; a retry of the same command records it. */
export const POLICY_NOT_RECORDED = "Policy published, not recorded";

/** A role set call given up on or failed: it may have committed whole, or not at all. */
export const ROLE_SET_OUTCOME_UNKNOWN = "Role set outcome unknown";

/**
 * The baseline of a previous-version claim that recorded no Sharing revision. Sharing revisions are
 * decimal counters, so no listing equals it.
 */
const UNATTRIBUTED = "unattributed";

/** A role set Sharing committed whose completion is not recorded; a retry records it. */
export const ROLE_SET_NOT_RECORDED = "Role set applied, not recorded";

const RULE_INDEX = /:(0|[1-9][0-9]{0,8})$/;

function ruleIndex(details: { readonly ruleId: string } | undefined): number {
	const match = details ? RULE_INDEX.exec(details.ruleId) : null;
	if (!match?.[1]) throw new CommandFailure("INTERNAL", false, undefined, "Unreadable rule ID");
	return Number(match[1]);
}

function explanation(decision: InspectionDecision, policyVersion?: string): Explanation {
	const trace = decision.trace.map((entry) => ({
		outcome: entry.outcome,
		effect: entry.effect,
		role: entry.role,
		permission: entry.permission,
		// The redacted envelope carries reason codes, never Core's free text.
		reason: entry.details.reasonCode,
		...(entry.via ? { via: entry.via } : {}),
		ruleIndex: ruleIndex(entry.details),
	}));
	const matched = decision.matched;
	const deciding = matched
		? decision.trace.find(
				(entry) =>
					entry.outcome === "matched" &&
					entry.role === matched.role &&
					entry.effect === matched.effect &&
					entry.permission === matched.permission,
			)
		: undefined;
	return {
		allowed: decision.allowed,
		code: decision.code,
		reason: decision.code,
		permission: decision.permission,
		...(policyVersion ? { policyVersion } : {}),
		...(matched && deciding
			? {
					matched: {
						effect: matched.effect,
						role: matched.role,
						permission: matched.permission,
						...(matched.via ? { via: matched.via } : {}),
						ruleIndex: ruleIndex(deciding.details),
					},
				}
			: {}),
		// Held-role reasons are not part of the redacted inspection envelope.
		reasons: [],
		trace,
		traceTruncated: decision.traceTruncated,
	};
}

async function explain(
	options: ResolvedOptions,
	params: CommandParams<"access.explain">,
): Promise<Explanation> {
	const result = await bounded(
		() =>
			options.sharing
				.forTenant({ tenantId: params.tenantId, actor: options.consolePrincipal })
				.explain({
					resource: params.resource,
					action: params.action,
					subject: params.subject,
					...(params.field === undefined ? {} : { field: params.field }),
				}),
		options.commandTimeoutMs,
	);
	if (result.ok) {
		const envelope = result.explanation;
		return explanation(envelope.decision, envelope.policyVersion);
	}
	switch (result.code) {
		case "NOT_FOUND_OR_DENIED":
		case "TARGET_UNAVAILABLE":
		case "INVALID_REQUEST":
			throw new CommandFailure("NOT_FOUND");
		case "RATE_LIMITED":
			throw new CommandFailure("BUSY", true);
		case "INSPECTION_DISABLED":
			throw new CommandFailure("UNSUPPORTED_COMMAND");
		default:
			throw new CommandFailure("INTERNAL", true);
	}
}

async function directory(options: ResolvedOptions, frame: Command): Promise<unknown> {
	const handlers = options.directory as NonNullable<typeof options.directory>;
	const params = commandSchemas[frame.name].params.parse(frame.params) as never;
	const call = <T>(work: () => Promise<T> | T) => bounded(work, options.commandTimeoutMs);
	// A host continuation can name what it points at (a keyset cursor), so the console only ever
	// sees it sealed with this connector's key, and only such a cursor is accepted back.
	const request = params as {
		readonly cursor?: string;
		readonly tenantId?: string;
		readonly type?: string;
	};
	// A cursor is bound to the command, tenant and resource type it was issued for.
	const scope = JSON.stringify([frame.name, request.tenantId ?? null, request.type ?? null]);
	const opened =
		request.cursor === undefined
			? params
			: ({ ...request, cursor: unseal(options, request.cursor, scope) } as never);
	const sealed = <P extends { readonly nextCursor?: string | null }>(page: P): P => {
		const next = page.nextCursor;
		return typeof next === "string" ? { ...page, nextCursor: seal(options, next, scope) } : page;
	};
	switch (frame.name) {
		case "directory.listCustomers": {
			const page = await call(() => handlers.listCustomers(opened));
			// Only tenants the console may see are listed, whatever the host's page contains.
			const first = [];
			for (const customer of page.items ?? [])
				if (await tenantEnabled(options, customer.tenantId)) first.push(customer);
			const allowed = await recheck(
				options,
				first.map((customer) => customer.tenantId),
			);
			const items = first.filter((customer) => allowed.has(customer.tenantId));
			return sealed({ ...page, items });
		}
		case "directory.getCustomer": {
			const found = await call(() => handlers.getCustomer(params));
			// The host's answer must be the customer the signed request asked for.
			if (
				!found ||
				found.customer.tenantId !== (params as CommandParams<"directory.getCustomer">).tenantId
			)
				throw new CommandFailure("NOT_FOUND");
			return found;
		}
		case "directory.searchPeople":
			return call(() => handlers.searchPeople(params));
		case "directory.getPeople":
			return call(() => handlers.getPeople(params));
		default:
			return sealed(await call(() => handlers.listResources(opened)));
	}
}

/** One admitted preview or inspection command; the host's check runs first, every time. */
async function adminRead(options: ResolvedOptions, frame: Command): Promise<unknown> {
	const name = baseCommand(frame.name);
	const detailed = name !== frame.name;
	const params = commandSchemas[frame.name].params.parse(frame.params) as {
		readonly tenantId?: string;
	};
	if (name === "policy.preview") await assertAdministration(options, { operation: name });
	else if (name === "tenantRoles.preview" || name === "tenantRoles.usage")
		await assertAdministration(options, { operation: name, tenantId: params.tenantId as string });
	else
		await assertAdministration(options, {
			operation: "access.read",
			tenantId: params.tenantId as string,
		});
	try {
		switch (name) {
			case "access.describe":
				return await describeAccessCommand(options, params as CommandParams<typeof name>, detailed);
			case "access.forPerson":
				return await accessForPersonCommand(
					options,
					params as CommandParams<typeof name>,
					detailed,
				);
			case "access.previewChange": {
				const typed = params as CommandParams<typeof name>;
				return await previewChangeCommand(
					options,
					typed,
					toSharingCommand(typed.change, "console-preview"),
				);
			}
			case "governance.listRequests":
				return await governanceListCommand(options, params as CommandParams<typeof name>);
			case "delegation.listGrants":
				return await delegationGrantsCommand(options, params as CommandParams<typeof name>);
			case "policy.preview":
				return await policyPreviewCommand(options, params as CommandParams<typeof name>, detailed);
			case "tenantRoles.preview":
				return await tenantRolesPreviewCommand(
					options,
					params as CommandParams<typeof name>,
					detailed,
				);
			default:
				return await tenantRolesUsageCommand(options, params as CommandParams<"tenantRoles.usage">);
		}
	} catch (error) {
		if (error instanceof ReadRefusal)
			throw new CommandFailure(
				error.code,
				error.code === "INTERNAL" || error.code === "BUSY",
				error.details,
			);
		if (error instanceof Error && error.name === "InvalidCursorError")
			throw new CommandFailure("INVALID_PARAMS", false, { code: "CURSOR" });
		if (error instanceof Error && error.name === "AccessibleListingError")
			throw new CommandFailure("INVALID_PARAMS", false, {
				code: String((error as { code?: unknown }).code),
			});
		// A listing whose consistent page cannot be established: an adapter without strict pages
		// never can, anything else is retryable.
		if (error instanceof Error && error.name === "AccessListingUnavailableError")
			throw (error as { reason?: unknown }).reason === "capability_missing"
				? new CommandFailure("UNSUPPORTED_COMMAND", false, { code: "CAPABILITY_MISSING" })
				: new CommandFailure("BUSY", true);
		throw error;
	}
}

/** Seal a host continuation: AES-256-GCM under a key that never leaves this connector. */
export function seal(options: ResolvedOptions, cursor: string, scope: string): string {
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", options.cursorKey, iv);
	cipher.setAAD(Buffer.from(scope, "utf8"));
	const body = Buffer.concat([cipher.update(cursor, "utf8"), cipher.final()]);
	return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}

export function unseal(options: ResolvedOptions, sealed: string, scope: string): string {
	try {
		const bytes = Buffer.from(sealed, "base64url");
		// Nonce and a full 16-byte tag, and nothing that is not canonical base64url.
		if (bytes.length < 28 || bytes.toString("base64url") !== sealed) throw new Error("Malformed");
		const decipher = createDecipheriv("aes-256-gcm", options.cursorKey, bytes.subarray(0, 12), {
			authTagLength: 16,
		});
		decipher.setAuthTag(bytes.subarray(12, 28));
		decipher.setAAD(Buffer.from(scope, "utf8"));
		return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
	} catch {
		// Not one of this connector's cursors: from another instance, from before a restart, or
		// altered.
		throw new CommandFailure("INVALID_PARAMS", false, { code: "CURSOR" });
	}
}

/** What a command run may do, and what it reports back to the connector. */
export interface RunContext {
	/** Whether this instance may sweep: a console accepted its clock. */
	readonly sweep: boolean;
	/** For a change: the latest time its result (an invitation token included) may be released. */
	tokenDeadline?: number;
	/** For `audit.list`: the clock sample its admission was judged at. Its work window starts there. */
	readonly admittedAt?: number;
	/** For `audit.list`: `performance.now()` at that sample, `NaN` when it could not be read. */
	readonly admittedOrigin?: number;
	/** For `audit.list`: the check to make right before its result is handed to the socket. */
	auditClose?: () => AuditClose;
	/** For `audit.list`: why its page could not be read. */
	auditReadFailure?: Extract<ConsoleConnectorEvent, { type: "audit_read" }>["reason"];
}

/** Run one verified, bound, supported command and return its result value. */
export async function runCommand(
	options: ResolvedOptions,
	frame: Command,
	deadline: number,
	context: RunContext = { sweep: true },
): Promise<unknown> {
	// A read is released only if its tenant is still one the console may see when it finishes.
	const released = async <T>(value: T) => {
		await assertTenant(options, frame.params);
		return value;
	};
	try {
		assertSupported(options, frame.name);
		// Its own path: the checks below look into what a host callback threw, unguarded.
		if (frame.name === "audit.list") {
			const outcome = await auditList(
				options,
				frame.params,
				deadline,
				context.admittedAt,
				context.admittedOrigin,
			);
			context.auditClose = outcome.close;
			if (outcome.ok) return outcome.result;
			if (outcome.diagnostic) context.auditReadFailure = outcome.diagnostic;
			throw outcome.failure;
		}
		await assertTenant(options, frame.params);
		// A change checks its own deadline at admission, after a receipt lookup; others check it here.
		if (frame.name !== "sharing.execute") effectTime(options, deadline);
		const p = <N extends CommandName>(name: N) =>
			commandSchemas[name].params.parse(frame.params) as CommandParams<N>;
		switch (baseCommand(frame.name)) {
			case "sharing.execute":
				return await execute(options, frame, deadline, context);
			case "command.lookup":
				return await released(await lookup(options, p("command.lookup"), context));
			case "policy.activate":
				return await activatePolicy(options, p("policy.activate"), deadline);
			case "guardrails.activate":
				return await activateGuardrails(options, p("guardrails.activate"), deadline);
			case "tenantRoles.set":
				return await setTenantRoles(options, p("tenantRoles.set"), deadline);
			case "access.explain":
				return await released(await explain(options, p("access.explain")));
			case "access.describe":
			case "access.forPerson":
			case "access.previewChange":
			case "governance.listRequests":
			case "delegation.listGrants":
			case "policy.preview":
			case "tenantRoles.preview":
			case "tenantRoles.usage":
				return await released(await adminRead(options, frame));
			default:
				return await released(await directory(options, frame));
		}
	} catch (error) {
		if (error instanceof CommandFailure) throw error;
		// A store statement that lost a serialization race changed nothing and can be retried.
		if (serializationFailure(error)) throw new CommandFailure("BUSY", true);
		// A store or host call given up on before any effect: nothing ran, so it can be retried.
		// Calls that may have had an effect answer for themselves.
		if (error instanceof CallTimedOut) throw new CommandFailure("BUSY", true);
		throw error;
	}
}
