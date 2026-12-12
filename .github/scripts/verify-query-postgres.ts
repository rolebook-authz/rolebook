import { installPinnedNode, readMatrix, verifyRuntimes } from "./runtime-check";

// Runs in the PostgreSQL workspace job, for both affected and full verification.
const { floor } = readMatrix();
const report = await verifyRuntimes({
	nodeBin: installPinnedNode(floor),
	channel: floor,
	packages: ["@rolebook/query-postgres"],
	queryPostgres: "required",
});
if (!report.scenarios.some((s) => s.name === "query-postgres" && s.detail === "postgres")) {
	throw Error("Packed query-postgres did not exercise PostgreSQL");
}
console.log(`Packed query-postgres passed on Node ${report.node} with PostgreSQL`);
