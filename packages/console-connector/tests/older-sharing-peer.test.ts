/**
 * The connector as built, in an application whose `@rolebook/sharing` predates the audit reader. The
 * peer range allows such a release, so everything but `auditRead` must work there, the type check of
 * the package's declarations included.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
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

const CONNECTOR = join(import.meta.dir, "..");
const ROOT = join(CONNECTOR, "../..");
const SHARING = join(ROOT, "packages/sharing");
const TSC = join(ROOT, "node_modules/typescript/bin/tsc");

/** Type checks the root's declarations and starts a connector, first without `auditRead`, then with it. */
const APPLICATION = `
import { generateSigningKeyPair } from "@rolebook/console-protocol";
import { FakeCloud } from "@rolebook/console-protocol/testing";
import {
	type ConsoleConnectorOptions,
	createConsoleConnector,
	createMemoryConnectorStateStore,
} from "@rolebook/console-connector";

const key = await generateSigningKeyPair();
const environmentId = "env_older_peer";
const serviceKey = "service-key";
const cloud = new FakeCloud().start({ port: 0, environmentId, serviceKey, signingKey: key });
const options: ConsoleConnectorOptions = {
	url: cloud.url,
	environmentId,
	serviceKey,
	signingKeys: [key],
	sharing: { forTenant: () => { throw new Error("unused"); } } as never,
	consolePrincipal: { type: "service", id: "rolebook-console" },
	isTenantEnabled: () => true,
	schema: SCHEMA,
	state: createMemoryConnectorStateStore({ environmentId }),
};
const connector = createConsoleConnector(options);
const connected = new Promise<void>((resolve) => {
	connector.events.on("connected", () => resolve());
});
await connector.start();
await connected;
await connector.stop();
await cloud.stop();
let refusal: unknown;
try {
	createConsoleConnector({ ...options, auditRead: { authorize: () => true } });
} catch (error) {
	refusal = error;
}
console.log(JSON.stringify({ connected: true, refusal: String(refusal) }));
`;

let app: string;
const run = (command: readonly string[], cwd: string) => {
	const { exitCode, stdout, stderr } = Bun.spawnSync([process.execPath, ...command], { cwd });
	return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
};

beforeAll(async () => {
	const { schema } = await import("./fixture.js");
	app = realpathSync(mkdtempSync(join(tmpdir(), "rolebook-older-peer-")));
	const modules = join(app, "node_modules");
	const link = (name: string, target: string) => {
		mkdirSync(dirname(join(modules, name)), { recursive: true });
		symlinkSync(realpathSync(target), join(modules, name));
	};
	link("@rolebook/core", ROOT);
	link("@rolebook/console-protocol", join(ROOT, "packages/console-protocol"));
	link("zod", join(CONNECTOR, "node_modules/zod"));
	link("@types/node", join(ROOT, "node_modules/@types/node"));
	for (const name of ["jose", "canonicalize", "jsonc-parser"])
		link(name, join(SHARING, "node_modules", name));

	// Copies, not links: a link would resolve to the workspace's own Sharing.
	const sharing = join(modules, "@rolebook/sharing");
	cpSync(join(SHARING, "dist"), join(sharing, "dist"), { recursive: true });
	cpSync(join(SHARING, "package.json"), join(sharing, "package.json"));
	for (const extension of ["js", "d.ts"]) {
		rmSync(join(sharing, `dist/audit-reader.${extension}`));
		const file = join(sharing, `dist/internal/transaction-runtime.${extension}`);
		const older = readFileSync(file, "utf8").replace(
			/^export \{[^}]*\} from "\.\.\/audit-reader\.js";$/m,
			"",
		);
		if (/from "[^"]*audit-reader|haringAuditReader/.test(older))
			throw new Error("The peer still has the audit reader");
		writeFileSync(file, older);
	}

	// Built here, so the check never reads a stale dist.
	const connector = join(modules, "@rolebook/console-connector");
	mkdirSync(connector, { recursive: true });
	cpSync(join(CONNECTOR, "package.json"), join(connector, "package.json"));
	const built = run(
		[TSC, "-p", "tsconfig.json", "--outDir", join(connector, "dist"), "--sourceMap", "false"],
		CONNECTOR,
	);
	if (built.exitCode !== 0) throw new Error(built.stdout + built.stderr);

	writeFileSync(join(app, "package.json"), JSON.stringify({ type: "module", private: true }));
	writeFileSync(join(app, "app.ts"), APPLICATION.replace("SCHEMA", JSON.stringify(schema)));
	writeFileSync(
		join(app, "tsconfig.json"),
		JSON.stringify({
			compilerOptions: {
				module: "ESNext",
				moduleResolution: "bundler",
				target: "ES2024",
				strict: true,
				skipLibCheck: false,
				noEmit: true,
				types: ["node"],
			},
			files: ["app.ts"],
		}),
	);
}, 60_000);
afterAll(() => rmSync(app, { recursive: true, force: true }));

// Test 94, the built package.
test("type checks with its declarations, whether or not auditRead is used", () => {
	expect(run([TSC, "-p", "tsconfig.json"], app)).toEqual({ exitCode: 0, stdout: "", stderr: "" });
}, 60_000);

test("starts without auditRead, and refuses it by name", () => {
	const { exitCode, stdout, stderr } = run(["app.ts"], app);
	expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
	expect(JSON.parse(stdout)).toEqual({
		connected: true,
		refusal: "TypeError: auditRead needs a @rolebook/sharing release with the audit reader",
	});
}, 60_000);
