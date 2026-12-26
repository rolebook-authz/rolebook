import { afterAll, expect, test } from "bun:test";
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Case, type Host, proveCases } from "../verification/authoring/operator-omissions";

const ROOT = join(import.meta.dir, "..");
const SOURCE = "src/internal/authoring-introspector.ts";
const SCRIPT = "verification/authoring/operator-omissions.ts";
const COPIED = [
	"src",
	"typecheck",
	"verification",
	"tests/v4-authoring-introspector.test.ts",
	"package.json",
	"tsconfig.json",
	"bunfig.toml",
];

const copies: string[] = [];
afterAll(() => Promise.all(copies.map((copy) => rm(copy, { recursive: true, force: true }))));

/** Runs the mutation check in a disposable copy whose offered list was weakened first. */
async function checkWeakened(entry: string, weakened: string) {
	const copy = await mkdtemp(join(tmpdir(), "rolebook-weakened-operators-"));
	copies.push(copy);
	for (const path of COPIED) await cp(join(ROOT, path), join(copy, path), { recursive: true });
	await symlink(join(ROOT, "node_modules"), join(copy, "node_modules"), "dir");
	const source = await readFile(join(copy, SOURCE), "utf8");
	expect(source.split(entry)).toHaveLength(2);
	await writeFile(join(copy, SOURCE), source.replace(entry, weakened));
	const child = Bun.spawn([process.execPath, SCRIPT], {
		cwd: copy,
		env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { stdout, stderr, exitCode };
}

// Each would survive a check that rebuilds the list from the quoted strings it finds.
const CONTROLS: readonly (readonly [string, string, string])[] = [
	["a widened entry", '\t"equals",\n', '\t"equals" as ValueOperator,\n'],
	["a commented-out entry", '\t"lessThanOrEqual",\n', '\t// "lessThanOrEqual",\n'],
	[
		"a spread of ValueOperator[]",
		'\t"greaterThanOrEqual",\n',
		'\t"greaterThanOrEqual",\n\t...([] as readonly ValueOperator[]),\n',
	],
];

for (const [name, entry, weakened] of CONTROLS)
	test(`the operator mutation check refuses ${name}`, async () => {
		const { stdout, stderr, exitCode } = await checkWeakened(entry, weakened);
		const found = weakened.trim().split("\n").at(-1)?.trim();
		expect(stderr).toContain(
			`error: ${SOURCE}: the offered list may hold only double-quoted operators, found: ${found}`,
		);
		expect(stdout).toBe("");
		expect(exitCode).toBe(1);
	}, 60_000);

const WORKSPACE = "/workspace";

/** A host with no real files or processes, whose commands end only when a test ends them. */
function fakeHost(overrides: Partial<Host> = {}) {
	const events: string[] = [];
	const pending = new Map<string, (exitCode: number) => void>();
	const host: Host = {
		readFile: (path) => readFile(path, "utf8"),
		writeFile: async () => {},
		mkdtemp: async () => WORKSPACE,
		mkdir: async (path) => events.push(`case ${path.slice(WORKSPACE.length + 1)}`),
		cp: async () => {},
		symlink: async () => {},
		rm: async (path) => events.push(`rm ${path}`),
		spawn: (cwd, args) => {
			const id = `${cwd.slice(WORKSPACE.length + 1)} ${args[0]}`;
			const { promise, resolve } = Promise.withResolvers<number>();
			events.push(`start ${id}`);
			const end = (exitCode: number) => {
				if (pending.delete(id)) events.push(`end ${id}`);
				resolve(exitCode);
			};
			pending.set(id, end);
			return {
				stdout: new Blob(["out"]).stream(),
				stderr: new Blob(["err"]).stream(),
				exited: promise,
				kill: () => {
					events.push(`kill ${id}`);
					end(143);
				},
			};
		},
		log: () => {},
		...overrides,
	};
	const end = (id: string, exitCode = 0) => {
		const finish = pending.get(id);
		if (finish === undefined) throw new Error(`${id} is not running`);
		finish(exitCode);
	};
	return { host, events, pending, end };
}

/** Lets everything that can proceed without a command ending do so. */
const settle = () => Bun.sleep(20);
const fakeCases = (count: number, extra: Partial<Case> = {}): Case[] =>
	Array.from({ length: count }, (_, index) => ({
		name: `case ${index}`,
		typecheck: () => undefined,
		...extra,
	}));
/** Follows a run without leaving its rejection unhandled while the test is still driving it. */
function follow(run: Promise<number>) {
	const state: { proven?: number; error?: unknown; done: boolean } = { done: false };
	void run.then(
		(proven) => Object.assign(state, { proven, done: true }),
		(error) => Object.assign(state, { error, done: true }),
	);
	return state;
}

test("a failed copy starts no further case and waits for running ones before the cleanup", async () => {
	const failure = new Error("disk full");
	const fake = fakeHost();
	fake.host.cp = async (_from, to) => {
		if (to.startsWith(`${WORKSPACE}/1/`)) throw failure;
	};
	const run = follow(proveCases(fakeCases(8), fake.host));
	await settle();
	expect([...fake.pending.keys()]).toEqual(["0 run", "2 run", "3 run"]);
	for (const id of ["0 run", "2 run", "3 run"]) {
		expect(run.done).toBe(false);
		expect(fake.events).not.toContain(`rm ${WORKSPACE}`);
		fake.end(id);
		await settle();
	}
	expect(run).toEqual({ done: true, error: failure });
	expect(fake.events.filter((event) => event.startsWith("case "))).toHaveLength(4);
	expect(fake.events.filter((event) => event.startsWith("rm "))).toHaveLength(1);
	expect(fake.events.at(-1)).toBe(`rm ${WORKSPACE}`);
});

test("a failed command waits for the case's other command, and no other worker starts a case", async () => {
	const failure = new Error("spawn failed");
	const fake = fakeHost();
	const spawn = fake.host.spawn;
	fake.host.spawn = (cwd, args) => {
		if (cwd === `${WORKSPACE}/0` && args[0] === "run") throw failure;
		return spawn(cwd, args);
	};
	const run = follow(proveCases(fakeCases(8, { suite: () => undefined }), fake.host));
	await settle();
	// The other workers finish their cases while the failed case's second command still runs.
	for (const id of [...fake.pending.keys()].filter((id) => id !== "0 test")) fake.end(id);
	await settle();
	expect([...fake.pending.keys()]).toEqual(["0 test"]);
	expect(run.done).toBe(false);
	expect(fake.events).not.toContain(`rm ${WORKSPACE}`);
	fake.end("0 test");
	await settle();
	expect(run).toEqual({ done: true, error: failure });
	expect(fake.events.filter((event) => event.startsWith("case "))).toHaveLength(4);
	expect(fake.events.slice(-2)).toEqual(["end 0 test", `rm ${WORKSPACE}`]);
});

for (const stream of ["stdout", "stderr"] as const)
	test(`a command whose ${stream} cannot be read is stopped before the cleanup`, async () => {
		const failure = new Error("read failed");
		const fake = fakeHost();
		const spawn = fake.host.spawn;
		fake.host.spawn = (cwd, args) => ({
			...spawn(cwd, args),
			[stream]: new ReadableStream({ start: (controller) => controller.error(failure) }),
		});
		const run = follow(proveCases(fakeCases(1), fake.host));
		await settle();
		expect(run).toEqual({ done: true, error: failure });
		expect(fake.events.slice(-3)).toEqual(["kill 0 run", "end 0 run", `rm ${WORKSPACE}`]);
	});

test("only the first failure is reported, even when the cleanup fails too", async () => {
	const failure = new Error("disk full");
	const cleanup = new Error("cannot remove");
	const rejectCleanup = { rm: () => Promise.reject(cleanup) };
	const copying = fakeHost({ ...rejectCleanup, cp: () => Promise.reject(failure) });
	await expect(proveCases(fakeCases(1), copying.host)).rejects.toBe(failure);
	// Without an earlier failure, a failed cleanup is itself the failure.
	await expect(proveCases([], fakeHost(rejectCleanup).host)).rejects.toBe(cleanup);
});

test("commands that exit with an error are evidence, and every case is counted", async () => {
	const fake = fakeHost();
	const spawn = fake.host.spawn;
	fake.host.spawn = (cwd, args) => {
		const child = spawn(cwd, args);
		queueMicrotask(() => fake.end(`${cwd.slice(WORKSPACE.length + 1)} ${args[0]}`, 1));
		return child;
	};
	const judge: Case["typecheck"] = ({ exitCode, output }) =>
		exitCode === 1 && output === "out\nerr" ? undefined : "unexpected run";
	const cases = fakeCases(9, { typecheck: judge, suite: judge });
	expect(await proveCases(cases, fake.host)).toBe(9);
	expect(fake.events.filter((event) => event.startsWith("start "))).toHaveLength(18);
	expect(fake.events.at(-1)).toBe(`rm ${WORKSPACE}`);
	// A case that is not proven is not an infrastructure failure: the others still run.
	const unproven = [...fakeCases(1, { typecheck: () => "not caught" }), ...cases];
	expect(await proveCases(unproven, fake.host)).toBe(9);
});
