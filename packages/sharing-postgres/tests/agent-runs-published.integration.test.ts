/**
 * Agent runs beside the published `@rolebook/sharing-postgres` 1.3.0 and `@rolebook/sharing` 2.0.1,
 * installed: not a simulation. An older process keeps working on the database during an upgrade or
 * after a rollback, so it must neither lose what it could do nor reach what a run stored.
 *
 * The published version creates the schema and the version under test uses it unchanged. A private
 * `node_modules` holds copies of the two released packages, so the adapter's `@rolebook/sharing`
 * imports resolve to the released copy. Both come from the lockfile as registry tarballs: Bun links
 * an `npm:` alias to the workspace package while the workspace still has the released version.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as core from "@rolebook/core";
import * as sharing from "@rolebook/sharing";
import { createAgentRuns, type VerifiedRun } from "@rolebook/sharing/agent-runs";
import { Pool } from "pg";
import * as postgres from "../src/index.js";
import {
	agent,
	alice,
	boundsOf,
	createFixture,
	EPOCH,
	TENANT,
	updateOf,
} from "./agent-runs-published-fixture.js";
import { postgresTestUrl } from "./postgres-gate.js";

const VERSIONS = { "@rolebook/sharing": "2.0.1", "@rolebook/sharing-postgres": "1.3.0" } as const;
const RUN_KEY = /^agrun\.v1\.[0-9a-f]{128}$/;
const PACKAGE = join(import.meta.dir, "..");
const suite = postgresTestUrl ? describe : describe.skip;

const PROBE = `
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import * as core from "@rolebook/core";
import * as sharing from "@rolebook/sharing";
import * as postgres from "@rolebook/sharing-postgres";
import { Pool } from "pg";
import * as app from ${JSON.stringify(join(import.meta.dir, "agent-runs-published-fixture.ts"))};

const input = JSON.parse(process.env.PROBE_INPUT);
const modules = realpathSync(join(import.meta.dir, "node_modules"));
const manifest = async (from) => {
	const path = realpathSync(Bun.resolveSync("@rolebook/sharing/package.json", from));
	return { path, version: (await Bun.file(path).json()).version };
};
const adapterRoot = join(modules, "@rolebook/sharing-postgres");
const out = {
	modules,
	sharing: await manifest(adapterRoot),
	postgres: (await Bun.file(join(adapterRoot, "package.json")).json()).version,
	adapter: realpathSync(Bun.resolveSync("@rolebook/sharing-postgres", import.meta.dir)),
};
const pool = new Pool({ connectionString: input.url, max: 3, options: "-c search_path=" + input.schema + " -c statement_timeout=10000" });
const fixture = app.createFixture({ core, sharing, postgres }, { pool, schema: input.schema, key: input.key });
/** What a call answered and how many statements it sent. */
const answer = async (call) => {
	const { result, statements } = await fixture.counted(async () => {
		try {
			return { value: (await call()) ?? null };
		} catch (error) {
			return { error: error.name + ": " + error.message };
		}
	});
	return { ...result, statements };
};
try {
	if (input.mode === "migrate") await fixture.migrate();
	else {
		const writes = await fixture.protectedWrites();
		const lookup = (actor, idempotencyKey) =>
			postgres.createPostgresProtectedWriteReceipts({ receiptRoute: writes.receiptRoute() })
				.forScope({ tenantId: app.TENANT, actor }).lookup({ idempotencyKey });
		const { transaction, grantSession, loadIssue } = writes.delegatedDispatchOptions();
		const issue = (idempotencyKey) => transaction(async (tx) => {
			const session = await grantSession(tx);
			const { anchor, operations, expiresAt } = app.boundsOf(input.document, input.expiresAt);
			// Counted from here: opening the transaction is not part of the answer.
			return answer(() => fixture.service.issueRoot({
				session,
				tenantId: app.TENANT,
				trustedActor: app.alice,
				dispatch: { mode: "direct" },
				loadAuthority: () => loadIssue(tx, { tenantId: app.TENANT, actor: app.alice }),
				idempotencyKey,
				request: {
					delegate: app.agent,
					audience: app.AUDIENCE,
					maxOnwardHops: 0,
					bounds: { operations, modes: ["write"], anchors: [anchor], notBefore: 0, expiresAt },
				},
			}));
		});
		const agentWriter = writes.forScope({ tenantId: app.TENANT, actor: app.agent });
		const ownerWriter = writes.forScope({ tenantId: app.TENANT, actor: app.alice });
		out.ordinary = await answer(() => lookup(app.alice, input.ordinaryKey));
		out.runs = {};
		for (const [name, key] of Object.entries(input.runKeys))
			out.runs[name] = {
				lookup: await answer(() => lookup(app.agent, key)),
				write: await answer(() => agentWriter.withManagedUpdate({ ...app.updateOf(input.document, 1), idempotencyKey: key })),
				issue: await issue(key),
			};
		out.issued = [await issue("published-issue"), await issue("published-issue")];
		const update = { ...app.updateOf(input.document, 3), idempotencyKey: "published-write" };
		out.written = [
			await answer(() => ownerWriter.withManagedUpdate(update)),
			await answer(() => ownerWriter.withManagedUpdate(update)),
			await answer(() => lookup(app.alice, "published-write")),
		];
	}
} finally {
	await pool.end();
}
console.log(JSON.stringify(out));
`;

interface Answer {
	readonly value?: unknown;
	readonly error?: string;
	readonly statements: number;
}
interface Output {
	readonly modules: string;
	readonly sharing: { readonly path: string; readonly version: string };
	readonly postgres: string;
	readonly adapter: string;
	readonly ordinary: Answer;
	readonly runs: Record<string, Record<"lookup" | "write" | "issue", Answer>>;
	readonly issued: readonly Answer[];
	readonly written: readonly Answer[];
}

suite("agent runs beside published sharing-postgres 1.3.0", () => {
	const schema = `published_${crypto.randomUUID().replaceAll("-", "")}`;
	const key = sharing.generateListingCursorKey();
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 4,
		connectionTimeoutMillis: 5000,
		options: `-c search_path=${schema} -c statement_timeout=10000`,
	});
	let work: string | undefined;
	/** Runs the published packages in their own process. */
	const published = async (input: object): Promise<Output> => {
		const child = spawn(process.execPath, ["probe.mjs"], {
			cwd: work,
			env: {
				PATH: process.env.PATH ?? "",
				HOME: process.env.HOME ?? "",
				NO_COLOR: "1",
				PROBE_INPUT: JSON.stringify({ url: postgresTestUrl, schema, key, ...input }),
			},
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 60_000,
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		const status = await new Promise((resolve, reject) => {
			child.on("error", reject);
			child.on("close", resolve);
		});
		expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
		return JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as Output;
	};

	beforeAll(async () => {
		work = realpathSync(mkdtempSync(join(tmpdir(), "rb-published-")));
		const modules = join(work, "node_modules");
		const link = (name: string, target: string) => {
			mkdirSync(dirname(join(modules, name)), { recursive: true });
			symlinkSync(realpathSync(target), join(modules, name), "dir");
		};
		for (const [name, alias, workspace] of [
			["@rolebook/sharing", "published-sharing", "sharing"],
			["@rolebook/sharing-postgres", "published-sharing-postgres", "sharing-postgres"],
		] as const) {
			const installed = realpathSync(join(PACKAGE, "node_modules", alias));
			const { version } = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
			// A link to the workspace package would compare the new version with itself.
			expect(installed).not.toBe(realpathSync(join(PACKAGE, "..", workspace)));
			expect(version).toBe(VERSIONS[name]);
			cpSync(installed, join(modules, name), { recursive: true });
			if (alias === "published-sharing")
				for (const dependency of ["jose", "canonicalize", "jsonc-parser"])
					link(dependency, join(installed, "../..", dependency));
		}
		link("@rolebook/core", join(PACKAGE, "node_modules/@rolebook/core"));
		link("pg", join(PACKAGE, "node_modules/pg"));
		writeFileSync(join(work, "package.json"), '{ "type": "module", "private": true }');
		writeFileSync(join(work, "probe.mjs"), PROBE);
		await pool.query(`CREATE SCHEMA ${schema}`);
		await published({ mode: "migrate" });
	}, 120_000);
	afterAll(async () => {
		if (work) rmSync(work, { recursive: true, force: true });
		try {
			await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		} finally {
			await pool.end();
		}
	}, 120_000);

	test("it cannot address a run's records and keeps every ordinary operation", async () => {
		const fixture = createFixture({ core, sharing, postgres }, { pool, schema, key });
		const writes = await fixture.protectedWrites();
		const document = await fixture.document();
		const errors: unknown[] = [];
		const runs = createAgentRuns({
			authority: writes.agentRunAuthority(),
			verifyRun: (run: VerifiedRun) => run,
			maxRunTtlMs: 600_000,
			onInternalError: (error) => errors.push(error),
		});
		const owner = { tenantId: TENANT, actor: alice };
		const expiresAt = Date.now() + 300_000;
		const { anchor, operations } = boundsOf(document, expiresAt);
		const mandate = { agent, anchor, operations, expiresAt, idempotencyKey: "job-1" };
		const started = await runs.start(owner, mandate);
		if (!started.ok) throw new Error(started.code);
		const bound = await runs.bind({ ...started.run, agent });
		if (!bound.ok) throw new Error(bound.code);
		const committed = await bound.run.update("turn-1", updateOf(document, 1));
		if (!committed.ok) throw new Error(committed.code);
		const lookup = (idempotencyKey: string) =>
			postgres
				.createPostgresProtectedWriteReceipts({ receiptRoute: writes.receiptRoute() })
				.forScope(owner)
				.lookup({ idempotencyKey });
		const ordinaryKey = "ordinary-write";
		const ordinary = await writes
			.forScope(owner)
			.withManagedUpdate({ ...updateOf(document, 2), idempotencyKey: ordinaryKey });
		const keyOf = async (table: string, actor: string) => {
			const { rows } = await pool.query(
				`SELECT idempotency_key FROM ${table} WHERE actor_id=$1 AND idempotency_key LIKE 'agrun.%'`,
				[actor],
			);
			expect(rows).toHaveLength(1);
			expect(rows[0].idempotency_key).toMatch(RUN_KEY);
			return String(rows[0].idempotency_key);
		};
		const delegation = fixture.adapter.delegation as NonNullable<typeof fixture.adapter.delegation>;
		const runKeys = {
			start: await keyOf(delegation.tables.writeIdempotency, alice.id),
			invocation: await keyOf("doc_receipt_v1", agent.id),
		};
		const rows = async () =>
			(
				await pool.query(
					`SELECT (SELECT COUNT(*)::int FROM ${delegation.tables.grant}) AS grants,
						(SELECT COUNT(*)::int FROM ${delegation.tables.writeIdempotency}) AS issues,
						(SELECT COUNT(*)::int FROM doc_receipt_v1) AS receipts,
						(SELECT version FROM document WHERE id=$1) AS version`,
					[document.id],
				)
			).rows[0];
		expect(await rows()).toEqual({ grants: 1, issues: 1, receipts: 2, version: "3" });

		const out = await published({ mode: "probe", document, expiresAt, ordinaryKey, runKeys });

		expect(out.postgres).toBe(VERSIONS["@rolebook/sharing-postgres"]);
		expect(out.sharing).toEqual({
			path: join(out.modules, "@rolebook/sharing/package.json"),
			version: VERSIONS["@rolebook/sharing"],
		});
		expect(out.adapter).toStartWith(join(out.modules, "@rolebook/sharing-postgres"));
		// It reads what the version under test wrote, so the refusals below are about the key.
		expect(out.ordinary.value).toEqual(JSON.parse(JSON.stringify(ordinary.receipt)));
		expect(out.ordinary.statements).toBeGreaterThan(0);
		for (const name of ["start", "invocation"])
			expect([name, out.runs[name]]).toEqual([
				name,
				{
					lookup: { error: "TypeError: Invalid receipt idempotency key", statements: 0 },
					write: { error: "TypeError: Invalid protected update intent", statements: 0 },
					issue: {
						value: { ok: false, code: "INVALID_REQUEST", reason: "malformed_request" },
						statements: 0,
					},
				},
			]);
		expect(out.issued).toMatchObject([
			{ value: { ok: true, code: "APPLIED" } },
			{ value: { ok: true, code: "ALREADY_APPLIED" } },
		]);
		const [write, replay, found] = out.written as [Answer, Answer, Answer];
		expect(write.value).toMatchObject({ status: "committed" });
		const { receipt } = write.value as { readonly receipt: object };
		expect(replay.value).toEqual({ status: "replayed", receipt });
		expect(found.value).toEqual(receipt);
		expect(await rows()).toEqual({ grants: 2, issues: 2, receipts: 3, version: "4" });

		// Afterwards the run is intact, and the newer version reads what the published one wrote.
		expect(JSON.parse(JSON.stringify(await lookup("published-write")))).toEqual(receipt);
		expect(await bound.run.update("turn-1", updateOf(document, 1))).toMatchObject({
			status: "replayed",
			receipt: committed.receipt,
		});
		expect(await runs.start(owner, mandate)).toEqual({ ...started, code: "ALREADY_APPLIED" });
		expect(started.run.restoreEpoch).toBe(EPOCH);
		expect(errors).toEqual([]);
	}, 120_000);
});
