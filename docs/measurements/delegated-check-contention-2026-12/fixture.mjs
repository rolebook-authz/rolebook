import { Database } from "bun:sqlite";
import { createRequire } from "node:module";
import { definePolicy, trustedResource } from "../../../dist/index.js";
import {
	createPgExecutor,
	createPostgresDelegationStore,
	withSerializableRetry,
	createPostgresDelegationMigrations,
	applyPostgresMigrations,
} from "../../../packages/sharing-postgres/dist/index.js";
import { createBunSqliteExecutor } from "../../../packages/sharing-sqlite/dist/bun.js";
import {
	createSqliteDelegationStore,
	withImmediateRetry,
	applySqliteDelegationMigrations,
} from "../../../packages/sharing-sqlite/dist/index.js";
import {
	checkDelegated,
	createDelegationGrantModel,
	createDelegationGrantService,
	createDelegationFactRegistry,
} from "../../../packages/sharing/dist/index.js";

const { Pool } = createRequire(
	new URL("../../../packages/sharing-postgres/package.json", import.meta.url),
)("pg");
const ref = { type: "document", id: "d1" };
const subject = { type: "user", id: "alice" };
const agent = { type: "agent", id: "worker" };
const policy = definePolicy({
	resources: { document: { actions: ["read"] } },
	roles: {
		reader: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
	},
});
const service = createDelegationGrantService({
	model: createDelegationGrantModel({
		delegableOperations: [{ profile: "check", permission: "document:read" }],
	}),
	registry: createDelegationFactRegistry({ version: "1", entries: [] }),
	receivingAudience: "docs",
});
const resource = trustedResource(ref, [], {});
const eligible = async () => true;
const resolveAnchor = async (r) =>
	r.type === ref.type && r.id === ref.id ? { incarnationId: "v1" } : undefined;
const tuple = { permission: "document:read", resource: ref, incarnationId: "v1", ancestry: [] };
const loadPartyBinding = async (party) => ({
	subject: party,
	assignments:
		party.id === subject.id
			? [{ subject, role: "reader", scope: { resource: ref, appliesTo: "self" } }]
			: [],
});

export function connection({ backend, path, schema }) {
	const pg = backend === "postgres";
	const options = { tablePrefix: "dg", schema };
	const pool = pg
		? new Pool({
				connectionString: process.env.ROLEBOOK_POSTGRES_TEST_URL,
				max: 1,
				application_name: schema,
			})
		: undefined;
	const db = pg ? undefined : new Database(path);
	db?.run("PRAGMA busy_timeout = 0");
	const executor = pg ? createPgExecutor(pool) : createBunSqliteExecutor(db);
	const store = pg ? createPostgresDelegationStore(options) : createSqliteDelegationStore(options);
	const retry = pg ? withSerializableRetry : withImmediateRetry;
	return {
		async init() {
			if (pg) {
				await pool.query(`CREATE SCHEMA ${schema}`);
				await applyPostgresMigrations(executor, createPostgresDelegationMigrations(options));
				return (await pool.query("SHOW server_version")).rows[0].server_version;
			}
			db.run("PRAGMA journal_mode = WAL");
			await applySqliteDelegationMigrations(executor, options);
			return db.query("SELECT sqlite_version() AS version").get().version;
		},
		async sampleLocks() {
			const { rows } = await pool.query(
				`SELECT max(extract(epoch from (clock_timestamp() - l.waitstart))*1000) AS ms
 FROM pg_catalog.pg_locks l JOIN pg_catalog.pg_stat_activity a USING(pid)
 WHERE a.application_name = $1 AND NOT l.granted`,
				[schema],
			);
			return Number(rows[0].ms);
		},
		async cleanup() {
			if (pg) await pool.query(`DROP SCHEMA ${schema} CASCADE`);
		},
		async close() {
			if (pg) await pool.end();
			else db.close();
		},
		async run(kind, id) {
			const started = performance.now();
			const errors = [];
			let acquired;
			const measured = {
				query: executor.query.bind(executor),
				async transaction(options, callback) {
					try {
						return await executor.transaction(options, callback);
					} catch (error) {
						errors.push(error.code);
						throw error;
					}
				},
			};
			const result = await retry(
				measured,
				async (tx) => {
					acquired = performance.now();
					const session = await store.grantSession(tx);
					const direct = {
						session,
						tenantId: "tenant",
						trustedActor: subject,
						dispatch: { mode: "direct" },
					};
					if (kind === "issue") {
						const now = await session.sealInstant();
						return service.issueRoot({
							...direct,
							policy,
							eligible,
							resolveAnchor,
							request: {
								delegate: agent,
								audience: "docs",
								maxOnwardHops: 1,
								bounds: {
									operations: [
										{
											profile: "check",
											permission: "document:read",
											fields: { resourceWide: true, exact: [] },
										},
									],
									modes: ["check"],
									anchors: [{ resource: ref, incarnationId: "v1", appliesTo: "self" }],
									notBefore: now - 1,
									expiresAt: now + 3600000,
								},
							},
						});
					}
					if (kind === "narrow")
						return service.narrow({
							...direct,
							grantId: id,
							policy,
							expectedRevision: 1,
							request: { maxOnwardHops: 0 },
						});
					if (kind === "revoke") return service.revoke({ ...direct, grantId: id });
					return checkDelegated({
						...direct,
						service,
						trustedActor: agent,
						dispatch: {
							mode: "delegated",
							actor: agent,
							representedSubject: subject,
							grantId: id,
							audience: "docs",
						},
						policy,
						eligible,
						resolveAnchor,
						resource,
						tuple,
						loadPartyBinding,
					});
				},
				{ attempts: pg ? 10 : 100, backoffMs: (n) => Math.min(16, 2 * n) },
			);
			if (kind === "check" ? !["REFUSED", "ALLOWED"].includes(result.code) : !result.ok)
				throw new Error(JSON.stringify(result));
			if (errors.some((code) => code !== (pg ? "40001" : "SQLITE_BUSY")))
				throw new Error(JSON.stringify(errors));
			return {
				id: result.grant?.id,
				code: result.code,
				retries: errors.length,
				latency: performance.now() - started,
				admission: acquired - started,
			};
		},
	};
}
