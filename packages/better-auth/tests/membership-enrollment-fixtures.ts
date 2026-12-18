import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyResourceSharingMigrations } from "@rolebook/sharing-sqlite";
import { captureBinding } from "../src/membership-binding-config.js";
import {
	createMembershipBindingVerifier,
	type BindingVerifierOptions,
} from "../src/membership-binding.js";
import { planEnrollment } from "../src/membership-enrollment-plan.js";
import { createMembershipEnroller, type EnrollmentRefusal } from "../src/membership-enrollment.js";
import { resolveTables } from "../src/tables.js";
import { onRolebookConnection } from "./sqlite-second-connection.js";

export const ledger = {
	deployment: "rb_deployment",
	families: "rb_family",
	bindings: "rb_binding",
};
export const single = { mode: "single", tenantId: "workspace" };
export const membership = {
	mode: "membership-table",
	user: { incarnation: "account", eligibility: { column: "disabled", equals: false } },
	membership: {
		table: "member",
		tenant: "org",
		subject: "uid",
		tenure: "tenure",
		eligibility: { column: "status", equals: "" },
	},
};
export const sqlite = { dialect: "sqlite" as const, tables: resolveTables(undefined) };
export const postgres = { dialect: "postgres" as const, tables: resolveTables({ schema: "app" }) };
export const created = { enrolled: true, status: "created" } as const;
export const replay = { enrolled: true, status: "already_enrolled" } as const;
export const denied = (reason: EnrollmentRefusal) => ({ enrolled: false, reason }) as const;
export function options(
	pg = false,
	tenancy: unknown = membership,
	count = 1,
	uuid = false,
): BindingVerifierOptions {
	const resourceTypes = Array.from({ length: count }, (_, i) => `f${String(i).padStart(2, "0")}`);
	const descriptors = Object.fromEntries(
		resourceTypes.map((resourceType) => [
			resourceType,
			{
				resourceType,
				table: pg ? ["res", `${resourceType}s`] : `${resourceType}s`,
				tenantColumn: "tenant_id",
				idColumn: "id",
				resourceVersionColumn: "version",
				sharingTablePrefix: `rb_${resourceType}`,
				resourceFromRow() {
					throw Error("unexpected resource callback");
				},
				...(pg
					? {
							tenantSqlType: uuid ? ("uuid" as const) : ("text" as const),
							resourceSqlType: "text" as const,
							hierarchyControl: { schema: "ctl", prefix: "ctl" },
						}
					: {}),
			},
		]),
	);
	return {
		deploymentId: "dep",
		ledger: { ...ledger },
		tenancy,
		catalog: { resourceTypes, descriptors, ...(pg ? { sharingSchema: "rolebook" } : {}) },
	};
}

export const fileSettings =
	"PRAGMA busy_timeout=0; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL";
export function sources(pg: boolean, table: boolean, uuid = false) {
	const prefix = pg ? "app." : "";
	return `CREATE TABLE ${prefix}"user"(id TEXT NOT NULL PRIMARY KEY,account TEXT,disabled ${pg ? "boolean" : "INTEGER"});
 ${table ? `CREATE TABLE ${prefix}member(org ${uuid ? "uuid" : "TEXT"} NOT NULL,uid TEXT NOT NULL,tenure TEXT,status TEXT,UNIQUE(uid,org))` : ""}`;
}

export async function sqliteWorld(
	tenancy: unknown = membership,
	count = 1,
	safeIntegers = false,
	encoding = "UTF-8",
) {
	const dir = mkdtempSync(join(tmpdir(), "rb-enrollment-"));
	const path = join(dir, "main.db");
	const db = new Database(path, { safeIntegers });
	const config = options(false, tenancy, count);
	db.exec(
		`PRAGMA encoding='${encoding}';${fileSettings};${sources(false, tenancy === membership)}`,
	);
	for (const d of Object.values(config.catalog.descriptors)) {
		db.exec(
			`CREATE TABLE "${d.table}"(tenant_id TEXT NOT NULL,id TEXT NOT NULL,version INTEGER NOT NULL,PRIMARY KEY(tenant_id,id))`,
		);
		await onRolebookConnection(db, (executor) =>
			applyResourceSharingMigrations(executor, d as never),
		);
	}
	const observer = new Database(path);
	const owner = createMembershipEnroller(config, sqlite);
	return {
		db,
		observer,
		config,
		owner,
		path,
		close() {
			observer.close();
			db.close();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}
export function versions(db: Database) {
	return [db.query("PRAGMA data_version").get(), db.query("PRAGMA schema_version").get()];
}

export const MiB = 1024 * 1024;
export function responseMeter() {
	const stats = { max: 0, scans: 0, facts: 0 };
	return {
		stats,
		measure(sql: string, rows: readonly unknown[]) {
			let bytes = 0;
			for (const row of rows)
				for (const value of Object.values(row as Record<string, unknown>))
					if (value !== null) bytes += typeof value === "string" ? Buffer.byteLength(value) : 1;
			stats.max = Math.max(stats.max, bytes);
			if (sql.includes("AS u_eligible_long")) stats.scans++;
			if (sql.includes("AS rb_source_0")) stats.facts++;
		},
	};
}

// Real descriptors are small and uniform. Widen just one storage value so the
// worst-case comparison page shrinks while the actual facts header still fits.
export function wideFamilies(config: BindingVerifierOptions, pg: boolean) {
	const context = pg ? postgres : sqlite;
	const c = captureBinding(config, context);
	const families = c.catalog.families.map((f, i) =>
		i ? f : { ...f, expectedStorage: f.expectedStorage + " ".repeat((pg ? 16 : 1) * MiB) },
	);
	return planEnrollment({ ...c, catalog: { ...c.catalog, families } }, () =>
		createMembershipBindingVerifier(config, context),
	);
}
