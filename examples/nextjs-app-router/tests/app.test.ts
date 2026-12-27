/**
 * Starts the production build with `next start` and calls it over HTTP. Every server here runs the
 * same build, so a difference between two answers was decided at request time.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { type TestContext, it } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const NOT_FOUND = { error: { code: "NOT_FOUND" } };
const ATLAS = {
	document: { id: "atlas", title: "Atlas launch plan", body: "Review it with design." },
};

/** Serves the build on a free loopback port until the test ends, with only the given settings. */
async function serve(t: TestContext, settings: Record<string, string>): Promise<string> {
	const next = join(root, "node_modules/next/dist/bin/next");
	const args = [next, "start", "--hostname", "127.0.0.1", "--port", "0"];
	const server = spawn(process.execPath, args, {
		cwd: root,
		env: {
			NODE_ENV: "production",
			PATH: process.env.PATH,
			NEXT_TELEMETRY_DISABLED: "1",
			...settings,
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	const exited = once(server, "exit");
	t.after(async () => {
		server.kill("SIGTERM");
		await exited;
	});
	let output = "";
	server.stderr.on("data", (chunk: Buffer) => {
		output += chunk.toString();
	});
	return new Promise((resolve, reject) => {
		let origin: string | undefined;
		createInterface(server.stdout).on("line", (line) => {
			output += `${line}\n`;
			origin ??= /http:\/\/127\.0\.0\.1:\d+/.exec(line)?.[0];
			if (origin !== undefined && line.includes("Ready")) resolve(origin);
		});
		void exited.then(() => reject(new Error(`The server stopped: ${output}`)));
	});
}

async function read(origin: string, path: string, headers: Record<string, string> = {}) {
	const response = await fetch(`${origin}/api/documents/${path}`, { headers });
	assert.equal(response.headers.get("cache-control"), "private, no-store", path);
	assert.equal(response.headers.get("access-control-allow-origin"), null);
	return { status: response.status, body: await response.json() };
}

const DEMO = { ROLEBOOK_LOCAL_DEMO: "1" };

it("answers for the fixed person, whatever the request claims", async (t) => {
	const origin = await serve(t, DEMO);
	assert.deepEqual(await read(origin, "atlas"), { status: 200, body: ATLAS });
	// Forbidden, another tenant's and missing look the same.
	for (const id of ["budget", "permits", "missing", "__proto__", "ATLAS"])
		assert.deepEqual(await read(origin, id), { status: 404, body: NOT_FOUND }, id);

	const forged = {
		authorization: "Bearer owner",
		cookie: "user=owner; tenant=harbor; role=viewer",
		"x-tenant-id": "harbor",
		"x-user-id": "owner",
	};
	const claims = "tenantId=harbor&user=owner&role=viewer";
	assert.deepEqual((await read(origin, `atlas?${claims}`, forged)).body, ATLAS);
	for (const id of ["budget", "permits"])
		assert.deepEqual((await read(origin, `${id}?${claims}&id=atlas`, forged)).body, NOT_FOUND, id);

	const write = await fetch(`${origin}/api/documents/atlas`, { method: "POST", body: "{}" });
	assert.equal(write.status, 405);
	const page = await (await fetch(origin)).text();
	assert.match(page, /What can Maya read\?/);
	assert.doesNotMatch(page, /Review it with design/);
});

it("refuses the next request after the role is gone, without a new build", async (t) => {
	const before = await serve(t, DEMO);
	assert.equal((await read(before, "atlas")).status, 200);
	const after = await serve(t, { ...DEMO, ROLEBOOK_DEMO_REVOKED: "1" });
	assert.deepEqual(await read(after, "atlas"), { status: 404, body: NOT_FOUND });
	assert.equal((await read(before, "atlas")).status, 200, "the answer was not shared or stored");
});

it("answers nothing without the opt-in", async (t) => {
	const origin = await serve(t, {});
	assert.deepEqual(await read(origin, "atlas"), { status: 404, body: NOT_FOUND });
});

it("puts no document, policy or session in the browser's files", () => {
	const directory = join(root, ".next/static");
	const files = readdirSync(directory, { recursive: true, encoding: "utf8" }).filter((file) =>
		file.endsWith(".js"),
	);
	assert.notEqual(files.length, 0);
	const code = files.map((file) => readFileSync(join(directory, file), "utf8")).join("\n");
	assert.match(code, /\/api\/documents\//, "the reader is in these files");
	for (const secret of ["Review it with design", "ROLEBOOK_LOCAL_DEMO", "document:read"])
		assert.equal(code.includes(secret), false, secret);
});
