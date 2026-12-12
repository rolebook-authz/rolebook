/**
 * Follow sealed cursors all the way through a tenant-wide resource.public grant.
 * ROLEBOOK_POSTGRES_TEST_URL=... bun run bench:visibility [traversals] [limit] [projects] [order]
 * The only assignments are the harness's public_reader role. Fail the run on a refused
 * page, a missing/repeated result, a bad continuation or a mismatch with the fixture.
 */
import { deepStrictEqual, ok } from "node:assert/strict";
import { cpus, platform, release } from "node:os";
import {
	createHmacInvitationTokens,
	createSharing,
	generateInvitationTokenKey,
	generateListingCursorKey,
} from "@rolebook/sharing";
import { Pool, type PoolClient } from "pg";
import {
	PROTOTYPE_ACTOR,
	PROTOTYPE_TENANT,
	strictDefinition,
} from "../../sharing-testkit/prototypes/access-page-consistency/harness.js";
import { setupProjects } from "./project-fixture.js";

const url = process.env.ROLEBOOK_POSTGRES_TEST_URL;
if (!url) throw new Error("ROLEBOOK_POSTGRES_TEST_URL is required");
const traversals = Number(process.argv[2] ?? 5);
const limit = Number(process.argv[3] ?? 20);
const projects = Number(process.argv[4] ?? 10_000);
const order = process.argv[5] ?? "forward";
ok(order === "forward" || order === "reverse", "Expected forward or reverse order");
ok(Number.isSafeInteger(traversals) && traversals >= 1, "Expected a positive traversal count");
ok(Number.isInteger(limit) && limit >= 1 && limit <= 100, "Expected limit 1–100");
ok(
	projects >= 10_000 && projects <= 100_000 && projects % 1000 === 0,
	"Expected a multiple of 1,000 from 10,000 to 100,000",
);

const schema = `rb166_${crypto.randomUUID().replaceAll("-", "")}`;
const pool = new Pool({ connectionString: url, max: 1, options: `-c search_path=${schema}` });
let statements = 0;
pool.on("connect", (client: PoolClient) => {
	const query = client.query.bind(client) as (...args: unknown[]) => unknown;
	(client as unknown as { query: typeof query }).query = (...args) => {
		statements++;
		return query(...args);
	};
});

// A fixed permutation gives each public fraction an exact count and repeatable gaps.
// The clustered control moves the same number of public projects to the end.
const seed = 166;
function shuffledIds() {
	const ids = Array.from(
		{ length: projects },
		(_, i) => `r${String(i + 1).padStart(String(projects).length, "0")}`,
	);
	let state = seed;
	for (let i = ids.length - 1; i > 0; i--) {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		const j = Math.floor((state / 2 ** 32) * (i + 1));
		const left = ids[i];
		const right = ids[j];
		ok(left && right);
		[ids[i], ids[j]] = [right, left];
	}
	return ids;
}

function timing(values: number[]) {
	const sorted = [...values].sort((a, b) => a - b);
	const percentile = (fraction: number) => {
		const value = sorted[Math.ceil(sorted.length * fraction) - 1];
		ok(value !== undefined);
		return Number(value.toFixed(2));
	};
	return {
		samples: values.length,
		p50: percentile(0.5),
		p95: percentile(0.95),
		max: percentile(1),
	};
}

async function measure(
	fixture: Awaited<ReturnType<typeof setupProjects>>,
	expected: string[],
	method: "listAccessible" | "listAccess",
) {
	const sharing = createSharing({
		definition: strictDefinition(fixture.adapter),
		identity: fixture.identity,
		diagnostics: {},
		invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		listingCursorKey: generateListingCursorKey(),
	});
	const tenant = sharing.forTenant({ tenantId: PROTOTYPE_TENANT, actor: PROTOTYPE_ACTOR });
	const read = (cursor?: string) => {
		const request = { type: "project", limit, ...(cursor && { cursor }) } as const;
		return method === "listAccessible"
			? tenant.listAccessible({ ...request, action: "read" })
			: tenant.listAccess(request);
	};
	// Warm the adapter, statement path and runtime before collecting samples.
	await read();
	const initialMs: number[] = [];
	const resumedMs: number[] = [];
	let pageCounts: number[] | undefined;
	const runs = [];
	for (let i = 0; i < traversals; i++) {
		const before = sharing.diagnostics().candidateScans[method];
		const initialStatements = statements;
		const counts: number[] = [];
		let cursor: string | undefined;
		let calls = 0,
			emptyContinuations = 0,
			partialContinuations = 0,
			matched = 0,
			elapsed = 0;
		let firstMatch: { call: number; ms: number } | undefined;
		let firstLimit: { call: number; ms: number } | undefined;
		let finalRows = 0;
		let firstPageMs = 0;
		for (;;) {
			const started = performance.now();
			const page = await read(cursor);
			const ms = performance.now() - started;
			if (cursor === undefined) {
				firstPageMs = Number(ms.toFixed(2));
				initialMs.push(ms);
			} else resumedMs.push(ms);
			elapsed += ms;
			calls++;
			const count = page.resources.length;
			counts.push(count);
			ok(
				count <= limit && calls <= projects + 1,
				"Page exceeded its limit or traversal did not terminate",
			);
			deepStrictEqual(
				page.resources.map((row) => row.resource.id),
				expected.slice(matched, matched + count),
			);
			matched += count;
			if (matched > 0) firstMatch ??= { call: calls, ms: Number(elapsed.toFixed(2)) };
			if (matched >= limit) firstLimit ??= { call: calls, ms: Number(elapsed.toFixed(2)) };
			if (page.exhausted) {
				ok(page.nextCursor === undefined && matched === expected.length, "False exhaustion");
				finalRows = count;
				break;
			}
			ok(page.nextCursor && page.nextCursor !== cursor, "Missing continuation");
			if (count === 0) emptyContinuations++;
			else if (count < limit) partialContinuations++;
			cursor = page.nextCursor;
		}
		const after = sharing.diagnostics().candidateScans[method];
		// The static fixture must give the same page boundaries on every traversal.
		if (pageCounts === undefined) pageCounts = counts;
		else deepStrictEqual(counts, pageCounts);
		const scanned = after.scanned - before.scanned;
		ok(
			scanned >= projects && after.matched - before.matched >= matched,
			"Missing scan diagnostics",
		);
		runs.push({
			calls,
			matched,
			emptyContinuations,
			partialContinuations,
			finalRows,
			scanned,
			batches: after.pages - before.pages,
			scanCaps: after.scans["scan-cap"] - before.scans["scan-cap"],
			statements: statements - initialStatements,
			firstPageMs,
			firstMatch: firstMatch ?? null,
			firstLimit: firstLimit ?? null,
			totalMs: Number(elapsed.toFixed(2)),
		});
	}
	return {
		method,
		pageCounts,
		firstPageMs: timing(initialMs),
		resumedPageMs: timing(resumedMs),
		runs,
	};
}

async function main() {
	const fixture = await setupProjects(pool, schema, projects);
	const ids = shuffledIds();
	const results = [];
	const layouts = [
		["mixed", 500],
		["mixed", 100],
		["mixed", 10],
		["mixed", 1],
		["tail", 10],
		["none", 0],
	] as const;
	const methods = ["listAccessible", "listAccess"] as const;
	for (const [layout, perThousand] of order === "reverse" ? [...layouts].reverse() : layouts) {
		const count = (projects * perThousand) / 1000;
		const expected = layout === "tail" ? [...ids].sort().slice(-count) : ids.slice(0, count).sort();
		await pool.query(
			`UPDATE "${schema}".project SET visibility = CASE WHEN id = ANY($1::text[]) THEN 'public' ELSE 'private' END, version = (version::int+1)::text`,
			[expected],
		);
		await pool.query(`VACUUM (ANALYZE) "${schema}".project`);
		for (const method of order === "reverse" ? [...methods].reverse() : methods) {
			results.push({
				layout,
				publicProjects: count,
				...(await measure(fixture, expected, method)),
			});
		}
	}
	const environment = {
		bun: Bun.version,
		platform: `${platform()} ${release()}`,
		cpu: cpus()[0]?.model,
		server: (await pool.query("SHOW server_version")).rows[0]?.server_version,
	};
	console.log(
		JSON.stringify({ environment, traversals, limit, projects, seed, order, results }, null, 2),
	);
}
try {
	await main();
} finally {
	try {
		await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
	} finally {
		await pool.end();
	}
}
