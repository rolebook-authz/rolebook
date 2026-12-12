import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tables } from "./lease-fixtures.js";
import { checkObservation } from "./lease-observation.js";
import { postgres } from "./postgres.js";

const fixture = `${tables}; insert into members values ('a','u','d')`;

postgres(
	"lease-lifetime: reads settled before resolver return still require observation in Bun",
	async ({ admin, schema }) => {
		await admin.query(fixture);
		await checkObservation(schema);
	},
);

postgres(
	"lease-lifetime: Node await, chaining, assimilation and discarded reads",
	async ({ admin, schema }) => {
		await admin.query(fixture);
		// Exercise the same source without depending on a pre-existing workspace build.
		const build = await Bun.build({
			entrypoints: [join(import.meta.dir, "lease-observation.ts")],
			target: "node",
			format: "esm",
			packages: "external",
		});
		const [output] = build.outputs;
		if (!build.success || !output) throw Error("Could not compile Node lease fixture");
		const result = spawnSync("node", ["--unhandled-rejections=strict", "--input-type=module"], {
			cwd: join(import.meta.dir, ".."),
			input: `${await output.text()}\nawait checkObservation(${JSON.stringify(schema)});`,
			encoding: "utf8",
		});
		// Keep driver diagnostics and database configuration out of test output.
		if (result.error) throw Error("Could not start Node lease fixture");
		expect(result.status).toBe(0);
	},
);
