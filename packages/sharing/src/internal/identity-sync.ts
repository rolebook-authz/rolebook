import { canonicalValueJson, type ResourceRef, type RoleAssignment } from "@rolebook/core";
import type { TenantIdentityAdapter, TenantPrincipal } from "../types.js";
import {
	identifier,
	milliseconds,
	userState,
	webhookVerifier,
	type GlobalState,
	type Provider,
	type SignedWebhook,
} from "./identity-webhook.js";
import { synchronizedProjectionSources } from "./projection-sources.js";

export interface ProjectionFacts {
	readonly assignments?: readonly RoleAssignment[];
	readonly groups?: readonly ResourceRef[];
	readonly attributes?: Readonly<Record<string, unknown>>;
	/** Include the validity boundary of every time-limited fact, in epoch milliseconds. */
	readonly expiresAtMs?: readonly number[];
}
export interface ProjectionMember extends ProjectionFacts {
	readonly subjectType?: string;
	readonly tenantId: string;
	readonly id: string;
	readonly eligible: boolean;
	readonly sourceVersionMs: number;
}
export interface ProjectionOptions {
	readonly tablePrefix?: string;
	readonly groupSubjectTypes?: readonly string[];
	readonly webhookSecret: string;
	readonly toleranceMs?: number;
	/** Per provider callback, 1–60,000 milliseconds. Defaults to 15,000. */
	readonly callbackTimeoutMs?: number;
	readonly now?: () => number;
	readonly mapMembership?: (input: {
		tenantId: string;
		id: string;
		data: Readonly<Record<string, unknown>>;
	}) => ProjectionFacts | Promise<ProjectionFacts>;
	/** Complete authoritative page, with a source timestamp covering all facts in each row. */
	readonly listPage?: (input: {
		tenantId: string;
		cursor: string | null;
		limit: number;
	}) => Promise<{ members: readonly ProjectionMember[]; nextCursor: string | null }>;
	/** Missing means deleted. Clerk active responses must include both eligibility flags. */
	readonly getUser?: (input: { userId: string }) => Promise<
		| {
				id: string;
				banned?: boolean;
				locked?: boolean;
				deleted?: boolean;
				/**
				 * Omit this unless the provider reports a time that is always later than every webhook
				 * event it sent before the reported state. A user's last update time does not qualify,
				 * because events are stamped after it. When omitted, a non-active state is ordered at the
				 * local time the lookup finished, and an active state keeps the stored version.
				 */
				updatedAtMs?: number;
		  }
		| undefined
	>;
	/** Authoritative organization binding for WorkOS group.member_added / group.member_removed. */
	readonly getGroupMemberOrganizations?: (input: {
		groupId: string;
		membershipId: string;
	}) => Promise<{
		groupId: string;
		membershipId: string;
		groupTenantId: string;
		membershipTenantId: string;
	}>;
	readonly getMembership?: (input: {
		tenantId: string;
		userId: string;
	}) => Promise<ProjectionMember | undefined>;
}
type Value = string | number | null;
interface Sql {
	query(
		sql: string,
		values?: readonly Value[],
	): Promise<{ rows: readonly Readonly<Record<string, unknown>>[] }>;
}
type Transaction = <T>(fn: (tx: Sql) => Promise<T>) => Promise<T>;
type Table = { readonly table: readonly string[]; readonly groupSubjectTypes: readonly string[] };
interface Config extends ProjectionOptions {
	provider: Provider;
	dialect: "postgres" | "sqlite";
	schema: string;
	quoteIdentifier: (parts: readonly string[]) => string;
	transaction: Transaction;
}
function projectionSchema(config: Config) {
	const pg = config.dialect === "postgres";
	const name = (suffix: string) =>
		[config.tablePrefix ?? config.provider, suffix].filter(Boolean).join("_");
	const qualified = (suffix: string) => config.quoteIdentifier([config.schema, name(suffix)]);
	const table = Object.freeze([config.schema, name("identity_projection")]);
	const projection = qualified("identity_projection"),
		state = qualified("identity_sync_state"),
		events = qualified("identity_sync_events"),
		sweeps = qualified("identity_sync_sweeps"),
		global = qualified("identity_sync_global_revocations");
	const index = name("identity_projection_revision");
	const int = pg ? "BIGINT" : "INTEGER",
		json = pg ? "JSONB" : "TEXT";
	const keys = "tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, id TEXT NOT NULL";
	const pk = "PRIMARY KEY (tenant_id, subject_type, id)";
	const ddl = [
		`CREATE TABLE IF NOT EXISTS ${projection} (${keys}, eligible ${pg ? "BOOLEAN NOT NULL" : "INTEGER NOT NULL CHECK (eligible IN (0,1))"}, revision ${int} NOT NULL, assignments ${json} NOT NULL, groups ${json} NOT NULL, attributes ${json} NOT NULL, expires_at ${pg ? "TIMESTAMPTZ" : "INTEGER"}, ${pk})`,
		`CREATE INDEX IF NOT EXISTS ${config.quoteIdentifier(pg ? [index] : [config.schema, index])} ON ${pg ? projection : config.quoteIdentifier([name("identity_projection")])} (tenant_id, revision)`,
		`CREATE TABLE IF NOT EXISTS ${events} (provider TEXT NOT NULL,event_id TEXT NOT NULL PRIMARY KEY,received_at ${int} NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS ${state} (${keys},source_version_or_ts ${int} NOT NULL,last_sweep_epoch ${int} NOT NULL,tombstone_at_ms ${int},${pk})`,
		`CREATE TABLE IF NOT EXISTS ${sweeps} (tenant_id TEXT NOT NULL PRIMARY KEY,active_sweep_epoch ${int} NOT NULL,completed_sweep_epoch ${int} NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS ${global} (provider TEXT NOT NULL,subject_type TEXT NOT NULL,id TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('active','banned','locked','deleted')),state_updated_at_ms ${int} NOT NULL,deleted_at_ms ${int},PRIMARY KEY(provider,subject_type,id))`,
	];
	return {
		projection,
		table,
		state,
		events,
		sweeps,
		global,
		migrations: {
			compile: () => `${ddl.join(";\n")};`,
			apply: () =>
				config.transaction(async (tx) => {
					for (const sql of ddl) await tx.query(sql);
				}),
			rollback: () =>
				[global, sweeps, state, events, projection].map((t) => `DROP TABLE IF EXISTS ${t}`),
		},
	};
}
function synchronization(config: Config, schema: ReturnType<typeof projectionSchema>) {
	const { projection, state: syncState, events, sweeps, global: globalUsers } = schema;
	const pg = config.dialect === "postgres",
		now = config.now ?? Date.now;
	const { callbackTimeoutMs = 15_000 } = config;
	if (
		!Number.isSafeInteger(callbackTimeoutMs) ||
		callbackTimeoutMs < 1 ||
		callbackTimeoutMs > 60_000
	)
		throw new RangeError("callbackTimeoutMs must be an integer from 1 to 60000");
	async function bounded<T>(result: T | Promise<T>): Promise<T> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(
				() => reject(new Error("Identity provider callback timed out")),
				callbackTimeoutMs,
			);
		});
		try {
			// The race keeps a rejection handler on the provider promise even after timeout.
			return await Promise.race([result, timeout]);
		} finally {
			clearTimeout(timer);
		}
	}
	const verify = webhookVerifier(
		config.provider,
		config.webhookSecret,
		config.toleranceMs ?? 300000,
	);
	const run = (tx: Sql, sql: string, params: readonly Value[] = []) => {
		let index = 0;
		return tx.query(pg ? sql.replace(/\?/g, () => `$${++index}`) : sql, params);
	};
	const key = "tenant_id=? AND subject_type=? AND id=?";
	const globalKey = "provider=? AND subject_type='user' AND id=?";
	const max = pg ? "GREATEST" : "MAX";
	// `tombstone_at_ms` marks a removal. The magnitude of `source_version_or_ts` is the highest provider
	// version applied. Their relation records how the member was removed:
	//   tombstone <= version: explicitly, by a provider record carrying that version.
	//   tombstone >  version: by absence from an authoritative read, at the recorded local time.
	// A sweep may restore a listed member without a newer version only in the second case.
	//
	// An absence of an active member negates the version. Webhook events are stamped later than the
	// `updated_at` that a listing reports, so a positive version would block every later sweep. A sweep
	// compares the signed value, so any listed version can restore the member. Events compare the
	// magnitude, and a restore makes it positive again, so an event older than one applied before the
	// absence never applies after it. If an explicit removal is also recorded, its version stays
	// unusable: the version steps one millisecond past it and the tombstone at least one further, so that
	// a re-add in that next millisecond can be listed.
	//
	// Absence compares the local clock with provider event times, so both must be synchronized. A local
	// clock that runs ahead can drop a genuine re-add until the next sweep. One that runs behind leaves
	// a window as long as the skew in which an event older than the absence still applies. An absence
	// never raises the version to local time, because that could drop a later provider removal.
	const removed = "old.tombstone_at_ms<=old.source_version_or_ts";
	const recordAbsence = (at: string) =>
		`source_version_or_ts=CASE WHEN old.tombstone_at_ms IS NULL THEN -old.source_version_or_ts WHEN ${removed} THEN old.source_version_or_ts+1 ELSE old.source_version_or_ts END,
               tombstone_at_ms=${max}(COALESCE(old.tombstone_at_ms,0),${at},old.source_version_or_ts+CASE WHEN ${removed} THEN 2 ELSE 1 END)`;
	const epochFor = `COALESCE((SELECT active_sweep_epoch FROM ${sweeps} WHERE tenant_id=?),0)`;
	async function writeMember(
		tx: Sql,
		tenant: string,
		member: ProjectionMember,
		{
			sweep,
			authoritative = false,
			absentAtMs,
		}: {
			sweep?: { readonly epoch: number; readonly startMs: number };
			authoritative?: boolean;
			absentAtMs?: number;
		} = {},
	) {
		const { eligible } = member;
		const subjectType = identifier(member.subjectType ?? "user");
		const id = identifier(member.id),
			ts = milliseconds(member.sourceVersionMs);
		if (identifier(member.tenantId) !== tenant || typeof eligible !== "boolean")
			throw new TypeError("Invalid tenant membership");
		const epochResult = await run(tx, `SELECT ${epochFor} AS epoch`, [tenant]);
		const active = Number(epochResult.rows[0]?.epoch);
		if (sweep && sweep.epoch !== active) throw new Error("Superseded identity sweep");
		// Only the authoritative lookup may replace facts at an existing watermark.
		// Preserve the watermark in either case so a delayed delivery cannot replay,
		// and let a revocation win a millisecond tie conservatively.
		const newer = "ABS(old.source_version_or_ts) < excluded.source_version_or_ts";
		// A removal can be newer than the stored version, so a grant must also reach the tombstone.
		const grant = `(${newer} AND (old.tombstone_at_ms IS NULL OR old.tombstone_at_ms <= excluded.source_version_or_ts))`;
		// A sweep that began strictly after an absence was recorded supersedes it, even at an unchanged
		// version, or at a lower one if the stored version is negated. On a tie the order is unknown, so
		// the member waits for the next sweep.
		const relisted =
			"(old.tombstone_at_ms > old.source_version_or_ts AND old.tombstone_at_ms < ? AND old.source_version_or_ts <= excluded.source_version_or_ts)";
		// A removal that ties with the last applied version wins, unless one is already recorded there.
		const tied =
			"(ABS(old.source_version_or_ts) = excluded.source_version_or_ts AND (old.tombstone_at_ms IS NULL OR old.tombstone_at_ms > old.source_version_or_ts))";
		const ordering = authoritative
			? ""
			: !eligible
				? `WHERE ${newer} OR ${tied}`
				: sweep
					? `WHERE ${grant} OR ${relisted}`
					: `WHERE ${grant}`;
		const version = `${max}(ABS(old.source_version_or_ts),excluded.source_version_or_ts)`;
		// An explicit removal dated before a recorded absence: see `recordAbsence` for the two steps.
		const predates = `${version}=excluded.source_version_or_ts AND old.tombstone_at_ms>excluded.source_version_or_ts`;
		// `last_sweep_epoch` is the epoch in which a read last confirmed the row, or the negated epoch if
		// only a webhook wrote it or a read last found the member ineligible. A webhook can be a late
		// retry, so it never replaces a confirmation from the same epoch and does not by itself exempt the
		// row from absence. A read that finds the member ineligible does not confirm the row, and clears a
		// confirmation when it is applied, so the end of the sweep removes the member as of its start.
		// Subtract to avoid -0.
		const mark = (sweep || authoritative) && eligible ? active : 0 - active;
		const change = eligible
			? `source_version_or_ts=${version},tombstone_at_ms=NULL`
			: absentAtMs !== undefined
				? recordAbsence("excluded.tombstone_at_ms")
				: `source_version_or_ts=${version}+CASE WHEN ${predates} THEN 1 ELSE 0 END,
               tombstone_at_ms=${max}(COALESCE(old.tombstone_at_ms,0),excluded.tombstone_at_ms+CASE WHEN ${predates} THEN 2 ELSE 0 END)`;
		const result = await run(
			tx,
			`INSERT INTO ${syncState} AS old (tenant_id,subject_type,id,source_version_or_ts,last_sweep_epoch,tombstone_at_ms)
             VALUES (?,?,?,?,?,?)
             ON CONFLICT(tenant_id,subject_type,id) DO UPDATE SET
               last_sweep_epoch=${(sweep || authoritative) && !eligible ? "excluded.last_sweep_epoch" : "CASE WHEN old.last_sweep_epoch= -excluded.last_sweep_epoch THEN ABS(old.last_sweep_epoch) ELSE excluded.last_sweep_epoch END"},${change}
            ${ordering} RETURNING id`,
			[
				tenant,
				subjectType,
				id,
				ts,
				mark,
				eligible ? null : (absentAtMs ?? ts),
				...(eligible && sweep ? [sweep.startMs] : []),
			],
		);
		if (!result.rows.length) {
			if (sweep && eligible)
				await run(tx, `UPDATE ${syncState} SET last_sweep_epoch=? WHERE ${key}`, [
					sweep.epoch,
					tenant,
					subjectType,
					id,
				]);
			return;
		}
		let expiry: number | null = null;
		const boundaries = member.expiresAtMs ?? [];
		if (!Array.isArray(boundaries)) throw new TypeError("Invalid projection expiry boundaries");
		for (let i = 0; i < boundaries.length; i++) {
			const boundary = milliseconds(boundaries[i]);
			expiry = expiry === null ? boundary : Math.min(expiry, boundary);
		}
		await run(
			tx,
			`INSERT INTO ${projection} AS old (tenant_id,subject_type,id,eligible,revision,assignments,groups,attributes,expires_at)
             VALUES (?,?,?,(?=1 AND NOT EXISTS(SELECT 1 FROM ${globalUsers} WHERE provider=? AND subject_type=? AND id=?
                 AND (state<>'active' OR deleted_at_ms IS NOT NULL))),1,?,?,?,?)
             ON CONFLICT(tenant_id,subject_type,id) DO UPDATE SET
               eligible=excluded.eligible, revision=old.revision+1,
               assignments=excluded.assignments,groups=excluded.groups,attributes=excluded.attributes,expires_at=excluded.expires_at`,
			[
				tenant,
				subjectType,
				id,
				Number(eligible),
				config.provider,
				subjectType,
				id,
				canonicalValueJson(eligible ? (member.assignments ?? []) : []),
				canonicalValueJson(eligible ? (member.groups ?? []) : []),
				canonicalValueJson(member.attributes ?? {}),
				pg && expiry !== null ? new Date(expiry).toISOString() : expiry,
			],
		);
	}

	async function setGlobal(
		tx: Sql,
		id: string,
		state: GlobalState,
		ts: number | undefined,
		authoritative = false,
	) {
		const prev = (
			await run(tx, `SELECT * FROM ${globalUsers} WHERE ${globalKey}`, [config.provider, id])
		).rows[0];
		const watermark = prev ? Number(prev.state_updated_at_ms) : -1;
		const deleted = prev?.deleted_at_ms != null;
		if (
			state !== "deleted" &&
			!authoritative &&
			(deleted || ts === undefined || ts < watermark || (ts === watermark && state === "active"))
		)
			return;
		if (deleted && state !== "deleted" && state !== "active") return;
		const updated = ts === undefined ? Math.max(watermark, 0) : Math.max(ts, watermark);
		const deletion =
			state === "deleted" ? Math.max(Number(prev?.deleted_at_ms ?? 0), updated) : null;
		await run(
			tx,
			`INSERT INTO ${globalUsers}(provider,subject_type,id,state,state_updated_at_ms,deleted_at_ms)
             VALUES (?,'user',?,?,?,?)
             ON CONFLICT(provider,subject_type,id) DO UPDATE SET
               state=excluded.state,state_updated_at_ms=excluded.state_updated_at_ms,deleted_at_ms=excluded.deleted_at_ms`,
			[config.provider, id, state, updated, deletion],
		);
		if (state === "deleted") {
			// A deletion dated before a recorded absence: see `recordAbsence` for the two steps. A row that
			// already stepped past this deletion keeps its version, so a repeated delivery does not add up.
			const version = `${max}(ABS(source_version_or_ts),?)`;
			const predates = `(source_version_or_ts<=? AND tombstone_at_ms>${version})`;
			await run(
				tx,
				`UPDATE ${syncState} SET tombstone_at_ms=${max}(COALESCE(tombstone_at_ms,0),?,CASE WHEN ${predates} THEN ${version}+2 ELSE 0 END),source_version_or_ts=${version}+CASE WHEN ${predates} THEN 1 ELSE 0 END
             WHERE subject_type='user' AND id=?`,
				[deletion, updated, updated, updated, updated, updated, updated, id],
			);
		}
		await run(
			tx,
			`UPDATE ${projection} AS pr SET revision=revision+1,eligible=(?=1 AND EXISTS(SELECT 1 FROM ${syncState} AS st WHERE st.tenant_id=pr.tenant_id AND st.subject_type=pr.subject_type AND st.id=pr.id AND st.tombstone_at_ms IS NULL))${state === "deleted" ? ",assignments='[]',groups='[]'" : ""}
             WHERE subject_type='user' AND id=?`,
			[Number(state === "active"), id],
		);
	}
	type Delivery = { eventId: string; received: number };
	async function recorded(tx: Sql, eventId: string) {
		const result = await run(tx, `SELECT 1 FROM ${events} WHERE event_id=?`, [eventId]);
		return result.rows.length !== 0;
	}
	async function recordEvent(tx: Sql, { eventId, received }: Delivery) {
		const inserted = await run(
			tx,
			`INSERT INTO ${events}(provider,event_id,received_at)
             VALUES(?,?,?)
             ON CONFLICT(event_id) DO NOTHING RETURNING event_id`,
			[config.provider, eventId, received],
		);
		return inserted.rows.length !== 0;
	}
	async function reconcile(tenant: string): Promise<number>;
	async function reconcile(tenant: string, delivery: Delivery): Promise<number | "duplicate">;
	async function reconcile(tenant: string, delivery?: Delivery) {
		identifier(tenant);
		const list = config.listPage;
		if (!list) throw new TypeError("Missing authoritative listPage");
		const start = milliseconds(now());
		const epoch = await config.transaction(async (tx) => {
			if (delivery && (await recorded(tx, delivery.eventId))) return "duplicate";
			const result = await run(
				tx,
				`INSERT INTO ${sweeps} AS old (tenant_id,active_sweep_epoch,completed_sweep_epoch)
             VALUES (?,1,0)
             ON CONFLICT(tenant_id) DO UPDATE SET
               active_sweep_epoch=old.active_sweep_epoch+1 RETURNING active_sweep_epoch`,
				[tenant],
			);
			return Number(result.rows[0]?.active_sweep_epoch);
		});
		if (epoch === "duplicate") return epoch;
		const seen = new Set<string>();
		let cursor: string | null = null;
		do {
			const page: Awaited<ReturnType<typeof list>> = await bounded(
				list({ tenantId: tenant, cursor, limit: 100 }),
			);
			if (!Array.isArray(page.members) || page.members.length > 100)
				throw new TypeError("Invalid identity page");
			const duplicate = await config.transaction(async (tx) => {
				if (delivery && (await recorded(tx, delivery.eventId))) return true;
				for (const m of page.members)
					await writeMember(tx, tenant, m, { sweep: { epoch, startMs: start } });
				return false;
			});
			if (duplicate) return "duplicate";
			cursor = page.nextCursor;
			if (cursor !== null) {
				identifier(cursor);
				if (seen.has(cursor) || seen.size >= 9999) throw new Error("Invalid identity pagination");
				seen.add(cursor);
			}
		} while (cursor !== null);
		return config.transaction(async (tx) => {
			// A superseded or failed completion rolls back its event ID with the absence updates.
			if (delivery && !(await recordEvent(tx, delivery))) return "duplicate";
			const done = await run(
				tx,
				`UPDATE ${sweeps} SET completed_sweep_epoch=? WHERE tenant_id=? AND active_sweep_epoch=? RETURNING tenant_id`,
				[epoch, tenant, epoch],
			);
			if (!done.rows.length) throw new Error("Superseded identity sweep");
			// Keep a row that only a webhook wrote during this sweep if its event is at least as new as the
			// sweep. An older event says nothing about whether the member is still there.
			const absent = `tenant_id=? AND last_sweep_epoch<? AND NOT (last_sweep_epoch=? AND source_version_or_ts>=?)`;
			const absentees = [tenant, epoch, -epoch, start];
			await run(
				tx,
				`UPDATE ${projection} SET eligible=FALSE,revision=revision+1,assignments='[]',groups='[]' WHERE (tenant_id,subject_type,id) IN (SELECT tenant_id,subject_type,id FROM ${syncState} WHERE ${absent} AND tombstone_at_ms IS NULL)`,
				absentees,
			);
			await run(tx, `UPDATE ${syncState} AS old SET ${recordAbsence("?")} WHERE ${absent}`, [
				start,
				...absentees,
			]);
			return epoch;
		});
	}
	return {
		async handleWebhook(input: SignedWebhook) {
			const received = milliseconds(now()),
				e = verify(input, received);
			const delivery = { eventId: e.eventId, received };
			if (e.kind === "groupMember" || e.kind === "directory") {
				if (await config.transaction((tx) => recorded(tx, e.eventId))) return "duplicate" as const;
				let tenant: string;
				if (e.kind === "groupMember") {
					const binding = await bounded(
						config.getGroupMemberOrganizations?.({
							groupId: e.groupId,
							membershipId: e.membershipId,
						}),
					);
					if (
						!binding ||
						binding.groupId !== e.groupId ||
						binding.membershipId !== e.membershipId ||
						binding.groupTenantId !== binding.membershipTenantId
					)
						throw new TypeError("Missing or inconsistent WorkOS group membership binding");
					tenant = binding.groupTenantId;
				} else tenant = e.tenantId;
				const result = await reconcile(tenant, delivery);
				return result === "duplicate" ? ("duplicate" as const) : ("accepted" as const);
			}
			return config.transaction(async (tx) => {
				if (!(await recordEvent(tx, delivery))) return "duplicate" as const;
				if (e.kind === "user") await setGlobal(tx, e.id, e.state, e.tsMs);
				else
					await writeMember(tx, e.tenantId, {
						...(e.eligible &&
							(await bounded(
								config.mapMembership?.({ tenantId: e.tenantId, id: e.id, data: e.data }),
							))),
						subjectType: "user",
						tenantId: e.tenantId,
						id: e.id,
						sourceVersionMs: e.tsMs,
						eligible: e.eligible,
					});
				return "accepted" as const;
			});
		},
		reconcileTenant: (tenantId: string) => reconcile(tenantId),
		async refetchUser(userId: string, tenantId?: string) {
			identifier(userId);
			if (tenantId !== undefined) identifier(tenantId);
			const lookup = config.getUser,
				membership = config.getMembership;
			if (!lookup || (tenantId !== undefined && !membership))
				throw new TypeError("Missing authoritative lookup");
			await config.transaction(async (tx) => {
				// Establish the SQL snapshot before remote I/O. Concurrent eligibility changes conflict
				// with this transaction on PostgreSQL, and a retry performs a fresh lookup.
				await run(tx, `SELECT state FROM ${globalUsers} WHERE ${globalKey}`, [
					config.provider,
					userId,
				]);
				const user = await bounded(lookup({ userId }));
				if (
					user &&
					(user.id !== userId || (user.deleted !== undefined && typeof user.deleted !== "boolean"))
				)
					throw new TypeError("Invalid authoritative user");
				const userVersion =
					user?.updatedAtMs === undefined ? undefined : milliseconds(user.updatedAtMs);
				const state = !user || user.deleted ? "deleted" : userState(config.provider, user);
				// Without a provider version, order a revocation at the finish of the lookup, so a delayed
				// `user.updated`, also one stamped during the lookup, cannot lift it. Never do this for an
				// active user: a later ban whose provider time is below the local clock must still apply.
				await setGlobal(
					tx,
					userId,
					state,
					userVersion ?? (state === "active" ? undefined : milliseconds(now())),
					true,
				);
				if (tenantId !== undefined && membership && state === "active") {
					const m = await bounded(membership({ tenantId, userId }));
					if (m && (m.id !== userId || (m.subjectType ?? "user") !== "user"))
						throw new TypeError("Invalid authoritative membership");
					// Date an absence after the lookup. A sweep that started during the lookup may have read
					// its page before the removal, so it must not count as newer than this answer.
					await writeMember(
						tx,
						tenantId,
						m
							? {
									...m,
									subjectType: "user",
									id: userId,
									sourceVersionMs: milliseconds(m.sourceVersionMs),
								}
							: { tenantId, id: userId, sourceVersionMs: 0, eligible: false },
						{ authoritative: true, ...(!m && { absentAtMs: milliseconds(now()) }) },
					);
				}
			});
		},
	};
}
export type ProjectionKit<P extends { identity: unknown }> = Readonly<
	P & {
		source: TenantIdentityAdapter;
		projection: Table;
		pageIdentity: Readonly<{ source: TenantIdentityAdapter; resolver: P["identity"] }>;
		migrations: ReturnType<typeof projectionSchema>["migrations"];
	} & ReturnType<typeof synchronization>
>;
export function createProjectionKit<
	E extends Sql,
	P extends {
		identity: {
			resolvePrincipalInTransaction(input: {
				executor: E;
				tenantId: string;
				subject: ResourceRef;
			}): Promise<{ principal: TenantPrincipal }>;
		};
	},
>(config: Config & { createProjection: (input: Table) => P }, executor: E): ProjectionKit<P> {
	const schema = projectionSchema(config);
	const projection = Object.freeze({
		table: schema.table,
		groupSubjectTypes: Object.freeze((config.groupSubjectTypes ?? ["team"]).map(identifier)),
	});
	const local = config.createProjection(projection);
	const source: TenantIdentityAdapter = Object.freeze<TenantIdentityAdapter>({
		async resolvePrincipal({ subject, tenantId }) {
			return (
				await local.identity.resolvePrincipalInTransaction({
					executor,
					tenantId: identifier(tenantId),
					subject: { type: identifier(subject.type), id: identifier(subject.id) },
				})
			).principal;
		},
		async matchesInvitationRecipient({ principal, tenantId, recipient }) {
			return (
				principal.eligible &&
				principal.tenantScope.id === tenantId &&
				principal.tenantScope.type === "tenant" &&
				recipient.type === "subject" &&
				principal.subject.type === recipient.subject.type &&
				principal.subject.id === recipient.subject.id &&
				(await source.resolvePrincipal({ tenantId, subject: principal.subject })).eligible
			);
		},
	});
	synchronizedProjectionSources.add(source);
	return Object.freeze({
		...local,
		source,
		projection,
		pageIdentity: Object.freeze({ source, resolver: local.identity as P["identity"] }),
		migrations: schema.migrations,
		...synchronization(config, schema),
	});
}
