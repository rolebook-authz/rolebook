/**
 * Exploratory cost of the private finite int4 fact, on one machine and one server.
 * ROLEBOOK_POSTGRES_TEST_URL=... ROLEBOOK_QUERY_READER_URL=... bun packages/query-postgres/tests/int4-experiment.bench.ts
 * Storage proof: a lease that only locks and admits, with and without the numeric fact.
 * Finite enumeration: page plus count through the class partition, against checked rows.
 * The limits below were fixed before the first run. They gate this experiment, not a release.
 */
import { deepStrictEqual, ok } from "node:assert/strict";
import { cpus, platform, release } from "node:os";
import { definePolicy } from "@rolebook/core";
import { Pool } from "pg";
import { enumerate, resolvePlan } from "../src/domain.js";
import { registerDatabase } from "../src/lease.js";
import { quote } from "../src/sql.js";
import { options } from "./fixtures.js";
import {
	extremes,
	int4Authority,
	int4Harness,
	int4Source,
	int4Table,
	levelFact,
} from "./int4-harness.js";
import { context, instrument } from "./lease-fixtures.js";

const WARMUPS = 5;
const PAIRS = 21;
const ROWS = 5000;
// Added median and tail of the admission proof, and the partition against checked rows.
const PROOF_LIMIT_MS = { p50: 1, p95: 3 };
const ENUMERATION_LIMIT_RATIO = 1;

const url = process.env.ROLEBOOK_POSTGRES_TEST_URL?.trim();
const readerUrl = process.env.ROLEBOOK_QUERY_READER_URL?.trim();
ok(url && readerUrl, "Both PostgreSQL test URLs are required");
const owner = new Pool({ connectionString: url, max: 1 });
const reader = new Pool({ connectionString: readerUrl, max: 1 });
const schema = `q_${crypto.randomUUID().replaceAll("-", "")}`;

const round = (value: number) => Number(value.toFixed(3));
function nearestRank(samples: readonly number[]) {
	const sorted = [...samples].sort((a, b) => a - b);
	const at = (p: number) => {
		const value = sorted[Math.ceil(p * sorted.length) - 1];
		ok(value !== undefined);
		return round(value);
	};
	return { samples: sorted.length, p50: at(0.5), p95: at(0.95) };
}
async function time(work: () => Promise<unknown>) {
	const start = performance.now();
	await work();
	return performance.now() - start;
}

// Alternate which side runs first, so drift and cache order cancel out.
async function paired(baseline: () => Promise<unknown>, candidate: () => Promise<unknown>) {
	const samples = { baseline: [] as number[], candidate: [] as number[], added: [] as number[] };
	for (let i = -WARMUPS; i < PAIRS; i++) {
		const candidateFirst = i % 2 === 0;
		const first = await time(candidateFirst ? candidate : baseline);
		const second = await time(candidateFirst ? baseline : candidate);
		if (i < 0) continue;
		const [c, b] = candidateFirst ? [first, second] : [second, first];
		samples.candidate.push(c);
		samples.baseline.push(b);
		samples.added.push(c - b);
	}
	return {
		baselineMs: nearestRank(samples.baseline),
		candidateMs: nearestRank(samples.candidate),
		addedMs: nearestRank(samples.added),
	};
}

interface PlanNode {
	readonly "Node Type": string;
	readonly "Shared Hit Blocks": number;
	readonly "Shared Read Blocks": number;
	readonly "Actual Rows": number;
}
async function explain(sql: string, binds: unknown[]) {
	const { rows } = await reader.query({
		text: `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`,
		values: binds,
	});
	const [report] = rows[0]["QUERY PLAN"] as {
		Plan: PlanNode;
		"Planning Time": number;
		"Execution Time": number;
	}[];
	ok(report);
	return {
		rootNode: report.Plan["Node Type"],
		rootRows: report.Plan["Actual Rows"],
		rootSharedHitBlocks: report.Plan["Shared Hit Blocks"],
		rootSharedReadBlocks: report.Plan["Shared Read Blocks"],
		planningMs: report["Planning Time"],
		executionMs: report["Execution Time"],
	};
}

async function measure(name: string, table: string, values: readonly number[]) {
	const where = { fact: "resource.level", operator: "greaterThanOrEqual", value: 1 } as const;
	const authority = int4Authority([{ effect: "allow", where }]);
	const source = int4Source(schema, table);
	await owner.query(`set search_path=${schema}; ${int4Table(values, table)}`);
	await owner.query(
		`insert into ${table} select 'a',i,7,i,i%50,($1::int4[])[1+i%$2] from generate_series(1,$3::int) i`,
		[values, values.length, ROWS],
	);
	await owner.query(`vacuum (analyze) ${table}`);
	const sent: { sql: string; binds: unknown[]; ms: number }[] = [];
	const driver = instrument(reader, async (sql, _client, send, binds) => {
		const start = performance.now();
		try {
			return await send();
		} finally {
			sent.push({ sql, binds, ms: performance.now() - start });
		}
	});
	const input = { context, size: 100 };
	const started = performance.now();
	const cold = await int4Harness({
		pool: driver.pool,
		source,
		fact: levelFact(values),
		...authority,
	});
	const registrationMs = performance.now() - started;
	const firstQueryMs = await time(() => cold.database.pageWithTotal(input));

	// The timed runs use the plain pool. Counters and catalog cost come from the driver above.
	const harness = await int4Harness({
		pool: reader,
		source,
		fact: levelFact(values),
		...authority,
	});
	const compiledPolicy = definePolicy(authority.policy as Parameters<typeof definePolicy>[0]);
	const compiledBinding = structuredClone(authority.binding);
	const plain = await registerDatabase({
		...options(source),
		pool: reader,
		resolve: async () => ({ policy: compiledPolicy, binding: compiledBinding }),
		mode: "database",
		strategy: "domain",
	});
	const proof = await paired(
		() => plain(context, async () => undefined),
		() => harness.databaseRun(context, async () => undefined),
	);
	const enumeration = await paired(
		() => harness.checked.pageWithTotal(input),
		() => harness.database.pageWithTotal(input),
	);
	deepStrictEqual(
		await harness.database.pageWithTotal(input),
		await harness.checked.pageWithTotal(input),
	);

	const partitionMs: number[] = [];
	let classes = 0;
	await harness.databaseRun(context, async (snapshot) => {
		for (let i = -WARMUPS; i < PAIRS; i++) {
			const start = performance.now();
			const plan = resolvePlan(snapshot, "domain");
			ok(plan.strategy === "domain");
			classes = enumerate(snapshot, plan).classes.length;
			if (i >= 0) partitionMs.push(performance.now() - start);
		}
	});

	const catalogMs: number[] = [];
	const calls: Record<string, number> = {};
	for (let i = 0; i < PAIRS; i++) {
		sent.length = 0;
		await cold.database.pageWithTotal(input);
		const catalog = sent.find(({ sql }) => sql.includes("WITH RECURSIVE occupied"));
		ok(catalog);
		catalogMs.push(catalog.ms);
		calls.database = sent.length;
	}
	const statements = sent.filter(({ sql }) => sql.includes("FROM ONLY"));
	const [pageStatement, countStatement] = statements;
	ok(pageStatement && countStatement && statements.length === 2);
	sent.length = 0;
	await cold.checked.pageWithTotal(input);
	calls.checked = sent.length;

	return {
		name,
		rows: ROWS,
		values: values.length,
		classes,
		coldStartMs: { registration: round(registrationMs), firstQuery: round(firstQueryMs) },
		storageProof: proof,
		admissionCatalogMs: nearestRank(catalogMs),
		finiteEnumeration: enumeration,
		partitionCpuMs: nearestRank(partitionMs),
		driverCalls: calls,
		explain: {
			page: await explain(pageStatement.sql, pageStatement.binds),
			count: await explain(countStatement.sql, countStatement.binds),
		},
	};
}

async function main() {
	const role = (await reader.query("select current_user as name")).rows[0].name as string;
	await owner.query(`create schema ${schema}; grant usage on schema ${schema} to ${quote(role)};
 alter default privileges in schema ${schema} grant select on tables to ${quote(role)}`);
	const results = [
		await measure("fixture-b", "extremes", extremes),
		// Two scope buckets by 128 values is the largest partition with a real grant.
		await measure(
			"class-cap-256",
			"boundary",
			Array.from({ length: 128 }, (_, i) => i - 63),
		),
	];
	ok(results[1]?.classes === 256);
	const verdict = (pass: boolean) => (pass ? "GO" : "STOP");
	console.log(
		JSON.stringify(
			{
				environment: {
					bun: Bun.version,
					platform: `${platform()} ${release()}`,
					cpu: cpus()[0]?.model,
					server: (await reader.query("show server_version")).rows[0].server_version,
				},
				method: { warmups: WARMUPS, pairs: PAIRS, percentile: "nearest-rank" },
				results,
				verdicts: {
					storageProof: {
						limit: { addedMs: PROOF_LIMIT_MS },
						verdict: verdict(
							results.every(
								({ storageProof: { addedMs } }) =>
									addedMs.p50 <= PROOF_LIMIT_MS.p50 && addedMs.p95 <= PROOF_LIMIT_MS.p95,
							),
						),
					},
					finiteEnumeration: {
						limit: { candidateToCheckedRatio: ENUMERATION_LIMIT_RATIO },
						verdict: verdict(
							results.every(
								({ finiteEnumeration: { baselineMs, candidateMs } }) =>
									candidateMs.p50 <= ENUMERATION_LIMIT_RATIO * baselineMs.p50 &&
									candidateMs.p95 <= ENUMERATION_LIMIT_RATIO * baselineMs.p95,
							),
						),
					},
				},
			},
			null,
			2,
		),
	);
}

try {
	await main();
} finally {
	try {
		await owner.query(`drop schema if exists ${schema} cascade`);
	} finally {
		await Promise.all([owner.end(), reader.end()]);
	}
}
