import { randomBytes } from "node:crypto";
import {
	AppSchema,
	IDLE_TIMEOUT_MS,
	MUTATION_TX_DEADLINE_MS,
	type CommandParams,
	type CommandResult,
	keyIdFor,
	type OutboxEvent,
	type SigningPublicKey,
} from "@rolebook/console-protocol";
import type { ResourceRef } from "@rolebook/core";
import type {
	CustomRoleAdministration,
	ListGrantsRequest,
	ListGrantsResult,
	OutboxDeliveryEvent,
	OutboxDeliveryPort,
	PolicyAdministration,
	ResourceSharing,
	SharingResourceConfigurations,
} from "@rolebook/sharing";
import { type AuditReader, auditReaders } from "./audit-read.js";
import { bounded } from "./bound.js";
import { type ConsoleGuardrails, guardrailsInternals } from "./guardrails.js";
import {
	type ConnectorSqlInternals,
	type ConnectorStateStore,
	connectorSqlInternals,
} from "./state-store.js";

/**
 * The customer's directory: tenants, people and items as the application knows them. Each
 * handler answers from the application's own tables; the connector validates every answer
 * against the protocol schema before it leaves the process.
 */
export interface ConsoleDirectory {
	listCustomers(
		params: CommandParams<"directory.listCustomers">,
	): Promise<CommandResult<"directory.listCustomers">>;
	getCustomer(
		params: CommandParams<"directory.getCustomer">,
	): Promise<CommandResult<"directory.getCustomer"> | undefined>;
	searchPeople(
		params: CommandParams<"directory.searchPeople">,
	): Promise<CommandResult<"directory.searchPeople">>;
	getPeople(
		params: CommandParams<"directory.getPeople">,
	): Promise<CommandResult<"directory.getPeople">>;
	listResources(
		params: CommandParams<"directory.listResources">,
	): Promise<CommandResult<"directory.listResources">>;
}

/**
 * Audit copies, read from the application's existing transactional outbox. Each property is read once
 * and captured when the connector is created, so replacing one later does not change what the connector
 * uses. `toEvent` still runs with this original object as `this`, and sees later changes to it. `outbox`
 * is a live reference: its methods are called on the object given here.
 */
export interface ConsoleAuditOptions {
	/**
	 * The protected-write outbox port (`createSqliteProtectedWriteOutbox` or
	 * `createPostgresProtectedWriteOutbox`). The connector becomes its delivery worker.
	 */
	readonly outbox: OutboxDeliveryPort;
	/**
	 * Map one committed outbox event to the console's audit shape. Return `undefined` for an event
	 * that is not a console audit event; it is then quarantined with a fixed reason, never sent.
	 * The returned `id` must be the outbox `eventId`, so redelivery keeps the same identity. An event
	 * mapped to another ID or to a malformed value is quarantined too; one this throws for is retried.
	 */
	readonly toEvent: (event: OutboxDeliveryEvent) => OutboxEvent | undefined;
	/** Integer 1..32. Default 32. */
	readonly batchSize?: number;
	/** Integer 1_000..300_000. Default 60_000. */
	readonly leaseMs?: number;
	/** Integer 100..60_000. Default 2_000. */
	readonly pollMs?: number;
}

/** What `auditRead.authorize` is asked. A fresh frozen object, with a fresh frozen `range`, for every call. */
export interface ConsoleAuditReadRequest {
	readonly operation: "audit.list";
	/** Always the connector's `consolePrincipal`, copied and frozen when the connector was created. */
	readonly principal: ResourceRef;
	/** The requested tenant, or another tenant that an event of the page names. */
	readonly tenantId: string;
	readonly resourceType: string;
	/** As the console sent them. */
	readonly range: { readonly from: string; readonly to: string };
	readonly order: "desc" | "asc";
	/** Present only when the request filters by resource. It narrows the answer, not the authority asked for. */
	readonly resourceId?: string;
	/** Present only when the console sent one. A reference for the host; it grants nothing. */
	readonly authorizationId?: string;
}

/** Let the console read Sharing audit history from this application's database, page by page. */
export interface ConsoleAuditReadOptions {
	/**
	 * Decide whether the console principal may read the whole stored audit history of this resource
	 * type in this tenant for this range: deleted resources and earlier resources that had the same
	 * ID included. Required. Only a literal `true` allows.
	 *
	 * Asked for the request's tenant when the command starts and again before the page is released,
	 * each time only if `isTenantEnabled` allowed it. A refusal refuses the command.
	 *
	 * Asked for another tenant that an event names with the same request and that tenant's ID, also
	 * after `isTenantEnabled`: at most once while the page is collected, and at most once more before
	 * release, if an event that was kept names it. A refusal leaves the event out, and ends the checks
	 * for it.
	 *
	 * A call that times out by `commandTimeoutMs` or loses a database race answers `BUSY`, also after
	 * rows were collected, and another throw `INTERNAL`, both retryable. A call for a later row that is
	 * still pending when the time for collecting is over ends the page before that row instead.
	 */
	readonly authorize: (request: ConsoleAuditReadRequest) => boolean | Promise<boolean>;
	/**
	 * Refuse a request whose `range.from` is more than this many milliseconds before the connector's
	 * clock. Integer 1_000..Number.MAX_SAFE_INTEGER. No default: without it any range is read.
	 */
	readonly maxLookbackMs?: number;
}

export type ConsoleSharing = ResourceSharing<SharingResourceConfigurations> & {
	readonly policies?: PolicyAdministration;
	readonly customRoles?: CustomRoleAdministration;
	current?(): { readonly generation: string; readonly digest: string };
	refresh?(): Promise<{ readonly generation: string; readonly digest: string }>;
};

/** An administrative change the console asks to make, as the console principal. */
export type ConsoleAdministrationRequest =
	| { readonly operation: "policy.activate"; readonly principal: ResourceRef }
	| { readonly operation: "guardrails.activate"; readonly principal: ResourceRef }
	| {
			readonly operation: "tenantRoles.set";
			readonly principal: ResourceRef;
			readonly tenantId: string;
	  }
	/** A read: `access.*`, `governance.listRequests` or `delegation.listGrants` in one tenant. */
	| {
			readonly operation: "access.read";
			readonly principal: ResourceRef;
			readonly tenantId: string;
	  }
	/** A candidate policy previewed across the host's `previewSample`. */
	| { readonly operation: "policy.preview"; readonly principal: ResourceRef }
	| {
			readonly operation: "tenantRoles.preview" | "tenantRoles.usage";
			readonly principal: ResourceRef;
			readonly tenantId: string;
	  };

/** One tenant's subjects a `policy.preview` compares the candidate policy for. */
export interface ConsolePreviewSample {
	readonly tenantId: string;
	readonly subjects: readonly ResourceRef[];
	readonly resourceType: string;
	readonly perSubjectLimit: number;
}

/** The host's delegation grant listing, as `DelegationGrantService.listGrants` answers it. */
export type ConsoleDelegatedGrants = (input: {
	readonly tenantId: string;
	/** Always the console principal: the listing is never widened beyond its own grants. */
	readonly actor: ResourceRef;
	readonly request: ListGrantsRequest;
}) => Promise<ListGrantsResult>;

export interface ConsoleConnectorOptions {
	/** `wss://` URL of the console connector endpoint. `ws://` is accepted for loopback hosts only. */
	readonly url: string;
	readonly environmentId: string;
	/** Sent only inside the authenticated `hello` frame; never logged. */
	readonly serviceKey: string;
	/** Console command-signing public keys, 1..8. Each `kid` must be the key's derived ID. */
	readonly signingKeys: readonly SigningPublicKey[];
	/** The application's Sharing instance. Policy and custom-role commands need a versioned one. */
	readonly sharing: ConsoleSharing;
	/**
	 * The principal console commands run as. The application's identity adapter decides what it
	 * may do in each tenant; the connector grants it nothing.
	 */
	readonly consolePrincipal: ResourceRef;
	/** Whether the console may act in a tenant. Anything other than `true` refuses the command. */
	readonly isTenantEnabled: (tenantId: string) => boolean | Promise<boolean>;
	/** The application schema advertised in `hello`. Checked and copied when the connector is created. */
	readonly schema: AppSchema;
	readonly state: ConnectorStateStore;
	readonly directory?: ConsoleDirectory;
	/**
	 * Answer `access.explain` through `TenantSharing.explain`. Advertised only when this is `true`
	 * and the Sharing instance reports `inspectionEnabled`.
	 */
	readonly inspection?: boolean;
	readonly audit?: ConsoleAuditOptions;
	/**
	 * Advertise `audit.read` and answer `audit.list`. Off unless set. Independent of `audit` (the
	 * outbox copies) and of `authorizeAdministration`. Needs the Sharing instance that
	 * `createSharing` or `createVersionedSharing` returned, with a first-party SQL adapter for every
	 * resource type; otherwise construction throws.
	 */
	readonly auditRead?: ConsoleAuditReadOptions;
	/**
	 * Advertise `decision.events`, so that `sendDecisionEvents` can send decision events to the
	 * console. Off unless `true`.
	 *
	 * @deprecated It copies decision data out of your application, and those events do not include
	 * what guardrails decided. Leave it unset and keep decision events in your own database with
	 * `createPostgresDecisionEventStore` from `@rolebook/sharing-postgres` or
	 * `createSqliteDecisionEventStore` from `@rolebook/sharing-sqlite`.
	 */
	readonly enableDecisionEvents?: boolean;
	/**
	 * The guardrail set this application runs, from `createConsoleGuardrails()` over the same
	 * `state` object. With it and `authorizeAdministration` the connector advertises `guardrails`
	 * and records the set `guardrails.activate` carries. One set applies to the whole environment.
	 */
	readonly guardrails?: ConsoleGuardrails<unknown>;
	/**
	 * Decide whether the console principal may change the global policy, the environment's
	 * guardrails or a tenant's custom roles. Nothing else authorizes those changes, so
	 * `policy.activate`, `guardrails.activate` and `tenantRoles.set` are advertised only when this
	 * is supplied (`tenantRoles.set` also needs Sharing's `customRoles.set`, `guardrails.activate`
	 * the `guardrails` option). It is asked when the command
	 * starts and again right before each effect: a policy's draft and publish, a guardrail set's
	 * record, and a role set's one `customRoles.set` call. Anything other than `true` refuses at
	 * that point; a timeout or lost database race answers `BUSY`, another throw `INTERNAL`,
	 * retryable.
	 */
	readonly authorizeAdministration?: (
		request: ConsoleAdministrationRequest,
	) => boolean | Promise<boolean>;
	/**
	 * Return the plaintext token of an invitation the console issues, so the console can deliver
	 * it. Off by default: the token is a bearer secret, and without this `issueInvitation` is
	 * refused before Sharing runs.
	 */
	readonly exportInvitationTokens?: boolean;
	/**
	 * Advertise `access.read` (`access.describe`, `access.forPerson`, `access.previewChange`,
	 * `governance.listRequests`, `delegation.listGrants`). Default false, so an existing deployment
	 * never widens what the console may read. Also needs `authorizeAdministration`, which is asked
	 * for every such command (`operation: "access.read"`).
	 */
	readonly accessRead?: boolean;
	/**
	 * Advertise `read.v2` alongside enabled reads. Requires a Console that understands the new
	 * capability. A versioned command still needs its original capability and authorization.
	 */
	readonly readDetails?: boolean;
	/**
	 * Advertise `policy.preview`. Default false. Also needs `authorizeAdministration`, a versioned
	 * Sharing instance with `policies.previewImpact`, and `previewSample`.
	 */
	readonly policyPreview?: boolean;
	/** The tenants and subjects a `policy.preview` samples, chosen and bounded by the host. */
	readonly previewSample?: () =>
		| readonly ConsolePreviewSample[]
		| Promise<readonly ConsolePreviewSample[]>;
	/** Answer `delegation.listGrants`; without it that command is unsupported. */
	readonly delegatedGrants?: ConsoleDelegatedGrants;
	/** What `hello` reports as the connector. Copied when the connector is created. */
	readonly connector?: { readonly name: string; readonly version: string };
	readonly instanceId?: string;
	readonly clock?: () => Date;
	/** Jitter source for the reconnect and audit retry backoffs, values in [0, 1]. */
	readonly random?: () => number;
	readonly WebSocket?: typeof WebSocket;
	/**
	 * Give up on the connection and reconnect when it does not open, or the console sends nothing on
	 * it, for this long. Integer 1_000..60_000; default 60_000, the protocol's idle timeout.
	 */
	readonly idleTimeoutMs?: number;
	/**
	 * Give up on a Sharing call after this long and report its outcome unknown. Integer
	 * 100..30_000; default 30_000, the protocol's transaction deadline.
	 */
	readonly commandTimeoutMs?: number;
	/**
	 * Bytes of commands one connection may have waiting for an answer before it is closed with
	 * 4429. Integer 1_024..8_388_608; default 8_388_608.
	 */
	readonly maxPendingBytes?: number;
}

/** Every method of `ConnectorStateStore`. */
const STORE_METHODS = [
	"highestCommittedSeq",
	"readReceipt",
	"admitCommand",
	"transition",
	"completeReceipt",
	"hasUnresolvedBefore",
	"sweep",
	"read",
	"write",
	"writeOnce",
	"compareAndSet",
	"list",
] as const satisfies readonly (keyof ConnectorStateStore)[];

/** The default and largest `maxPendingBytes`. */
export const MAX_PENDING_BYTES = 8 * 1_048_576;

const ID = /^[\x21-\x7e]{1,128}$/;
const KEY = /^[A-Za-z0-9_-]{43}$/;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

function integer(value: unknown, fallback: number, min: number, max: number, name: string) {
	const chosen = value ?? fallback;
	if (typeof chosen !== "number" || !Number.isInteger(chosen) || chosen < min || chosen > max)
		throw new TypeError(`Invalid ${name}`);
	return chosen;
}

export function validConsoleUrl(value: unknown): value is string {
	if (typeof value !== "string") return false;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return false;
	}
	if (url.username || url.password || url.hash) return false;
	return url.protocol === "wss:" || (url.protocol === "ws:" && LOOPBACK.has(url.hostname));
}

export function validSigningKey(key: unknown): key is SigningPublicKey {
	if (!key || typeof key !== "object") return false;
	const { kid, publicKey } = key as Record<string, unknown>;
	return (
		typeof publicKey === "string" &&
		KEY.test(publicKey) &&
		Buffer.from(publicKey, "base64url").length === 32 &&
		kid === keyIdFor(publicKey)
	);
}

export interface ResolvedOptions extends ConsoleConnectorOptions {
	readonly signingKeys: readonly SigningPublicKey[];
	readonly clock: () => Date;
	readonly random: () => number;
	readonly instanceId: string;
	readonly connector: { readonly name: string; readonly version: string };
	readonly WebSocket: typeof WebSocket;
	readonly idleTimeoutMs: number;
	readonly commandTimeoutMs: number;
	readonly maxPendingBytes: number;
	/** Seals directory continuations; random per connector, never sent. */
	readonly cursorKey: Buffer;
	/**
	 * The SQL store's internals, captured from the store passed in before its methods are wrapped:
	 * present only for a store `createSqlConnectorStateStore` built. Changes commit their receipt
	 * in Sharing's own transaction only through it.
	 */
	readonly stateSql: ConnectorSqlInternals | undefined;
	readonly auditSettings?: { batchSize: number; leaseMs: number; pollMs: number };
	/** The validated `auditRead`. Only this turns `audit.list` on; `auditRead` is not read again. */
	readonly auditReadSettings:
		| {
				/** The callback as captured at construction. `audit-read.ts` bounds every call. */
				readonly authorize: (request: ConsoleAuditReadRequest) => unknown;
				/** The caller's own `isTenantEnabled`, not the bounded wrapper, so each call has one timer. */
				readonly isTenantEnabled: (tenantId: string) => unknown;
				readonly maxLookbackMs: number | undefined;
				/** By resource type. Never empty. */
				readonly readers: ReadonlyMap<string, AuditReader>;
				/** The frozen copy that every other command uses too. */
				readonly principal: ResourceRef;
		  }
		| undefined;
}

const AUDIT_READ_KEYS: readonly PropertyKey[] = ["authorize", "maxLookbackMs"];

/**
 * Check `auditRead` and find the reader of every resource type. An unknown key is refused: a
 * misspelled `maxLookbackMs` would be a limit that is silently not applied. An accessor is refused
 * because it could answer differently on a later read. `shared` holds what the caller's options
 * object was asked for once, so that audit reads and every other command use the same values.
 */
function resolveAuditRead(
	auditRead: unknown,
	shared: Pick<ConsoleConnectorOptions, "isTenantEnabled" | "sharing"> & {
		readonly principal: ResourceRef;
	},
): ResolvedOptions["auditReadSettings"] {
	if (auditRead === undefined) return undefined;
	const invalid = () => new TypeError("Invalid auditRead options");
	if (auditRead === null || typeof auditRead !== "object") throw invalid();
	const prototype: unknown = Object.getPrototypeOf(auditRead);
	if (prototype !== Object.prototype && prototype !== null) throw invalid();
	const values = new Map<PropertyKey, unknown>();
	for (const key of Reflect.ownKeys(auditRead)) {
		const property = Object.getOwnPropertyDescriptor(auditRead, key);
		if (!AUDIT_READ_KEYS.includes(key) || !property || !("value" in property)) throw invalid();
		values.set(key, property.value);
	}
	const authorize = values.get("authorize");
	if (typeof authorize !== "function") throw new TypeError("Invalid auditRead authorize");
	const lookback = values.get("maxLookbackMs");
	return Object.freeze({
		authorize: authorize as (request: ConsoleAuditReadRequest) => unknown,
		isTenantEnabled: shared.isTenantEnabled,
		// Without a fallback, so that `null` is refused instead of meaning some limit.
		maxLookbackMs:
			lookback === undefined
				? undefined
				: integer(lookback, Number.NaN, 1_000, Number.MAX_SAFE_INTEGER, "audit lookback"),
		readers: auditReaders(shared.sharing),
		principal: shared.principal,
	});
}

/** Every option by name; the type refuses a list that misses one or has another. */
export const OPTION_NAMES = Object.keys({
	url: true,
	environmentId: true,
	serviceKey: true,
	signingKeys: true,
	sharing: true,
	consolePrincipal: true,
	isTenantEnabled: true,
	schema: true,
	state: true,
	directory: true,
	inspection: true,
	audit: true,
	auditRead: true,
	enableDecisionEvents: true,
	guardrails: true,
	authorizeAdministration: true,
	exportInvitationTokens: true,
	accessRead: true,
	readDetails: true,
	policyPreview: true,
	previewSample: true,
	delegatedGrants: true,
	connector: true,
	instanceId: true,
	clock: true,
	random: true,
	WebSocket: true,
	idleTimeoutMs: true,
	commandTimeoutMs: true,
	maxPendingBytes: true,
} satisfies Record<keyof ConsoleConnectorOptions, true>) as (keyof ConsoleConnectorOptions)[];

/**
 * Read each named option exactly once. A getter could answer each read differently, so the values that
 * are checked must be the values that are used. By name, not by spreading, so that a getter on a
 * prototype or one that is not enumerable is read like any other.
 */
export function readOptions<K extends keyof ConsoleConnectorOptions>(
	input: Pick<ConsoleConnectorOptions, K>,
	names: readonly K[],
): Pick<ConsoleConnectorOptions, K> {
	const values: Record<string, unknown> = {};
	for (const name of names) {
		const value = input[name];
		if (value !== undefined) values[name] = value;
	}
	return values as unknown as Pick<ConsoleConnectorOptions, K>;
}

/**
 * One read of each `audit` property, so that what is checked is what runs. `toEvent` keeps the
 * caller's object as its receiver. The outbox stays the caller's own: it is a service, not a value.
 */
function readAudit(audit: ConsoleAuditOptions | undefined): ConsoleAuditOptions | undefined {
	if (audit === undefined) return undefined;
	const invalid = () => new TypeError("Invalid audit options");
	if (!audit) throw invalid();
	const { outbox, toEvent, batchSize, leaseMs, pollMs } = audit;
	const port = outbox as unknown as Record<string, unknown> | undefined;
	if (
		typeof toEvent !== "function" ||
		!port ||
		!["claim", "acknowledge", "retry", "quarantine"].every(
			(name) => typeof port[name] === "function",
		)
	)
		throw invalid();
	return Object.freeze({
		outbox,
		toEvent: (event: OutboxDeliveryEvent) => Reflect.apply(toEvent, audit, [event]),
		...(batchSize === undefined ? {} : { batchSize }),
		...(leaseMs === undefined ? {} : { leaseMs }),
		...(pollMs === undefined ? {} : { pollMs }),
	});
}

/** One read of the name and the version that `hello` reports. */
function readConnector(
	connector: ConsoleConnectorOptions["connector"],
): ResolvedOptions["connector"] {
	const { name, version } = connector ?? {
		name: "@rolebook/console-connector",
		version: "1.0.0",
	};
	return Object.freeze({ name, version });
}

/** Every option is checked once, before any connection; a malformed value throws. */
export function resolveOptions(input: ConsoleConnectorOptions): ResolvedOptions {
	if (!input || typeof input !== "object") throw new TypeError("Invalid connector options");
	// `input` is not used below this line.
	const { auditRead, consolePrincipal, isTenantEnabled, sharing, ...options } = readOptions(
		input,
		OPTION_NAMES,
	);
	if (!validConsoleUrl(options.url)) throw new TypeError("Invalid console URL");
	if (typeof options.environmentId !== "string" || !ID.test(options.environmentId))
		throw new TypeError("Invalid environment ID");
	if (typeof options.serviceKey !== "string" || !/^\S{1,4096}$/.test(options.serviceKey))
		throw new TypeError("Invalid service key");
	const given: unknown = options.signingKeys;
	if (!Array.isArray(given)) throw new TypeError("Invalid signing keys");
	const count = given.length;
	if (!Number.isInteger(count) || count < 1 || count > 8)
		throw new TypeError("Invalid signing keys");
	const keys: SigningPublicKey[] = [];
	for (let index = 0; index < count; index++) {
		const entry: unknown = given[index];
		if (!entry || typeof entry !== "object") throw new TypeError("Invalid signing keys");
		const { kid, publicKey } = entry as Partial<SigningPublicKey>;
		const copy = Object.freeze({ kid, publicKey });
		if (!validSigningKey(copy)) throw new TypeError("Invalid signing keys");
		keys.push(copy);
	}
	if (new Set(keys.map((key) => key.kid)).size !== keys.length)
		throw new TypeError("Duplicate signing key");
	if (!sharing || typeof sharing.forTenant !== "function") throw new TypeError("Invalid sharing");
	if (!consolePrincipal) throw new TypeError("Invalid console principal");
	const { type, id } = consolePrincipal;
	if (typeof type !== "string" || typeof id !== "string" || !ID.test(type) || !ID.test(id))
		throw new TypeError("Invalid console principal");
	const principal: ResourceRef = Object.freeze({ type, id });
	if (typeof isTenantEnabled !== "function") throw new TypeError("Invalid tenant gate");
	// Only Zod's own deep copy is kept; `codeRoles` unions may read a condition repeatedly to validate it.
	const schema = AppSchema.safeParse(options.schema);
	if (!schema.success) throw new TypeError("Invalid app schema");
	const state = options.state;
	const admitCommand = state?.admitCommand;
	if (typeof admitCommand !== "function") throw new TypeError("Invalid state");
	// A store of another environment would answer from that environment's receipts and policy.
	const { environmentId } = state;
	if (environmentId !== options.environmentId)
		throw new TypeError("State store belongs to another environment");
	if (options.inspection !== undefined && typeof options.inspection !== "boolean")
		throw new TypeError("Invalid inspection flag");
	if (
		options.authorizeAdministration !== undefined &&
		typeof options.authorizeAdministration !== "function"
	)
		throw new TypeError("Invalid administration check");
	if (options.guardrails !== undefined) {
		const guardrails = guardrailsInternals(options.guardrails);
		if (!guardrails) throw new TypeError("Invalid guardrails");
		// The set the connector records must be the one the instance reads: another store, even of
		// the same environment, would leave the application running whatever that one holds.
		if (guardrails.state !== state) throw new TypeError("Guardrails read another state store");
	}
	for (const flag of ["accessRead", "readDetails", "policyPreview"] as const)
		if (options[flag] !== undefined && typeof options[flag] !== "boolean")
			throw new TypeError(`Invalid ${flag} flag`);
	for (const hook of ["previewSample", "delegatedGrants"] as const)
		if (options[hook] !== undefined && typeof options[hook] !== "function")
			throw new TypeError(`Invalid ${hook}`);
	if (
		options.exportInvitationTokens !== undefined &&
		typeof options.exportInvitationTokens !== "boolean"
	)
		throw new TypeError("Invalid invitation token flag");
	if (
		options.enableDecisionEvents !== undefined &&
		typeof options.enableDecisionEvents !== "boolean"
	)
		throw new TypeError("Invalid enableDecisionEvents");
	const audit = readAudit(options.audit);
	const auditReadSettings = resolveAuditRead(auditRead, { isTenantEnabled, sharing, principal });
	const instanceId = options.instanceId ?? `rbc_${crypto.randomUUID().replaceAll("-", "")}`;
	if (typeof instanceId !== "string" || !ID.test(instanceId))
		throw new TypeError("Invalid instance ID");
	const Socket = options.WebSocket ?? globalThis.WebSocket;
	if (typeof Socket !== "function") throw new TypeError("WebSocket is not available");
	const commandTimeoutMs = integer(
		options.commandTimeoutMs,
		MUTATION_TX_DEADLINE_MS,
		100,
		MUTATION_TX_DEADLINE_MS,
		"command timeout",
	);
	const bound =
		<A extends unknown[], R>(fn: (...args: A) => R) =>
		(...args: A): Promise<Awaited<R>> =>
			bounded(() => fn(...args) as Awaited<R> | Promise<Awaited<R>>, commandTimeoutMs);
	// Every store and host call is waited for at most `commandTimeoutMs`.
	// The interface's methods by name, so a class-based store (methods on its prototype) is
	// wrapped as well as a plain object.
	const boundedState = Object.freeze({
		environmentId,
		...Object.fromEntries(
			STORE_METHODS.map((name) => {
				const method = name === "admitCommand" ? admitCommand : state[name];
				if (typeof method !== "function") throw new TypeError("Invalid state");
				return [name, bound((method as (...args: unknown[]) => unknown).bind(state))];
			}),
		),
	}) as unknown as ConnectorStateStore;
	const authorize = options.authorizeAdministration;
	const stateSql = connectorSqlInternals(state);
	return {
		...options,
		sharing,
		schema: schema.data,
		consolePrincipal: principal,
		state: boundedState,
		// Set from the store itself, never taken from the options object.
		stateSql,
		cursorKey: randomBytes(32),
		isTenantEnabled: bound(isTenantEnabled),
		...(authorize ? { authorizeAdministration: bound(authorize) } : {}),
		signingKeys: Object.freeze(keys),
		clock: options.clock ?? (() => new Date()),
		random: options.random ?? Math.random,
		instanceId,
		connector: readConnector(options.connector),
		WebSocket: Socket,
		idleTimeoutMs: integer(
			options.idleTimeoutMs,
			IDLE_TIMEOUT_MS,
			1_000,
			IDLE_TIMEOUT_MS,
			"idle timeout",
		),
		commandTimeoutMs,
		maxPendingBytes: integer(
			options.maxPendingBytes,
			MAX_PENDING_BYTES,
			1_024,
			MAX_PENDING_BYTES,
			"pending byte bound",
		),
		...(audit
			? {
					audit,
					auditSettings: {
						batchSize: integer(audit.batchSize, 32, 1, 32, "audit batch size"),
						leaseMs: integer(audit.leaseMs, 60_000, 1_000, 300_000, "audit lease"),
						pollMs: integer(audit.pollMs, 2_000, 100, 60_000, "audit poll interval"),
					},
				}
			: {}),
		// Always written, after the spread: a property of that name on the caller's object is nothing.
		auditReadSettings,
	};
}
