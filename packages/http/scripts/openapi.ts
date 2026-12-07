import { isDeepStrictEqual } from "node:util";
import { openApiDocument } from "../src/openapi.js";
import { SCHEMAS } from "../src/schemas.js";

const target = new URL("../openapi.json", import.meta.url);
const text = `${JSON.stringify(openApiDocument(), null, "\t")}\n`;
const command = process.argv[2];

/**
 * The native SDKs embed `components.schemas`, which `openApiDocument()` sets to `SCHEMAS` itself, to
 * validate responses. Their own tests compare the embedded copy with `openapi.json`; this keeps all
 * three in step with the contract it is built from.
 * Each snapshot is the canonical JSON of those schemas as the repository's pinned oxfmt prints it,
 * so `check` compares exact text, and the parsed value as well.
 */
const SDK_SNAPSHOTS = [
	"../../../sdks/go/response-schema.json",
	"../../../sdks/python/src/rolebook/_schemas.json",
	"../../../sdks/rust/src/schema.json",
].map((path) => new URL(path, import.meta.url));

/** The repository root, whose pinned oxfmt and `.oxfmtrc.json` format every snapshot. */
const root = new URL("../../../", import.meta.url);

/**
 * The schemas as canonical, fully expanded JSON, printed by the repository's own oxfmt as that
 * snapshot path. oxfmt keeps every object expanded, as it found it, and joins short arrays.
 */
function formatted(snapshot: URL): string {
	const result = Bun.spawnSync(
		[new URL("node_modules/.bin/oxfmt", root).pathname, `--stdin-filepath=${snapshot.pathname}`],
		{ cwd: root.pathname, stdin: Buffer.from(JSON.stringify(SCHEMAS, null, "\t")) },
	);
	if (!result.success) {
		console.error(`oxfmt could not format ${snapshot.pathname}:\n${result.stderr.toString()}`);
		process.exit(1);
	}
	return result.stdout.toString();
}

if (command === "write") {
	await Bun.write(target, text);
	for (const snapshot of SDK_SNAPSHOTS) await Bun.write(snapshot, formatted(snapshot));
} else if (command === "check") {
	const file = Bun.file(target);
	const current = (await file.exists()) ? await file.text() : "";
	if (current !== text) {
		console.error("openapi.json is out of date; run bun run --cwd packages/http spec");
		process.exit(1);
	}
	for (const snapshot of SDK_SNAPSHOTS) {
		const embedded = Bun.file(snapshot);
		const current = (await embedded.exists()) ? await embedded.text() : "";
		if (current !== formatted(snapshot) || !isDeepStrictEqual(JSON.parse(current), SCHEMAS)) {
			console.error(
				`${snapshot.pathname} differs from openapi.json; run bun run --cwd packages/http spec`,
			);
			process.exit(1);
		}
	}
} else {
	process.exit(2);
}
