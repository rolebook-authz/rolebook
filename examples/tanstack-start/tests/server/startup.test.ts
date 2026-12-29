/** A server that cannot start says why, and never announces that it is listening. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { it, type TestContext } from "node:test";
import { EXAMPLE_ROOT } from "../../scripts/example-root.ts";
import { CORS_ORIGIN_ENV, SECRET_ENV } from "../../src/server/config.server.ts";
import { DATA_DIRECTORY_ENV } from "../../src/server/paths.server.ts";
import { createDataDirectory } from "./harness.ts";

function start(t: TestContext, env: Record<string, string>) {
	const parent = createDataDirectory(EXAMPLE_ROOT);
	t.after(() => rmSync(parent, { recursive: true, force: true }));
	const { status, signal, stdout, stderr } = spawnSync(
		process.execPath,
		[join(EXAMPLE_ROOT, "scripts/serve.ts")],
		{
			cwd: tmpdir(),
			encoding: "utf8",
			// A server that keeps its socket open would be stopped by this, with a signal.
			timeout: 15_000,
			env: {
				PORT: "0",
				[SECRET_ENV]: randomBytes(32).toString("hex"),
				[DATA_DIRECTORY_ENV]: `${basename(parent)}/new`,
				...env,
			},
		},
	);
	assert.equal(signal, null, "it stopped by itself");
	assert.equal(status, 1);
	assert.equal(stdout, "");
	return { stderr, created: existsSync(join(parent, "new")) };
}

for (const [what, name, value] of [
	["an empty secret", SECRET_ENV, ""],
	["a hand-written secret", SECRET_ENV, "a".repeat(64)],
	["a port out of range", "PORT", "65536"],
	["a CORS origin with a path", CORS_ORIGIN_ENV, "https://partner.example/app"],
	["an empty CORS origin", CORS_ORIGIN_ENV, ""],
	["a data directory outside data/", DATA_DIRECTORY_ENV, "../elsewhere"],
] as const)
	it(`refuses ${what} before it creates or opens anything`, (t) => {
		const { stderr, created } = start(t, { [name]: value });
		assert.match(stderr, new RegExp(`ConfigurationError: ${name} must be`));
		assert.equal(created, false);
		assert.equal(existsSync(join(EXAMPLE_ROOT, "elsewhere")), false);
	});

it("stops when its port is taken", async (t) => {
	const other = createServer();
	await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
	t.after(() => other.close());
	const address = other.address();
	assert.ok(typeof address === "object" && address !== null);
	assert.match(start(t, { PORT: String(address.port) }).stderr, /EADDRINUSE/);
});
