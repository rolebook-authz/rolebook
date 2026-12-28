import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createSharing,
	createHmacInvitationTokens,
	defineSharing,
	type SharingAdapter,
	type SharingResourceConfigurations,
} from "@rolebook/sharing";
import {
	createPgExecutor,
	createPostgresSharingAdapter,
	applyPostgresMigrations,
	createResourceSharingMigrations,
} from "@rolebook/sharing-postgres";
import {
	applyResourceSharingMigrations,
	createSqliteSharingAdapter,
} from "@rolebook/sharing-sqlite";
import { createBunSqliteQueryExecutor } from "@rolebook/sharing-sqlite/bun-query";
import pg from "pg";
import { captureBinding } from "../src/membership-binding-config.js";
import {
	createMembershipBindingVerifier,
	type BindingPgPool,
	type BindingVerifierOptions,
} from "../src/membership-binding.js";
import { planDeploymentAnchor } from "../src/membership-deployment-anchor-plan.js";
import type { Dialect, Row } from "../src/membership-evidence.js";
import type { InspectionQuery } from "../src/membership-inspection-sqlite-metadata.js";
import { createMembershipLedgerMigrator } from "../src/membership-ledger-migration.js";
import {
	removalIssuer,
	type Phase,
	type Mandate,
} from "../src/membership-reconciliation-intent.js";
import { planReconciliation } from "../src/membership-reconciliation-plan.js";
import {
	createMembershipReconciler,
	enrollmentWitness,
	type ReconcileRequest,
	type ReconcilerHooks,
	type ReconcilerHost,
} from "../src/membership-reconciliation.js";
import { resolveTables } from "../src/tables.js";
import { createScratchCopy } from "./pg-setup.js";
import { onRolebookConnection } from "./sqlite-second-connection.js";

const ledger = { deployment: "rb_deployment", families: "rb_family", bindings: "rb_binding" };
const names = [ledger.deployment, ledger.families, ledger.bindings] as const;
const owner = { type: "user", id: "boss" } as const;
const target = { type: "user", id: "alice" } as const;

// The setup role cannot terminate a contract backend still exiting after pool.end().
export async function dropScratchDatabase(scratch: { drop(): Promise<void> }) {
	const deadline = performance.now() + 5000;
	for (;;) {
		try {
			await scratch.drop();
			return;
		} catch (error) {
			const code = (error as { code?: unknown } | null)?.code;
			if ((code !== "42501" && code !== "55006") || performance.now() >= deadline) throw error;
			await Bun.sleep(25);
			if (performance.now() >= deadline) throw error;
		}
	}
}

export interface FixtureOptions {
	single?: boolean;
	uuidTenant?: string;
	account?: boolean;
	families?: number;
	twoTenants?: boolean;
	eligible?: () => boolean;
	/** Awaited inside every adapter mutation transaction, before its eligibility locks. */
	pause?: (subjects: readonly { type: string; id: string }[]) => Promise<void>;
	beforeResolve?: (q: InspectionQuery) => Promise<void>;
	wait?: (delay: number) => Promise<void>;
	beforeArm?: (q: InspectionQuery) => Promise<void>;
	armDriver?: (q: InspectionQuery) => InspectionQuery;
	/** Arms in place of the fixture, in the same transaction. */
	armWith?: (
		q: InspectionQuery,
		c: ReturnType<typeof captureBinding>,
	) => ReturnType<ReturnType<typeof planReconciliation>["arm"]>;
	/** Called after a failed arming has rolled back, before the database is dropped. */
	refused?: (q: InspectionQuery) => Promise<void>;
	deploymentId?: string;
	epoch?: string;
	otherUser?: string;
	/** Run planning in Wave 2's own transactions on a host connection, approving every hooks object. */
	hosted?: boolean;
	/** Called with each hooks object before execute, when hosted. */
	approve?: (hooks: ReconcilerHooks) => void;
	/** Let members leave every family. */
	allowLeave?: boolean;
}

/** The connections and names of one fixture database; `prepare` migrates and enrolls it. */
function openStore(dialect: Dialect, options: FixtureOptions, url?: string) {
	const postgres = dialect === "postgres";
	const keyType = options.uuidTenant ? "uuid" : "text";
	const defaultTenant = options.uuidTenant ?? "t";
	const deploymentId = options.deploymentId ?? "dep";
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "rbrec-")));
	const filename = join(dir, "main.db");
	const db = postgres ? undefined : new Database(filename);
	const pool = url
		? new pg.Pool({
				connectionString: url,
				options: "-c search_path=rolebook,pg_catalog",
				max: 5,
			})
		: undefined;
	const sql = pool ? createPgExecutor(pool) : undefined;
	const app = postgres ? "app." : "";
	const resource = postgres ? "res." : "";
	const pgq =
		(client: pg.Pool | pg.PoolClient): InspectionQuery =>
		async (text, values) =>
			(await client.query(text, [...values])).rows;
	const raw: InspectionQuery = pool
		? pgq(pool)
		: async (text, values) => {
				if (!db) throw Error();
				const stmt = db.prepare(text);
				try {
					return stmt.all(...values) as Row[];
				} finally {
					stmt.finalize();
				}
			};
	const query = async (text: string, values: string[] = []) => {
		let index = 0;
		return raw(postgres ? text.replaceAll("?", () => `$${++index}`) : text, values);
	};
	const types = Array.from({ length: options.families ?? 1 }, (_, i) =>
		i === 0 ? "item" : `item${i}`,
	);
	const descriptor = (type: string) => ({
		resourceType: type,
		table: postgres ? ["res", `${type}s`] : `${type}s`,
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: `rb_${type}`,
		...(postgres
			? {
					tenantSqlType: keyType,
					resourceSqlType: keyType,
					hierarchyControl: { schema: "ctl", prefix: "ctl" },
				}
			: {}),
		resourceFromRow: (row: Row) => trustedResource({ type, id: String(row.id) }, []),
	});
	const descriptors = Object.fromEntries(types.map((type) => [type, descriptor(type)]));
	const config = {
		deploymentId,
		ledger,
		tenancy: {
			...(options.single
				? { mode: "single", tenantId: "t" }
				: {
						mode: "membership-table",
						membership: {
							table: "member",
							tenant: "tenant",
							subject: "uid",
							tenure: "tenure",
							eligibility: { column: "status", equals: "on" },
						},
					}),
			...(options.account ? { user: { incarnation: "account" } } : {}),
		},
		catalog: {
			resourceTypes: types,
			descriptors,
			...(postgres ? { sharingSchema: "rolebook" } : {}),
		},
	};
	const context = { dialect, tables: resolveTables(postgres ? { schema: "app" } : undefined) };
	const c = captureBinding(config, context);
	const anchor = planDeploymentAnchor(c).compose;
	const tenants = options.twoTenants ? [defaultTenant, "u"] : [defaultTenant];
	const users = ["alice", "boss", options.otherUser ?? "ben"];
	async function close() {
		try {
			db?.close();
			await pool?.end();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
	const offline = async <T>(operation: (q: InspectionQuery) => Promise<T>) => {
		const client = await pool?.connect();
		const q = client ? pgq(client) : raw;
		try {
			await q(postgres ? "BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE" : "BEGIN IMMEDIATE", []);
			const value = await operation(q);
			await q("COMMIT", []);
			return value;
		} catch (error) {
			await q("ROLLBACK", []);
			throw error;
		} finally {
			client?.release();
		}
	};
	const migrate = async () => {
		if (pool)
			await pool.query(
				"CREATE SCHEMA rolebook;CREATE SCHEMA rolebook_membership;CREATE SCHEMA ctl;CREATE SCHEMA app;CREATE SCHEMA res",
			);
		db?.exec(
			"PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;PRAGMA foreign_keys=ON;PRAGMA busy_timeout=0",
		);
		await query(`CREATE TABLE ${app}"user" (id TEXT NOT NULL PRIMARY KEY,account TEXT NOT NULL)`);
		if (!options.single)
			await query(
				`CREATE TABLE ${app}member (tenant ${keyType} NOT NULL,uid TEXT NOT NULL,tenure TEXT NOT NULL,status TEXT NOT NULL,PRIMARY KEY(tenant,uid))`,
			);
		for (const id of users) {
			await query(`INSERT INTO ${app}"user" VALUES (?,?)`, [id, `a-${id}`]);
			if (!options.single)
				for (const t of tenants)
					await query(`INSERT INTO ${app}member VALUES (?,?,?,'on')`, [t, id, `m-${id}`]);
		}
		if (db) await createMembershipLedgerMigrator({ dialect, ledger }).apply(db);
		if (pool)
			await createMembershipLedgerMigrator({ dialect, ledger: { ...ledger, schema: "app" } }).apply(
				pool as unknown as BindingPgPool,
			);
		for (const type of types) {
			await query(
				`CREATE TABLE ${resource}${type}s (tenant_id ${keyType} NOT NULL,id ${keyType} NOT NULL,version TEXT NOT NULL,PRIMARY KEY(tenant_id,id))`,
			);
			if (db)
				await onRolebookConnection(db, (executor) =>
					applyResourceSharingMigrations(executor, descriptors[type] as never),
				);
			if (sql)
				await applyPostgresMigrations(
					sql,
					createResourceSharingMigrations(descriptors[type] as never),
					{ attempts: 1 },
				);
		}
	};
	const enroll = async (q: InspectionQuery) => {
		const oids: string[] = [];
		if (postgres)
			for (const name of names) {
				await q(`LOCK TABLE ONLY app.${name} IN SHARE ROW EXCLUSIVE MODE`, []);
				await q(`LOCK TABLE ONLY app.${name} IN ACCESS SHARE MODE`, []);
				oids.push(String((await q(`SELECT 'app.${name}'::regclass::oid::text AS id`, []))[0]?.id));
			}
		await q(
			`INSERT INTO ${app}rb_deployment VALUES (${postgres ? "$1,'enrolled',$2,$3" : "?,'enrolled',?,?"})`,
			[deploymentId, c.expectedSource, c.expectedCatalog],
		);
		if (postgres) {
			const ids = oids as [string, string, string];
			await anchor.bindPostgres(q, ids, ids, ids);
		} else await anchor.bindSqlite(q, names);
		for (const f of c.catalog.families)
			await q(
				`INSERT INTO ${app}rb_family VALUES (${postgres ? "$1,$2,$3" : "?,?,?"},'enrolled')`,
				[deploymentId, f.family, f.expectedStorage],
			);
		for (const t of tenants)
			for (const id of users) {
				await q(
					`INSERT INTO ${app}rb_binding VALUES (${postgres ? "$1,$2,'user',$3,$4,1,'active',NULLIF($5,''),NULLIF($6,'')" : "?,?,'user',?,?,1,'active',NULLIF(?,''),NULLIF(?,'')"})`,
					[
						deploymentId,
						t,
						id,
						c.source.mode,
						options.single ? "" : `m-${id}`,
						options.account ? `a-${id}` : "",
					],
				);
			}
	};
	const prepare = async () => {
		await migrate();
		await offline(enroll);
	};
	return {
		postgres,
		defaultTenant,
		deploymentId,
		filename,
		db,
		pool,
		sql,
		app,
		resource,
		raw,
		query,
		types,
		descriptors,
		config,
		context,
		c,
		tenants,
		users,
		offline,
		migrate,
		prepare,
		close,
	};
}

/**
 * A copy of the migrated or enrolled PostgreSQL database for these options. The copy keeps every
 * relation OID that the anchor binds, but is not armed: the seal binds the database it was made in.
 */
function copyOf(state: "migrate" | "prepare", options: FixtureOptions) {
	const { single, uuidTenant, account, families, twoTenants, deploymentId, otherUser } = options;
	return createScratchCopy(
		`rbrec_${crypto.randomUUID().replaceAll("-", "")}`,
		JSON.stringify({
			state,
			single,
			uuidTenant,
			account,
			families,
			twoTenants,
			deploymentId,
			otherUser,
		}),
		async (url) => {
			const store = openStore("postgres", options, url);
			try {
				await store[state]();
			} finally {
				await store.close();
			}
		},
	);
}

/** A migrated database with source rows and an empty ledger, ready for atomic activation. */
export async function activationFixture(dialect: Dialect, options: FixtureOptions = {}) {
	const scratch = dialect === "postgres" ? await copyOf("migrate", options) : undefined;
	const store = openStore(dialect, options, scratch?.url);
	const close = async () => {
		try {
			await store.close();
		} finally {
			if (scratch) await dropScratchDatabase(scratch);
		}
	};
	try {
		if (!scratch) await store.migrate();
	} catch (error) {
		await close();
		throw error;
	}
	const { context } = store;
	const config = store.config as BindingVerifierOptions;
	return {
		...store,
		config,
		close,
		url: scratch?.url,
		verifier: () => createMembershipBindingVerifier(config, context),
	};
}

export type Fixture = Awaited<ReturnType<typeof fixture>>;
export async function fixture(dialect: Dialect = "sqlite", options: FixtureOptions = {}) {
	const scratch = dialect === "postgres" ? await copyOf("prepare", options) : undefined;
	const store = openStore(dialect, options, scratch?.url);
	const { postgres, defaultTenant, deploymentId, filename, db, pool, sql, app, resource } = store;
	const { raw, query, types, descriptors, c, tenants, users, offline } = store;
	const epoch = options.epoch ?? "epoch";
	const rec = postgres ? "rolebook_reconciliation.rblm_rec_" : "main.rblm_rec_";
	const arm = planReconciliation(c, epoch, { bareUser: false });
	let worker: ReturnType<typeof createBunSqliteQueryExecutor> | undefined;
	let hostDb: Database | undefined;
	async function close() {
		try {
			await worker?.close();
			hostDb?.close();
		} finally {
			await store.close();
			if (scratch) await dropScratchDatabase(scratch);
		}
	}
	try {
		if (!scratch) await store.prepare();
		const pinned = enrollmentWitness(
			c,
			tenants.flatMap((tenant_id) =>
				users.map((subject_id) => ({
					tenant_id,
					subject_id,
					tenure: options.single ? null : `m-${subject_id}`,
					account: options.account ? `a-${subject_id}` : null,
				})),
			),
		);
		const seal = await offline(async (q) => {
			await options.beforeArm?.(q);
			const driver = options.armDriver?.(q) ?? q;
			return options.armWith?.(driver, c) ?? arm.arm(driver, pinned);
		}).catch(async (error: unknown) => {
			await options.refused?.(raw);
			throw error;
		});
		if (db) worker = createBunSqliteQueryExecutor({ filename, maxConnections: 1 });
		const executor = sql ?? worker;
		if (!executor) throw Error();
		const adapters = new Map<
			string,
			| ReturnType<typeof createSqliteSharingAdapter>
			| ReturnType<typeof createPostgresSharingAdapter>
		>();
		const resources: Record<
			string,
			SharingResourceConfigurations<string, `${string}:${string}`>[string]
		> = {};
		const policyResources: Record<string, { actions: string[] }> = {};
		const roles: Record<
			string,
			{ scope: string; rules: { effect: "allow"; permission: `${string}:${string}` }[] }
		> = {};
		for (const type of types) {
			const config = {
				resource: descriptors[type] as never,
				async lockEligibleSubjects(input: {
					tenantId: string;
					subjects: readonly { type: string; id: string }[];
					executor: { query(text: string, values: string[]): Promise<{ rows: readonly Row[] }> };
				}) {
					await options.pause?.(input.subjects);
					if (options.eligible && !options.eligible()) return false;
					for (const subject of input.subjects) {
						if (subject.type !== "user") return false;
						const result = await input.executor.query(
							`SELECT subject_id FROM ${app}rb_binding WHERE tenant_id=${postgres ? "$1" : "?"} AND subject_id=${postgres ? "$2" : "?"} AND state='active'`,
							[input.tenantId, subject.id],
						);
						if (result.rows.length !== 1) return false;
					}
					return true;
				},
			};
			if (!worker && !sql) throw Error();
			const adapter = sql
				? createPostgresSharingAdapter({ ...config, executor: sql })
				: createSqliteSharingAdapter({
						...config,
						executor: worker as ReturnType<typeof createBunSqliteQueryExecutor>,
						...(options.wait ? { busyRetry: { wait: options.wait } } : {}),
					});
			adapters.set(type, adapter);
			const actions = ["read", "members", "invitations", "ownership"];
			policyResources[type] = { actions };
			roles[`${type}_owner`] = {
				scope: type,
				rules: actions.map((action) => ({
					effect: "allow",
					permission: `${type}:${action}` as const,
				})),
			};
			if (types.length < 64)
				roles[`${type}_manager`] = {
					scope: type,
					rules: ["read", "members", "invitations"].map((action) => ({
						effect: "allow",
						permission: `${type}:${action}` as const,
					})),
				};
			roles[`${type}_viewer`] = {
				scope: type,
				rules: [{ effect: "allow", permission: `${type}:read` }],
			};
			resources[type] = {
				memberRoles: {
					viewer: `${type}_viewer`,
					...(types.length < 64 ? { manager: `${type}_manager` } : {}),
				},
				ownershipRole: `${type}_owner`,
				...(options.allowLeave ? { allowLeave: true } : {}),
				actions: Object.fromEntries(
					actions.map((action) => [action, `${type}:${action}` as const]),
				),
				management: {
					members: `${type}:members`,
					invitations: `${type}:invitations`,
					ownership: `${type}:ownership`,
				},
				adapter: adapter as SharingAdapter,
			};
		}
		const sharing = createSharing({
			definition: defineSharing({
				policy: definePolicy({ resources: policyResources, roles }),
				resources,
			}),
			identity: {
				async resolvePrincipal(input) {
					await options.beforeResolve?.(raw);
					return {
						eligible: true,
						subject: input.subject,
						tenantScope: { type: "workspace", id: input.tenantId },
						assignments: [],
					};
				},
				async matchesInvitationRecipient({ principal, recipient }) {
					return (
						recipient.type === "subject" &&
						recipient.subject.type === "user" &&
						principal.subject.type === "user" &&
						principal.subject.id === recipient.subject.id
					);
				},
			},
			invitationTokens: createHmacInvitationTokens(
				"rbk1_nnp4djeOc3My1vODidzdtgClbzPdLw1rj9vAlrAg7PE1GnqQb",
			),
		});
		const issuer = removalIssuer(deploymentId, epoch);
		const approved: ReconcilerHooks[] = [];
		const openHost = () => {
			const database = new Database(filename);
			database.exec(
				"PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;PRAGMA foreign_keys=ON;PRAGMA busy_timeout=0",
			);
			return database;
		};
		if (options.hosted && !pool) hostDb = openHost();
		const host: ReconcilerHost | undefined = options.hosted
			? {
					approve(hooks) {
						approved.push(hooks);
						options.approve?.(hooks);
					},
					connection: (pool ?? hostDb) as ReconcilerHost["connection"],
				}
			: undefined;
		const gate = createMembershipReconciler(c, seal, issuer, sharing, executor, host);
		const request = (phase: Phase, extra: Partial<Mandate> = {}): ReconcileRequest => {
			const mandate: Mandate = {
				tenantId: defaultTenant,
				subjectId: "alice",
				operationId: "op",
				expectedGeneration: 1n,
				intent: "remove",
				nextM: null,
				nextU: null,
				phase,
				actor: "boss",
				actorGeneration: 1n,
				oldM: options.single ? null : "m-alice",
				oldU: options.account ? "a-alice" : null,
				permanent: true,
				proof: "event",
				sessionsInvalidated: true,
				...extra,
			};
			const { tenantId, subjectId, operationId, expectedGeneration, intent } = mandate;
			return Object.freeze({
				tenantId,
				subjectId,
				operationId,
				expectedGeneration,
				intent,
				nextM: mandate.nextM,
				nextU: mandate.nextU,
				authority: issuer.issue(mandate),
			});
		};
		const initialize = async (
			id = "r",
			type = "item",
			tenantId = defaultTenant,
			actor = owner.id as string,
		) => {
			await query(`INSERT INTO ${resource}${type}s(tenant_id,id,version) VALUES (?,?,'v1')`, [
				tenantId,
				id,
			]);
			const principal = { type: "user", id: actor } as const;
			expect(
				await adapters.get(type)?.initializeResource({
					tenantId,
					resourceId: id,
					owner: principal,
					actor: principal,
					occurredAt: new Date(),
				}),
			).toBe("applied");
		};
		const seed = async (
			kind: "grantRole" | "issueInvitation",
			id = "r",
			type = "item",
			tenantId = defaultTenant,
			asIssuer = false,
			role = "viewer",
		) => {
			const key = `seed-${kind}-${id}-${asIssuer}`;
			const who = asIssuer ? target : owner;
			const recipient = asIssuer ? { type: "user", id: "ben" } : target;
			const tenant = sharing.forTenant({ tenantId, actor: who });
			const base = { resource: { type, id }, role, idempotencyKey: key };
			const answer = await tenant.execute(
				kind === "grantRole"
					? { ...base, kind, subject: recipient }
					: {
							...base,
							kind,
							recipient: { type: "subject", subject: recipient },
							expiresAt: new Date(Date.now() + 360000),
						},
			);
			expect(answer).toMatchObject({ ok: true, code: "APPLIED" });
			// Independently model the original issuing transaction's companion records for Wave 2.
			const prefix = `rb_${type}_rolebook_`;
			const event = (
				await query(`SELECT * FROM ${prefix}audit WHERE tenant_id=? AND idempotency_key=?`, [
					tenantId,
					key,
				])
			)[0];
			const receipt = (
				await query(`SELECT * FROM ${prefix}idempotency WHERE tenant_id=? AND idempotency_key=?`, [
					tenantId,
					key,
				])
			)[0];
			if (!event || !receipt) throw Error("missing fixture evidence");
			await query(
				`INSERT INTO ${rec}action VALUES (?,?,?,'mutation',?,'seed',?,?,1,?,1,?,'v1',0,?,?,'committed',?,?,?)`,
				[
					tenantId,
					type,
					id,
					key,
					String(receipt.idempotency_fingerprint),
					who.id,
					recipient.id,
					String(event.incarnation_id),
					kind,
					recipient.id,
					String(receipt.resulting_sharing_revision),
					String(event.event_id),
					String(receipt.idempotency_fingerprint),
				],
			);
			if (kind === "issueInvitation")
				await query(`INSERT INTO ${rec}invitation VALUES (?,?,?,?,?,?,1,?,1,?,NULL)`, [
					tenantId,
					type,
					id,
					String(event.incarnation_id),
					String(event.invitation_id),
					who.id,
					recipient.id,
					key,
				]);
			return answer.ok ? answer.invitation?.token : undefined;
		};
		return {
			gate,
			issuer,
			request,
			query,
			raw,
			close,
			db,
			pool,
			seal,
			c,
			executor,
			sharing,
			arm,
			pinned,
			offline,
			initialize,
			seed,
			rec,
			app,
			adapters,
			host,
			hostDb,
			approved,
			filename,
			openHost,
			deploymentId,
			epoch,
		};
	} catch (error) {
		await close();
		throw error;
	}
}
