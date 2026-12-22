// Standalone timed comparison. Run it against a disposable PostgreSQL 18:
//   bun packages/query-postgres/tests/d2-direct-exists.bench.ts
// It creates two schemas and drops them, also after a failure.
import { runDirectExistsBenchmark, type Measurement } from "./d2-direct-exists.js";

const ownerUrl = process.env.ROLEBOOK_POSTGRES_TEST_URL?.trim();
const readerUrl = process.env.ROLEBOOK_QUERY_READER_URL?.trim();
if (!ownerUrl || !readerUrl)
	throw Error("set ROLEBOOK_POSTGRES_TEST_URL and ROLEBOOK_QUERY_READER_URL");

const { rows, recommendation, reasons } = await runDirectExistsBenchmark({
	ownerUrl,
	readerUrl,
	log: (record) => console.info(`D2_BENCH ${JSON.stringify(record)}`),
});
const ms = (value: number) => value.toFixed(2);
const cells = (m: Measurement) => [
	ms(m.firstMs),
	ms(m.p50Ms),
	ms(m.p95Ms),
	m.driverCalls,
	m.buffers,
	ms(m.planningMs),
	ms(m.executionMs),
];
const header = ["codec", "profile", "op", "variant", "first ms", "p50 ms", "p95 ms"];
header.push("driver calls", "buffers", "plan ms", "exec ms");
console.info(`| ${header.join(" | ")} |\n|${header.map(() => " --- ").join("|")}|`);
for (const row of rows)
	for (const variant of ["legacy", "direct"] as const)
		console.info(
			`| ${[row.codec, row.profile, row.operation, variant, ...cells(row[variant])].join(" | ")} |`,
		);
for (const row of rows)
	for (const variant of ["legacy", "direct"] as const)
		console.info(
			`PLAN ${row.codec}/${row.profile}/${row.operation}/${variant}: ${row[variant].nodes.join(" > ")}`,
		);
for (const reason of reasons) console.info(`STOP ${reason}`);
console.info(`RECOMMENDATION ${recommendation}`);
