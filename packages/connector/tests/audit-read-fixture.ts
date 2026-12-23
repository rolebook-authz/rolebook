/**
 * The connector's `audit.list` over a real Sharing audit table: `FakeCloud` signs, a recording
 * socket keeps every frame and event in order, and the test holds the clock and the host's answers.
 */
import type { Database } from "bun:sqlite";
import { spyOn } from "bun:test";
import type {
	Capability,
	Command,
	CommandParams,
	CommandResult,
	Frame,
} from "@rolebook/connector-protocol";
import {
	generateSigningKeyPair,
	parseCommandResult,
	type SigningKeyPair,
} from "@rolebook/connector-protocol";
import { FakeCloud } from "@rolebook/connector-protocol/testing";
import { definePolicy } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	type SharingAdapter,
} from "@rolebook/sharing";
import type { ParameterizedSqliteExecutor, SqlRow, SqlValue } from "@rolebook/sharing-sqlite";
import {
	type AuditReadRow,
	getStaticTransactionRuntime,
	getVersionedTransactionRuntime,
	type SharingAuditReader,
	sharingAuditReader,
} from "@rolebook/sharing/internal/transaction-runtime";
import {
	type ConsoleAuditReadRequest,
	type ConsoleConnector,
	type ConsoleConnectorEvent,
	type ConsoleConnectorOptions,
	createConsoleConnector,
	createMemoryConnectorStateStore,
} from "../src/index.js";
import {
	CONSOLE,
	ENVIRONMENT,
	type Harness,
	openHarness,
	OTHER_TENANT,
	schema,
	SERVICE_KEY,
	TENANT,
} from "./fixture.js";

export { CONSOLE, OTHER_TENANT, TENANT };
export const THIRD_TENANT = "ws_fabrikam";
/** Where the connector's clock stands unless a test moves it. */
export const T0 = Date.parse("2026-02-01T00:00:00.000Z");
export const RANGE = { from: "2026-01-02T00:00:00Z", to: "2026-01-03T00:00:00Z" };
export const ORDERS = ["asc", "desc"] as const;

export type ListParams = CommandParams<"audit.list">;
export type Page = CommandResult<"audit.list">;
export type ResultFrame = Extract<Frame, { type: "command.result" }>;

/** One stored audit row, column by column. */
export interface StoredRow {
	readonly tenantId: string;
	readonly resourceId: string;
	readonly eventId: string;
	/** UTC with six fractional digits. SQLite keeps the first three. */
	readonly occurredAt: string;
	readonly actorType: string;
	readonly actorId: string;
	readonly action: string;
	readonly subjectType: string | null;
	readonly subjectId: string | null;
	readonly invitationId: string | null;
	readonly fromTenantId: string | null;
	readonly toTenantId: string | null;
	readonly idempotencyKey: string;
}

/** `index` seconds into the day of `RANGE`. */
export const at = (index: number, micros = "000000") =>
	`${new Date(Date.parse(RANGE.from) + index * 1000).toISOString().slice(0, 19)}.${micros}Z`;

export const row = (index: number, values: Partial<StoredRow> = {}): StoredRow => ({
	tenantId: TENANT,
	resourceId: "prj_1",
	eventId: `event_${String(index).padStart(4, "0")}`,
	occurredAt: at(index),
	actorType: "user",
	actorId: "usr_owner",
	action: "member.granted",
	subjectType: "user",
	subjectId: "usr_priya",
	invitationId: null,
	fromTenantId: null,
	toTenantId: null,
	idempotencyKey: "key",
	...values,
});
/** A move out of `TENANT` into `tenant`: a row that names one other tenant. */
export const moved = (index: number, tenant: string, values: Partial<StoredRow> = {}) =>
	row(index, {
		action: "resource.moved",
		subjectType: null,
		subjectId: null,
		fromTenantId: TENANT,
		toTenantId: tenant,
		...values,
	});
export const many = (count: number, make: (index: number) => StoredRow = row) =>
	Array.from({ length: count }, (_, index) => make(index));

const subject = { subjectType: "user", subjectId: "usr_priya" };
const nobody = { subjectType: null, subjectId: null };
/** One row of every action, each with the columns Sharing writes for it. */
export const ACTIONS: readonly StoredRow[] = Object.entries({
	"member.granted": subject,
	"member.role_changed": subject,
	"member.revoked": subject,
	"member.left": { subjectType: "user", subjectId: "usr_owner" },
	"ownership.transferred": subject,
	"invitation.issued": { ...nobody, invitationId: "inv_1" },
	"invitation.consumed": { ...subject, invitationId: "inv_1" },
	"invitation.revoked": { ...nobody, invitationId: "inv_1" },
	"resource.initialized": subject,
	"resource.deleted": nobody,
	"resource.moved": { ...nobody, fromTenantId: TENANT, toTenantId: OTHER_TENANT },
}).map(([action, columns], index) => row(index, { action, ...columns }));

export const COLUMNS = [
	["tenant_id", "tenantId"],
	["resource_id", "resourceId"],
	["event_id", "eventId"],
	["actor_type", "actorType"],
	["actor_id", "actorId"],
	["action", "action"],
	["subject_type", "subjectType"],
	["subject_id", "subjectId"],
	["invitation_id", "invitationId"],
	["from_tenant_id", "fromTenantId"],
	["to_tenant_id", "toTenantId"],
	["idempotency_key", "idempotencyKey"],
] as const satisfies readonly (readonly [string, keyof StoredRow])[];

/** Store rows as they are. Bun drops a leading byte order mark from bound text, so bytes are bound. */
export function insertSqlite(
	db: Database,
	rows: readonly StoredRow[],
	table = "project_rolebook_audit",
) {
	const statement = db.prepare(
		`INSERT INTO ${table} (${COLUMNS.map(([column]) => column).join(", ")}, occurred_at) VALUES (${COLUMNS.map(() => "CAST(? AS TEXT)").join(", ")}, ?)`,
	);
	db.transaction(() => {
		for (const stored of rows)
			statement.run(
				...COLUMNS.map(([, name]) => {
					const value = stored[name];
					return value === null ? null : Buffer.from(value);
				}),
				Date.parse(`${stored.occurredAt.slice(0, 23)}Z`),
			);
	})();
	statement.finalize();
}

/** What the reader's one attempt goes through. Every hook may be changed while a test runs. */
export interface Tap {
	/** The audit statements that ran, one per attempt that got that far. */
	readonly statements: { readonly sql: string; readonly values: readonly SqlValue[] }[];
	/** How often the reader started an attempt. */
	attempts: number;
	/** Runs inside the attempt, before anything is read. What it throws is the attempt's rejection. */
	before: (attempt: number) => unknown;
	/** Changes the rows the database answered with. */
	rows: (rows: readonly SqlRow[], attempt: number) => readonly SqlRow[];
	/** Wraps what the attempt's transaction rejects with. */
	rejection: (error: unknown) => unknown;
}

export const createTap = (): Tap => ({
	statements: [],
	attempts: 0,
	before: () => undefined,
	rows: (rows) => rows,
	rejection: (error) => error,
});

/** The executor with `tap` in the reader's own transactions; every other one passes untouched. */
export function tapped(
	executor: ParameterizedSqliteExecutor,
	tap: Tap,
): ParameterizedSqliteExecutor {
	return {
		query: (sql, values) => executor.query(sql, values),
		async transaction(options, operation) {
			let injected: { readonly error: unknown } | undefined;
			let reading = 0;
			let begun = false;
			try {
				return await executor.transaction(options, (transaction) => {
					begun = true;
					return operation({
						...transaction,
						transaction: (...input) => transaction.transaction(...input),
						async query<TRow extends SqlRow = SqlRow>(sql: string, values?: readonly SqlValue[]) {
							if (sql.includes("pragma_encoding")) {
								reading = ++tap.attempts;
								try {
									await tap.before(reading);
								} catch (error) {
									// Thrown again outside, so the executor never looks at a hostile value.
									injected = { error };
									throw new Error("injected");
								}
							}
							const result = await transaction.query<TRow>(sql, values);
							if (!reading || !sql.includes("ORDER BY")) return result;
							tap.statements.push({ sql, values: values ?? [] });
							return { ...result, rows: tap.rows(result.rows, reading) as readonly TRow[] };
						},
					});
				});
			} catch (error) {
				if (injected) throw tap.rejection(injected.error);
				// A lock can keep a transaction from starting at all.
				throw reading || !begun ? tap.rejection(error) : error;
			}
		},
	};
}

/** A database with a Sharing instance over it. */
export interface AuditWorld {
	readonly sharing: ConsoleConnectorOptions["sharing"];
	readonly state: ConsoleConnectorOptions["state"];
	insert(rows: readonly StoredRow[]): Promise<void>;
	close(): Promise<void>;
}

export interface SqliteWorld extends AuditWorld {
	readonly harness: Harness;
	readonly tap: Tap;
}

export async function openSqliteWorld(path?: string): Promise<SqliteWorld> {
	const tap = createTap();
	const harness = await openHarness({
		...(path === undefined ? {} : { path }),
		wrap: (executor) => tapped(executor, tap),
	});
	return {
		harness,
		tap,
		sharing: harness.sharing,
		state: createMemoryConnectorStateStore({ environmentId: ENVIRONMENT }),
		insert: async (rows) => insertSqlite(harness.db, rows),
		close: () => harness.dispose(),
	};
}

/** The Sharing configuration of one resource type; reads of the audit table need no more. */
export const resourceConfiguration = (adapter: SharingAdapter, type = "project") => ({
	adapter,
	ownershipRole: `${type}_owner`,
	memberRoles: { viewer: `${type}_viewer`, editor: `${type}_editor` },
	actions: { read: `${type}:read` },
	management: {
		members: `${type}:share`,
		invitations: `${type}:share`,
		ownership: `${type}:share`,
		inspect: `${type}:inspect`,
	},
});
const policyOf = (types: readonly string[]) =>
	definePolicy({
		version: "seed",
		resources: {
			workspace: { actions: ["read"] },
			...Object.fromEntries(
				types.map((type) => [
					type,
					{ parent: "workspace", actions: ["read", "update", "share", "inspect"] },
				]),
			),
		},
		roles: Object.fromEntries(
			types.flatMap((type) =>
				["owner", "editor", "viewer"].map((role) => [
					`${type}_${role}`,
					{ scope: type, rules: [{ effect: "allow", permission: `${type}:*` }] },
				]),
			),
		),
	} as never);
export const policy = () => policyOf(["project"]);
export const unusedIdentity = {
	resolvePrincipal: () => Promise.reject(new Error("unused")),
	matchesInvitationRecipient: () => Promise.reject(new Error("unused")),
};

/** A static Sharing instance over the configuration of each resource type. */
export const staticSharing = (resources: Readonly<Record<string, unknown>>) =>
	createSharing({
		definition: defineSharing({ policy: policyOf(Object.keys(resources)), resources } as never),
		identity: unusedIdentity,
		invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
	} as never) as unknown as ConsoleConnectorOptions["sharing"];

/** The reader behind a Sharing instance, for a reference the connector had no part in. */
export function readerOf(sharing: object): SharingAuditReader {
	const resources =
		getStaticTransactionRuntime(sharing)?.access.resources ??
		getVersionedTransactionRuntime(sharing).definitionResources;
	const reader = sharingAuditReader(resources.project?.adapter);
	if (!reader) throw new Error("No reader");
	return reader;
}

/** Everything the reader holds, ordered again here: by instant, then IDs by their UTF-8 bytes. */
export async function reference(
	world: AuditWorld,
	order: "asc" | "desc" = "desc",
	keep: (row: AuditReadRow) => boolean = () => true,
	values: Partial<ListParams> = {},
) {
	const { rows, exhausted } = await readerOf(world.sharing).read({
		tenantId: values.tenantId ?? TENANT,
		resourceType: "project",
		range: values.range ?? RANGE,
		order: "asc",
		limit: 100_000,
		...(values.resourceId === undefined ? {} : { resourceId: values.resourceId }),
	});
	if (!exhausted) throw new Error("The reference is not complete");
	const direction = order === "asc" ? 1 : -1;
	const bytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
	return rows
		.filter(keep)
		.toSorted(
			({ position: a }, { position: b }) =>
				direction *
				(bytes(a.occurredAt, b.occurredAt) ||
					bytes(a.resourceId, b.resourceId) ||
					bytes(a.eventId, b.eventId)),
		)
		.map(({ event }) => event);
}

export interface HostCall {
	readonly fn: "enabled" | "authorize";
	readonly tenant: string;
	readonly request?: ConsoleAuditReadRequest;
}
export type LogEntry =
	| { readonly kind: "frame"; readonly frame: Frame }
	| { readonly kind: "event"; readonly event: ConsoleConnectorEvent };

const EVENT_TYPES = [
	"connected",
	"disconnected",
	"halted",
	"command",
	"audit",
	"audit_read",
	"frame_rejected",
] as const satisfies readonly ConsoleConnectorEvent["type"][];

export type SendOptions = { readonly windowMs?: number } & Partial<
	Omit<Command, "type" | "v" | "name" | "params" | "sig">
>;

export interface AuditScenarioOptions {
	/** `null`: the option is not set. */
	readonly auditRead?: { readonly maxLookbackMs?: number } | null;
	readonly overrides?: Partial<ConsoleConnectorOptions>;
	readonly world?: AuditWorld;
	readonly rows?: readonly StoredRow[];
	readonly key?: SigningKeyPair;
}

/** A far idle timeout no other timer has, so a test can leave the idle timer out of its count. */
export const IDLE_MS = 59_999;

async function open<W extends AuditWorld>(world: W, options: AuditScenarioOptions) {
	const key = options.key ?? (await generateSigningKeyPair());
	const cloud = new FakeCloud().start({
		port: 0,
		environmentId: ENVIRONMENT,
		serviceKey: SERVICE_KEY,
		signingKey: key,
	});
	if (options.rows) await world.insert(options.rows);
	const clock = {
		ms: T0,
		/** What the connector's `clock` runs. */
		read: (): Date => new Date(clock.ms),
	};
	const calls: HostCall[] = [];
	const host = {
		enabled: (tenant: string): unknown => tenant === TENANT || tenant === OTHER_TENANT,
		authorize: (_request: ConsoleAuditReadRequest): unknown => true,
	};
	const log: LogEntry[] = [];
	const waiting = new Set<() => void>();
	const wakeAll = () => {
		for (const wake of waiting) wake();
	};
	const socket = {
		/** Runs before a frame goes out. What it throws, the connector's `send` throws. */
		send: (_frame: Frame): void => undefined,
		/** The socket says it is closed, while its connection stays up. */
		closed: false,
		/** Optional override for `readyState`, receiving the underlying socket state. */
		readyState: undefined as
			| ((actual: WebSocket["readyState"]) => WebSocket["readyState"])
			| undefined,
	};
	class RecordingSocket extends WebSocket {
		override get readyState() {
			const actual = socket.closed ? WebSocket.CLOSED : super.readyState;
			return socket.readyState ? socket.readyState(actual) : actual;
		}
		override send(data: string) {
			const frame = JSON.parse(data) as Frame;
			socket.send(frame);
			log.push({ kind: "frame", frame });
			super.send(data);
			wakeAll();
		}
	}
	const create = (overrides: Partial<ConsoleConnectorOptions> = {}): ConsoleConnector => {
		const connector = createConsoleConnector({
			url: cloud.url,
			environmentId: ENVIRONMENT,
			serviceKey: SERVICE_KEY,
			signingKeys: [key],
			sharing: world.sharing,
			consolePrincipal: { ...CONSOLE },
			isTenantEnabled: (tenant) => {
				calls.push({ fn: "enabled", tenant });
				wakeAll();
				return host.enabled(tenant) as boolean;
			},
			schema,
			state: world.state,
			...(options.auditRead === null
				? {}
				: {
						auditRead: {
							authorize: (request) => {
								calls.push({ fn: "authorize", tenant: request.tenantId, request });
								wakeAll();
								return host.authorize(request) as boolean;
							},
							...options.auditRead,
						},
					}),
			clock: () => clock.read(),
			random: () => 0,
			idleTimeoutMs: IDLE_MS,
			WebSocket: RecordingSocket as unknown as typeof WebSocket,
			...options.overrides,
			...overrides,
		});
		for (const type of EVENT_TYPES)
			connector.events.on(type, (event) => {
				log.push({ kind: "event", event });
				wakeAll();
			});
		return connector;
	};
	/** Wait for what `find` finds: looked for again after every frame, event and host call, and by time. */
	const until = async <T>(find: () => T | undefined, timeoutMs = 4_000): Promise<T> => {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const found = find();
			if (found !== undefined) return found;
			if (Date.now() > deadline) throw new Error("Nothing arrived");
			await new Promise<void>((resolve) => {
				const wake = () => {
					waiting.delete(wake);
					resolve();
				};
				waiting.add(wake);
				realSetTimeout(wake, 10);
			});
		}
	};
	const frames = () => log.flatMap((entry) => (entry.kind === "frame" ? [entry.frame] : []));
	const events = <T extends ConsoleConnectorEvent["type"]>(type: T) =>
		log.flatMap((entry) =>
			entry.kind === "event" && entry.event.type === type
				? [entry.event as Extract<ConsoleConnectorEvent, { type: T }>]
				: [],
		);
	const results = (id?: string) =>
		frames().filter(
			(frame): frame is ResultFrame =>
				frame.type === "command.result" && (id === undefined || frame.envelopeId === id),
		);
	const s = {
		world,
		key,
		cloud,
		clock,
		calls,
		host,
		socket,
		log,
		frames,
		events,
		results,
		until,
		connector: undefined as unknown as ConsoleConnector,
		capabilities: [] as readonly Capability[],
		create,
		/** Connect a new connector object, in place of the current one if there is one. */
		async connect(overrides: Partial<ConsoleConnectorOptions> = {}) {
			await s.connector?.stop();
			s.connector = create(overrides);
			await s.connector.start();
			await s.ready();
		},
		/** Wait until `hello` is answered, then forget everything recorded so far. */
		async ready() {
			await until(() => events("connected").at(-1));
			const hello = frames().findLast((frame) => frame.type === "hello");
			s.capabilities = (hello as Extract<Frame, { type: "hello" }>).capabilities;
			log.length = 0;
			calls.length = 0;
		},
		/** As sent: `order` and `limit` stay absent unless given. */
		params: (values: Partial<ListParams> = {}) =>
			({
				tenantId: TENANT,
				resourceType: "project",
				range: RANGE,
				...values,
			}) as ListParams,
		/** Sign at the connector's own time, valid for `windowMs`, and send. Answers the envelope ID. */
		async send(values: Partial<ListParams> = {}, options: SendOptions = {}): Promise<string> {
			const { windowMs = 15_000, ...envelope } = options;
			const frame = await cloud.signAndSend("audit.list", s.params(values), {
				issuedAt: new Date(clock.ms).toISOString(),
				expiresAt: new Date(clock.ms + windowMs).toISOString(),
				...envelope,
			});
			return frame.id;
		},
		/** The first result of an envelope, or the `nth`. */
		result: (id: string, nth = 1) => until(() => results(id)[nth - 1]),
		async list(values: Partial<ListParams> = {}, options: SendOptions = {}): Promise<ResultFrame> {
			const before = options.id === undefined ? 0 : results(options.id).length;
			return s.result(await s.send(values, options), before + 1);
		},
		/** Send the same bytes again and wait for one more result. */
		async resend(id: string): Promise<ResultFrame> {
			const before = results(id).length;
			cloud.resend(id);
			return s.result(id, before + 1);
		},
		/** A page, checked as a console checks it. */
		async page(values: Partial<ListParams> = {}, options: SendOptions = {}): Promise<Page> {
			const frame = await s.list(values, options);
			if (!frame.ok) throw new Error(`${frame.error.code} ${JSON.stringify(frame.error.details)}`);
			return parseCommandResult("audit.list", s.params(values), frame.result);
		},
		/** Follow the cursor to the end. Each page starts with a full rate allowance. */
		async walk(values: Partial<ListParams> = {}, cursor?: string): Promise<Page[]> {
			const pages: Page[] = [];
			for (let next = cursor; ;) {
				clock.ms += 1_000;
				const page = await s.page({ ...values, ...(next === undefined ? {} : { cursor: next }) });
				pages.push(page);
				if (page.exhausted) return pages;
				next = page.nextCursor;
			}
		},
		/** Give work that must not happen the time to happen. */
		settle: (ms = 30) => new Promise<void>((resolve) => realSetTimeout(resolve, ms)),
		async dispose() {
			await s.connector.stop();
			await cloud.stop();
			await world.close();
		},
	};
	await s.connect();
	return s;
}
/** The timer as it was before any test put a spy on it. */
const realSetTimeout = globalThis.setTimeout;

export type AuditScenario<W extends AuditWorld = SqliteWorld> = Awaited<ReturnType<typeof open<W>>>;

export async function auditScenario(
	options: Omit<AuditScenarioOptions, "world"> & { readonly path?: string } = {},
): Promise<AuditScenario> {
	return open(await openSqliteWorld(options.path), options);
}
export const auditScenarioIn = <W extends AuditWorld>(
	world: W,
	options: AuditScenarioOptions = {},
) => open(world, options);

/** Run `body` in a scenario of its own and always clean up. */
export async function withAudit(
	options: Parameters<typeof auditScenario>[0],
	body: (s: AuditScenario) => Promise<void>,
) {
	const s = await auditScenario(options);
	try {
		await body(s);
	} finally {
		await s.dispose();
	}
}

/**
 * Count the connector's clock samples from here on, and answer `read` instead of the clock from
 * sample `from` on, up to and including sample `to`.
 */
export function clockFrom(
	s: { readonly clock: { ms: number; read: () => Date } },
	from: number = Number.POSITIVE_INFINITY,
	read: () => Date = () => new Date(Number.NaN),
	to: number = Number.POSITIVE_INFINITY,
) {
	const counted = {
		samples: 0,
		restore: () => {
			s.clock.read = () => new Date(s.clock.ms);
		},
	};
	s.clock.read = () => {
		counted.samples += 1;
		return counted.samples >= from && counted.samples <= to ? read() : new Date(s.clock.ms);
	};
	return counted;
}

/** Everything written to the console and to the process's own error stream while `body` runs. */
export async function written(body: () => Promise<void>): Promise<string> {
	const lines: unknown[] = [];
	const names = ["log", "info", "warn", "error", "debug"] as const;
	const spies = [
		...names.map((name) =>
			spyOn(console, name).mockImplementation((...values: unknown[]) => void lines.push(...values)),
		),
		spyOn(process.stderr, "write").mockImplementation((text: unknown) => lines.push(text) > 0),
	];
	try {
		await body();
	} finally {
		for (const spy of spies) spy.mockRestore();
	}
	return Bun.inspect(lines, { depth: 10 });
}

/** The rejections nobody handled while `body` ran. */
export async function unhandled(body: () => Promise<void>): Promise<unknown[]> {
	const seen: unknown[] = [];
	const note = (reason: unknown) => void seen.push(reason);
	process.on("unhandledRejection", note);
	try {
		await body();
		await new Promise<void>((resolve) => realSetTimeout(resolve, 5));
	} finally {
		process.off("unhandledRejection", note);
	}
	return seen;
}

export interface TimerRecord {
	readonly ms: number;
	readonly at: number;
	state: "pending" | "fired" | "cleared";
}
/** The timers created while `body` runs, without the connector's idle timer. */
export async function timers(body: (records: readonly TimerRecord[]) => Promise<void>) {
	const records: TimerRecord[] = [];
	const known = new Map<unknown, TimerRecord>();
	const realClearTimeout = globalThis.clearTimeout;
	const set = spyOn(globalThis, "setTimeout").mockImplementation(((
		run: (...values: unknown[]) => void,
		ms = 0,
		...values: unknown[]
	) => {
		const record: TimerRecord = { ms, at: performance.now(), state: "pending" };
		const timer = realSetTimeout(() => {
			record.state = "fired";
			run(...values);
		}, ms);
		if (ms !== IDLE_MS) records.push(record);
		known.set(timer, record);
		return timer;
	}) as never);
	const clear = spyOn(globalThis, "clearTimeout").mockImplementation(((timer: unknown) => {
		const record = known.get(timer);
		if (record?.state === "pending") record.state = "cleared";
		realClearTimeout(timer as never);
	}) as never);
	try {
		await body(records);
	} finally {
		set.mockRestore();
		clear.mockRestore();
	}
}

/** What a refusal says, without the frame around it. */
export function refusalOf(frame: ResultFrame): Readonly<Record<string, unknown>> {
	if (frame.ok) throw new Error(`Expected a refusal, got a page: ${JSON.stringify(frame.result)}`);
	const { code, retryable, details } = frame.error;
	return details === undefined ? { code, retryable } : { code, retryable, details };
}
export const BUSY = { code: "BUSY", retryable: true };
export const CURSOR = { code: "INVALID_PARAMS", retryable: false, details: { code: "CURSOR" } };
export const NOT_AUTHORIZED = {
	code: "UNSUPPORTED_COMMAND",
	retryable: false,
	details: { reason: "NOT_AUTHORIZED" },
};
export const TENANT_NOT_ENABLED = { code: "TENANT_NOT_ENABLED", retryable: false };
export const CLOCK_SKEW = { code: "CLOCK_SKEW", retryable: false };
export const FAILED = { code: "INTERNAL", retryable: true };

/** `cursor` with one character changed, and surely changed. */
export function altered(cursor: string, index: number): string {
	const at = index < 0 ? cursor.length + index : index;
	return `${cursor.slice(0, at)}${cursor[at] === "A" ? "B" : "A"}${cursor.slice(at + 1)}`;
}

export const ids = (page: Page) => page.events.map((event) => event.id);
export const occurred = (page: Page) => page.events.map((event) => event.occurredAt);
/** The indexes of `row()` that a page shows. */
export const shown = (page: Page) =>
	page.events.map((event) => (Date.parse(event.occurredAt) - Date.parse(RANGE.from)) / 1000);
