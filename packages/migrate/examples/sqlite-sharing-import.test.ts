import { expect, test } from "bun:test";
import { trustedResource } from "@rolebook/core";
import {
	policyDigestOf,
	type FalseAllowAcknowledgment,
	type SharingImportSource,
} from "@rolebook/migrate";
import { createBunSqliteExecutor } from "../../sharing-sqlite/dist/bun.js";
import {
	applyResourceSharingMigrations,
	createSqliteSharingAdapter,
} from "../../sharing-sqlite/dist/index.js";
import {
	createHmacInvitationTokens,
	generateInvitationTokenKey,
	type TenantIdentityAdapter,
} from "../../sharing/dist/index.js";
import { reviewSharingImport, sharingImportApplication } from "./sqlite-sharing-import.js";

const read = { effect: "allow", permission: "document:read" } as const,
	deny = { effect: "deny", permission: "document:edit" } as const;
const policy = {
	version: "one",
	resources: { tenant: { actions: ["import"] }, document: { actions: ["read", "edit"] } },
	roles: {
		owner: { scope: "document", rules: [read, { effect: "allow", permission: "document:edit" }] },
		reader: { scope: "document", rules: [read, deny] },
		importer: { scope: "tenant", rules: [{ effect: "allow", permission: "tenant:import" }] },
	},
} as const;
const configuration = {
	tenantId: "org",
	resourceType: "document",
	memberRoles: { reader: "reader" },
	ownershipRole: "owner",
	groupSubjectTypes: ["team"],
	inheritingTypes: [],
	governedTypes: [],
	configurationDigest: "a".repeat(64),
	configurationGeneration: "1",
	policyVersion: "one",
	policyDigest: policyDigestOf(policy),
	customRoleRevisions: {},
	restoreEpoch: "first",
	policy,
};
const subject = (id: string) => ({ type: "user", id });

test("a shadow binding counts only the sampled person on a resource with 256 readers", () => {
	const resource = { tenantId: "org", resourceId: "book" };
	const source: SharingImportSource = {
		importId: "books",
		target: { ...configuration, priorMemberships: [], incarnations: {}, unrelatedAssignments: [] },
		missingExpiry: "permanent",
		roleMap: { restricted: { label: "reader", rules: [read, deny] } },
		owners: [{ ...resource, owner: subject("owner"), eligible: true }],
		rows: Array.from({ length: 256 }, (_, i) => ({
			...resource,
			subject: subject(`reader${i}`),
			role: "restricted",
		})),
	};
	const cases = ["owner", "reader255"].map((id) => ({
		resourceId: "book",
		permission: "document:read",
		subject: subject(id),
		legacy: "allow" as const,
	}));
	const { cutover } = reviewSharingImport(source, cases, "2027-01-01T00:00:00.000Z", []);
	expect(cutover.ready).toBe(true);
});

test("an acknowledgment applies only to the same plan, ordered observations and review time", () => {
	const resource = { tenantId: "org", resourceId: "book" };
	const source: SharingImportSource = {
		importId: "books",
		target: { ...configuration, priorMemberships: [], incarnations: {}, unrelatedAssignments: [] },
		missingExpiry: "permanent",
		roleMap: { restricted: { label: "reader", rules: [read, deny] } },
		owners: [{ ...resource, owner: subject("owner"), eligible: true }],
		rows: [{ ...resource, subject: subject("reader"), role: "restricted" }],
	};
	const owner = {
		resourceId: "book",
		permission: "document:read",
		subject: subject("owner"),
		legacy: "deny",
	} as const;
	const member = { ...owner, subject: subject("reader") };
	const allowed = { ...owner, permission: "document:edit", legacy: "allow" } as const;
	const outsider = { ...owner, subject: subject("outsider") };
	const matrix = [owner, allowed, outsider];
	const at = "2027-01-01T00:00:00.000Z";
	const { report } = reviewSharingImport(source, matrix, at, []);
	expect(report.samples).toMatchObject([
		{ sampleId: 1, subject: owner.subject, bucket: "false_allow" },
	]);
	const approvals = [{ runId: report.runId, policyDigest: report.policyDigest, sampleId: 1 }];
	expect(reviewSharingImport(source, matrix, at, approvals).cutover.ready).toBe(true);
	for (const changed of [
		reviewSharingImport(source, [member, allowed, outsider], at, approvals),
		reviewSharingImport(source, [owner, outsider, allowed], at, approvals),
		reviewSharingImport(source, [owner, { ...allowed, legacy: "deny" }, outsider], at, approvals),
		reviewSharingImport(source, matrix, "2027-01-01T00:00:00.001Z", approvals),
		reviewSharingImport({ ...source, importId: "other" }, matrix, at, approvals),
	]) {
		expect(changed.report.samples[0]?.sampleId).toBe(1);
		expect(changed.report.runId).not.toBe(report.runId);
		expect(changed.cutover).toEqual({ ready: false, blockers: ["false_allow_unexplained"] });
	}
});

test("review legacy decisions, import as the operator, replay, and approve a deny-lifting rollback", async () => {
	// Rolebook's executor is the only user of its connection: the application's tables and rows
	// go through it too.
	const executor = createBunSqliteExecutor(":memory:");
	for (const statement of [
		"CREATE TABLE document(tenant TEXT NOT NULL,id TEXT NOT NULL,version TEXT NOT NULL,PRIMARY KEY(tenant,id))",
		"CREATE TABLE import_authority(tenant TEXT PRIMARY KEY,configuration TEXT,assignments TEXT,approved_plan TEXT,approved_rollback TEXT)",
		"CREATE TABLE import_operator(tenant TEXT,subject_type TEXT,subject_id TEXT,role TEXT)",
		"CREATE TABLE directory(tenant TEXT,id TEXT,PRIMARY KEY(tenant,id))",
		"CREATE TABLE legacy(tenant TEXT,doc TEXT,user TEXT,role TEXT)",
		"CREATE TABLE reviewed_owner(tenant TEXT,doc TEXT,user TEXT)",
		"INSERT INTO document VALUES ('org','book','1'),('org','other','1')",
		"INSERT INTO directory VALUES ('org','operator'),('org','owner'),('org','reader')",
		"INSERT INTO reviewed_owner VALUES ('org','book','owner'),('org','other','owner')",
		"INSERT INTO legacy VALUES ('org','book','reader','restricted')",
		"INSERT INTO import_operator VALUES ('org','user','operator','importer')",
	])
		await executor.query(statement);
	const rows = async <T>(sql: string, values: readonly (string | number)[] = []) =>
		(await executor.query(sql, values)).rows as T[];
	const descriptor = {
		resourceType: "document",
		table: "document",
		tenantColumn: "tenant",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "doc",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "document", id: String(row.id) }, []),
	};
	await applyResourceSharingMigrations(executor, descriptor);
	const adapter = createSqliteSharingAdapter({
		executor,
		resource: descriptor,
		groupSubjectTypes: configuration.groupSubjectTypes,
		async lockEligibleSubjects({ executor: tx, tenantId, subjects }) {
			for (const s of subjects)
				if (
					s.type !== "user" ||
					!(await tx.query("SELECT 1 FROM directory WHERE tenant=? AND id=?", [tenantId, s.id]))
						.rows.length
				)
					return false;
			return true;
		},
	});

	const source: SharingImportSource = {
		importId: "books",
		target: { ...configuration, priorMemberships: [], incarnations: {}, unrelatedAssignments: [] },
		missingExpiry: "permanent",
		roleMap: { restricted: { label: "reader", rules: [read, deny] } },
		rows: (
			await rows<{ doc: string; user: string; role: string }>(
				"SELECT doc,user,role FROM legacy WHERE tenant=?",
				["org"],
			)
		).map((r) => ({ tenantId: "org", resourceId: r.doc, subject: subject(r.user), role: r.role })),
		owners: (
			await rows<{ doc: string; user: string; eligible: number }>(
				"SELECT o.doc,o.user,EXISTS(SELECT 1 FROM directory d WHERE d.tenant=o.tenant AND d.id=o.user) AS eligible FROM reviewed_owner o WHERE o.tenant=?",
				["org"],
			)
		).map((r) => ({
			tenantId: "org",
			resourceId: r.doc,
			owner: subject(r.user),
			eligible: r.eligible === 1,
		})),
	};
	const matrix = (
		[
			["reader", "read", "allow"],
			["reader", "edit", "deny"],
			["owner", "read", "deny"],
			["outsider", "read", "deny"],
		] as const
	).map(([user, action, legacy]) => ({
		subject: subject(user),
		permission: `document:${action}`,
		legacy: legacy as "allow" | "deny",
		resourceId: "book",
	}));
	const at = new Date().toISOString();
	const first = reviewSharingImport(source, matrix, at, []);
	expect(first.cutover.ready).toBe(false);
	const sample = first.report.samples.find((s) => s.bucket === "false_allow");
	if (!sample) throw Error("Expected an owner false allow");
	expect(sample.subject).toEqual(subject("owner"));
	const approvals: FalseAllowAcknowledgment[] = [
		{
			runId: first.report.runId,
			policyDigest: first.report.policyDigest,
			sampleId: sample.sampleId,
		},
	];
	const review = reviewSharingImport(source, matrix, at, approvals);
	await rows("INSERT INTO import_authority VALUES(?,?,?,?,'')", [
		"org",
		JSON.stringify(configuration),
		"[]",
		review.plan.planDigest,
	]);
	const identity: TenantIdentityAdapter = {
		async resolvePrincipal({ subject, tenantId }) {
			return {
				subject,
				tenantScope: { type: "tenant", id: tenantId },
				eligible:
					subject.type === "user" &&
					(await rows("SELECT 1 FROM directory WHERE tenant=? AND id=?", [tenantId, subject.id]))
						.length > 0,
				assignments: [],
			};
		},
		async matchesInvitationRecipient() {
			return false;
		},
	};
	const tokens = createHmacInvitationTokens(generateInvitationTokenKey());
	const app = sharingImportApplication(
		configuration,
		identity,
		tokens,
		adapter,
		review,
		subject("operator"),
	);
	const applied = await app.apply(0);
	expect(applied.replayed).toBe(false);
	const changed = reviewSharingImport(
		{
			...source,
			owners: source.owners.map((o) =>
				o.resourceId === "other" ? { ...o, owner: subject("reader") } : o,
			),
		},
		matrix.filter((c) => c.subject.id !== "owner"),
		at,
		[],
	);
	await rows("UPDATE import_authority SET approved_plan=?", [changed.plan.planDigest]);
	const conflicting = sharingImportApplication(
		configuration,
		identity,
		tokens,
		adapter,
		changed,
		subject("operator"),
	);
	await expect(conflicting.apply(1)).rejects.toThrow("CONFLICT");
	await rows("UPDATE import_authority SET approved_plan=?", [review.plan.planDigest]);
	expect((await app.apply(1)).replayed).toBe(false);
	expect((await app.apply(1)).replayed).toBe(true);
	const history = await app.sharing
		.forTenant({ tenantId: "org", actor: subject("owner") })
		.auditHistory({ resource: { type: "document", id: "book" }, limit: 10 });

	if (!history.ok) throw Error("Expected audit history");
	expect(history.page.events).toHaveLength(2);
	for (const event of history.page.events)
		expect(event).toMatchObject({
			source: "import",
			planDigest: review.plan.planDigest,
			actor: subject("operator"),
		});

	expect((await app.apply(0)).replayed).toBe(true);
	expect((await rows("SELECT source,actor_id,plan_digest FROM doc_rolebook_audit"))[0]).toEqual({
		source: "import",
		actor_id: "operator",
		plan_digest: review.plan.planDigest,
	});
	const unrelated = [
		{
			resourceId: "book",
			subject: subject("reader"),
			rules: [{ effect: "allow", permission: "document:edit" } as const],
			expiresAt: null,
		},
	];
	await rows("UPDATE import_authority SET assignments=?", [JSON.stringify(unrelated)]);
	const [current] = await rows<{ revision: string; incarnation: string }>(
		"SELECT CAST(rolebook_sharing_revision AS TEXT) revision,incarnation_id incarnation FROM document d JOIN doc_rolebook_owner o ON d.id=o.resource_id AND d.tenant=o.tenant_id WHERE d.id='book'",
	);
	if (!current) throw Error("Missing imported owner");
	const preview = app.previewRollback(0, applied.commit, {
		...current,
		restoreEpoch: "first",
		reviewedAt: new Date().toISOString(),
		unrelatedAssignments: unrelated,
	});
	if (!preview.ok) throw Error("Expected rollback preview");
	expect(preview.plan.body.denyLifting).toEqual(["document:edit"]);
	await rows("UPDATE import_authority SET approved_rollback=?", [preview.plan.rollbackDigest]);
	await expect(app.rollback(0, preview.plan)).rejects.toThrow("ACKNOWLEDGMENT_REQUIRED");
	await app.rollback(0, preview.plan, preview.plan.rollbackDigest);
	expect((await app.rollback(0, preview.plan, preview.plan.rollbackDigest)).replayed).toBe(true);
	expect((await app.apply(0)).replayed).toBe(true);
	expect(await rows("SELECT 1 FROM doc_rolebook_owner WHERE resource_id='book'")).toEqual([]);
	expect(await rows("SELECT 1 FROM doc_rolebook_member")).toEqual([]);
	await executor.close();
});
