/* global process */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const script = join(root, ".github/ci/cedar-evidence.mjs");
const CEDAR = "verification/comparison/cedar";
const RESULTS = `${CEDAR}/results`;
const REGISTRY = `${RESULTS}/replications.json`;
const SESSION = "s1-node.jsonl";
const digest = (text) => createHash("sha256").update(text).digest("hex");

const scratch = mkdtempSync(join(tmpdir(), "rolebook-cedar-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

function open(cwd) {
	const git = (...args) =>
		execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
	const read = (path) => readFileSync(join(cwd, path), "utf8");
	const write = (path, content) => {
		mkdirSync(dirname(join(cwd, path)), { recursive: true });
		writeFileSync(join(cwd, path), content);
	};
	const repository = {
		cwd,
		git,
		read,
		write,
		remove: (path) => rmSync(join(cwd, path), { recursive: true }),
		register: (change) => {
			const registry = JSON.parse(read(REGISTRY));
			change(registry);
			write(REGISTRY, `${JSON.stringify(registry, null, "\t")}\n`);
		},
		report: () => execFileSync(process.execPath, [`${CEDAR}/report.mjs`], { cwd, stdio: "pipe" }),
		/** Edits report.mjs, a judging module, together with its pin. */
		editReport: (change) => {
			const report = read(`${CEDAR}/report.mjs`);
			const edited = change(report);
			assert.notEqual(edited, report);
			const pins = read(`${CEDAR}/pins.json`);
			assert.ok(pins.includes(digest(report)));
			write(`${CEDAR}/report.mjs`, edited);
			write(`${CEDAR}/pins.json`, pins.replace(digest(report), digest(edited)));
		},
		commit: () => {
			git("add", "-A");
			git("commit", "-qm", "change");
			return git("rev-parse", "HEAD");
		},
		/** Registers a replication with one session and writes its files and every summary. */
		replicate: (name) => {
			const samples = read(`${RESULTS}/${SESSION}`);
			write(`${RESULTS}/${name}/${SESSION}`, samples);
			repository.register(({ replications }) => {
				replications[name] = {
					registered: "2026-01-01T00:00:00.000Z",
					rolebookSourceTree: "0".repeat(40),
					method: {},
					sessions: {
						"s1-node": {
							claimed: "2026-01-01T00:00:00.000Z",
							sha256: digest(samples),
						},
					},
				};
			});
			repository.report();
		},
	};
	return repository;
}

// The base every test starts from: the real harness, the first experiment with one receipt, and one
// published replication. Later evidence is left out, so publishing some cannot change these tests.
const template = join(scratch, "template");
for (const path of [
	"README.md",
	"plan.json",
	"pins.json",
	"report.mjs",
	"lib",
	"fixtures",
	"results/originals.json",
	...["s1", "s2"].flatMap((session) =>
		["bun", "node", "native"].map((runtime) => `results/${session}-${runtime}.jsonl`),
	),
])
	cpSync(join(root, CEDAR, path), join(template, CEDAR, path), { recursive: true });
const initial = open(template);
initial.git("init", "-q", "-b", "main");
initial.git("config", "user.name", "CI test");
initial.git("config", "user.email", "ci@example.invalid");
initial.git("config", "commit.gpgsign", "false");
initial.git("config", "core.autocrlf", "false");
initial.git("config", "core.excludesFile", "");
const receipt = { claimed: "2026-01-01T00:00:00.000Z", sha256: null };
initial.write(
	REGISTRY,
	JSON.stringify({ note: "", first: { "confirm-node": receipt }, replications: {} }),
);
initial.replicate("published");
const BASE = initial.commit();

let count = 0;
function repository() {
	const cwd = join(scratch, `repository-${++count}`);
	cpSync(template, cwd, { recursive: true });
	return open(cwd);
}

function run({ cwd }, base = BASE) {
	const env = { PATH: process.env.PATH, ...(base === undefined ? {} : { BASE_SHA: base }) };
	return spawnSync(process.execPath, [script], { cwd, env, encoding: "utf8" });
}
function passes(changed, base) {
	const { status, stdout, stderr } = run(changed, base);
	assert.equal(status, 0, stderr);
	assert.match(stdout, /The Cedar evidence only grew/);
}
function fails(changed, message, base) {
	const { status, stderr } = run(changed, base);
	assert.equal(status, 1, stderr);
	assert.match(stderr, message);
	return stderr;
}

test("an unchanged tree and a README-only edit pass", () => {
	const changed = repository();
	passes(changed);
	changed.write(`${CEDAR}/README.md`, "edited\n");
	changed.commit();
	passes(changed);
});

test("a new registered replication passes, also together with the README", () => {
	const changed = repository();
	changed.replicate("idle-1");
	changed.commit();
	passes(changed);
	changed.write(`${CEDAR}/README.md`, "edited\n");
	changed.commit();
	passes(changed);
});

test("a harness-only edit passes", () => {
	const changed = repository();
	changed.write(`${CEDAR}/measure.mjs`, "// new\n");
	changed.editReport((report) => `${report}// edited\n`);
	changed.commit();
	passes(changed);
});

const reword = (report) => report.replace("Times are microseconds", "All times are microseconds");

test("a harness edit may regenerate the existing summaries, and must when it changes them", () => {
	const summaries = [`${RESULTS}/summary.md`, `${RESULTS}/published/summary.md`];
	const changed = repository();
	changed.editReport(reword);
	changed.report();
	changed.commit();
	assert.deepEqual(
		changed.git("diff", "--name-status", BASE, "HEAD", "--", RESULTS).split("\n").sort(),
		summaries.map((path) => `M\t${path}`).sort(),
	);
	for (const path of summaries) assert.match(changed.read(path), /^All times are microseconds/m);
	passes(changed);

	const stale = repository();
	stale.editReport(reword);
	stale.commit();
	const errors = fails(stale, /after report\.mjs/);
	for (const path of summaries) assert.ok(errors.includes(`after report.mjs:  M ${path}`), errors);
});

test("a harness edit cannot come with a hand-edited summary or any other results change", () => {
	const edited = repository();
	const summary = `${RESULTS}/summary.md`;
	edited.write(`${CEDAR}/measure.mjs`, "// new\n");
	edited.write(summary, `${edited.read(summary)}edited\n`);
	edited.commit();
	fails(edited, /after report\.mjs: {2}M \S+\/results\/summary\.md/);

	for (const change of [
		// The same content with its keys in another order.
		({ register }) =>
			register((registry) => {
				const { note } = registry;
				delete registry.note;
				registry.note = note;
			}),
		({ write }) => write(`${RESULTS}/confirm-bun.jsonl`, "{}\n"),
	]) {
		const changed = repository();
		changed.write(`${CEDAR}/measure.mjs`, "// new\n");
		change(changed);
		changed.report();
		changed.commit();
		const errors = fails(changed, /may change nothing else here but README\.md/);
		assert.ok(errors.includes(`::error::${CEDAR}/measure.mjs: `), errors);
	}
});

test("a published replication takes no new file, and the first experiment takes its confirmation", () => {
	const published = repository();
	published.write(`${RESULTS}/published/s2-node.jsonl`, "{}\n");
	published.report();
	published.commit();
	fails(published, /published\/s2-node\.jsonl: a published replication takes no new file/);

	// Registered on the base without any evidence.
	const abandoned = repository();
	abandoned.register(({ replications }) => {
		replications.abandoned = { ...replications.published, sessions: {} };
	});
	abandoned.report();
	const base = abandoned.commit();
	passes(abandoned, base);
	abandoned.write(`${RESULTS}/abandoned/${SESSION}`, "{}\n");
	abandoned.report();
	abandoned.commit();
	fails(abandoned, /abandoned\/s1-node\.jsonl: a published replication takes no new file/, base);

	const first = repository();
	const samples = "{}\n";
	first.write(`${RESULTS}/confirm-bun.jsonl`, samples);
	first.register((registry) => {
		registry.first["confirm-bun"] = { ...receipt, sha256: digest(samples) };
	});
	first.report();
	first.commit();
	passes(first);
});

test("reordered registry keys and a new receipt of the first experiment pass", () => {
	const changed = repository();
	changed.register((registry) => {
		const entry = registry.replications.published;
		registry.replications.published = Object.fromEntries(Object.entries(entry).reverse());
		registry.first = { "confirm-bun": receipt, ...registry.first };
	});
	changed.report();
	changed.commit();
	passes(changed);
});

test("the change is compared with the merge base, not with the tip of the base branch", () => {
	const changed = repository();
	changed.git("checkout", "-qb", "feature");
	changed.write(`${CEDAR}/README.md`, "edited\n");
	changed.commit();
	changed.git("checkout", "-q", "main");
	changed.replicate("idle-1");
	const main = changed.commit();
	changed.git("checkout", "-q", "feature");
	passes(changed, main);
});

test("published evidence cannot be deleted, renamed, retyped or modified", () => {
	const session = `${RESULTS}/${SESSION}`;
	const replicated = `${RESULTS}/published/${SESSION}`;
	for (const [status, path, change] of [
		["D", session, ({ remove }) => remove(session)],
		["D", replicated, ({ remove }) => remove(replicated)],
		["D", `${RESULTS}/published/summary.md`, ({ remove }) => remove(`${RESULTS}/published`)],
		// An exact rename, which git would report as one R line without --no-renames.
		["D", replicated, ({ git }) => git("mv", replicated, `${RESULTS}/published/s2-node.jsonl`)],
		[
			"T",
			session,
			({ cwd, remove }) => {
				remove(session);
				symlinkSync("s2-node.jsonl", join(cwd, session));
			},
		],
		["M", session, ({ read, write }) => write(session, `${read(session)}\n`)],
		["M", replicated, ({ read, write }) => write(replicated, `${read(replicated)}\n`)],
		[
			"M",
			`${RESULTS}/originals.json`,
			({ read, write }) =>
				write(`${RESULTS}/originals.json`, `${read(`${RESULTS}/originals.json`)}\n`),
		],
	]) {
		const changed = repository();
		change(changed);
		changed.commit();
		const errors = fails(changed, /published evidence was changed or removed/);
		assert.ok(errors.includes(`::error::${path}: published`), errors);
		assert.ok(errors.includes(`(git status ${status})`), errors);
	}
});

test("registered receipts and replications cannot be removed or changed", () => {
	for (const [name, change] of [
		["first.confirm-node", ({ first }) => delete first["confirm-node"]],
		[
			"first.confirm-node",
			({ first }) => Object.assign(first["confirm-node"], { sha256: "0".repeat(64) }),
		],
		["replications.published", ({ replications }) => delete replications.published],
		[
			"replications.published",
			({ replications }) => Object.assign(replications.published, { rolebookSourceTree: "1" }),
		],
		[
			"replications.published",
			({ replications }) => delete replications.published.sessions["s1-node"],
		],
		[
			"replications.published",
			({ replications }) => Object.assign(replications.published.sessions, { "s2-node": receipt }),
		],
	]) {
		const changed = repository();
		changed.register(change);
		changed.report();
		changed.commit();
		const errors = fails(changed, /was changed or removed/);
		assert.ok(errors.includes(`${REGISTRY}: ${name} was changed or removed`), errors);
	}
});

test("a missing or malformed registry fails", () => {
	const missing = repository();
	missing.remove(REGISTRY);
	missing.commit();
	fails(missing, /replications\.json: missing/);
	for (const content of ["{", "null", '{"first":{}}', '{"first":[],"replications":{}}']) {
		const changed = repository();
		changed.write(REGISTRY, content);
		changed.commit();
		fails(changed, /^::error::/m);
	}
});

test("an unregistered directory fails, whether it is committed, untracked or ignored", () => {
	const committed = repository();
	committed.write(`${RESULTS}/idle-1/${SESSION}`, "{}\n");
	committed.report();
	committed.commit();
	fails(committed, /results\/idle-1\/: not registered in replications\.json/);

	const untracked = repository();
	untracked.write(`${RESULTS}/idle-1/${SESSION}`, "{}\n");
	fails(untracked, /\?\? \S+\/results\/idle-1\/s1-node\.jsonl/);

	const ignored = repository();
	ignored.write(".gitignore", "idle-1/\n");
	ignored.commit();
	ignored.write(`${RESULTS}/idle-1/${SESSION}`, "{}\n");
	fails(ignored, /!! \S+\/results\/idle-1\//);
});

test("a replication holds only its summary and the nine session files", () => {
	const extra = [
		"notes.txt",
		"s3-node.jsonl",
		"s1-deno.jsonl",
		"S2-bun.jsonl",
		"s1-bun.jsonl.gz",
		".gitignore",
		"nested/s1-bun.jsonl",
	];
	const changed = repository();
	changed.replicate("idle-1");
	for (const name of extra) changed.write(`${RESULTS}/idle-1/${name}`, "");
	changed.report();
	changed.commit();
	const errors = fails(changed, /::error::/)
		.trimEnd()
		.split("\n");
	assert.deepEqual(
		errors.sort(),
		extra
			.map(
				(name) =>
					`::error::${RESULTS}/idle-1/${name}: a replication holds only summary.md and its session files`,
			)
			.sort(),
	);
	const complete = repository();
	complete.replicate("idle-1");
	for (const session of ["s1", "s2", "confirm"])
		for (const runtime of ["bun", "node", "native"])
			if (`${session}-${runtime}.jsonl` !== SESSION)
				complete.write(`${RESULTS}/idle-1/${session}-${runtime}.jsonl`, "{}\n");
	complete.report();
	complete.commit();
	passes(complete);
});

test("results/ itself holds only the files of the first experiment", () => {
	for (const name of ["notes.txt", ".gitignore", "s3-node.jsonl", "extra.JSONL"]) {
		const changed = repository();
		changed.write(`${RESULTS}/${name}`, "");
		changed.report();
		changed.commit();
		const errors = fails(changed, /not a file of the first experiment/);
		assert.equal(
			errors.trimEnd(),
			`::error::${RESULTS}/${name}: not a file of the first experiment`,
		);
	}
	// A stray file that the base already has is frozen as well.
	for (const name of ["notes.txt", "extra.JSONL"]) {
		const changed = repository();
		changed.write(`${RESULTS}/${name}`, "");
		changed.report();
		const base = changed.commit();
		changed.write(`${RESULTS}/${name}`, "edited\n");
		changed.report();
		changed.commit();
		const errors = fails(changed, /published evidence was changed or removed/, base);
		assert.ok(errors.includes(`::error::${RESULTS}/${name}: published`), errors);
		assert.ok(errors.includes("(git status M)"), errors);
	}
	const file = repository();
	file.remove(RESULTS);
	file.write(RESULTS, "");
	file.commit();
	fails(file, /cedar\/results: not a directory/);
});

test("a link, an executable or a submodule in results/ fails", () => {
	const link = repository();
	link.replicate("idle-1");
	symlinkSync(`../${SESSION}`, join(link.cwd, RESULTS, "idle-1/s2-node.jsonl"));
	link.commit();
	fails(link, /idle-1\/s2-node\.jsonl: git mode 120000, expected 100644/);

	const executable = repository();
	chmodSync(join(executable.cwd, RESULTS, "summary.md"), 0o755);
	executable.commit();
	fails(executable, /results\/summary\.md: git mode 100755, expected 100644/);

	const submodule = repository();
	submodule.git("update-index", "--add", "--cacheinfo", `160000,${BASE},${RESULTS}/module`);
	submodule.git("commit", "-qm", "change");
	fails(submodule, /results\/module: git mode 160000, expected 100644/);
});

test("results and the harness cannot change together", () => {
	for (const path of ["measure.mjs", "native/src/main.rs", "results.md"]) {
		const changed = repository();
		changed.replicate("idle-1");
		changed.write(`${CEDAR}/${path}`, "// new\n");
		changed.commit();
		const errors = fails(changed, /may change nothing else here but README\.md/);
		assert.ok(errors.includes(`::error::${CEDAR}/${path}: `), errors);
	}
});

test("a report that fails or rewrites a summary fails", () => {
	const broken = repository();
	broken.write(`${CEDAR}/plan.json`, "{}\n");
	broken.commit();
	fails(broken, /report\.mjs failed: exit code 1/);

	const stale = repository();
	const summary = `${RESULTS}/summary.md`;
	stale.write(summary, `${stale.read(summary)}edited\n`);
	stale.commit();
	fails(stale, /after report\.mjs: {2}M \S+\/results\/summary\.md/);

	const absent = repository();
	absent.replicate("idle-1");
	absent.remove(`${RESULTS}/idle-1/summary.md`);
	absent.commit();
	fails(absent, /after report\.mjs: \?\? \S+\/results\/idle-1\/summary\.md/);
});

test("a missing, malformed, unknown or unrelated base fails", () => {
	const changed = repository();
	const { cwd } = changed;
	const bare = spawnSync(process.execPath, [script], {
		cwd,
		env: { PATH: process.env.PATH },
		encoding: "utf8",
	});
	assert.equal(bare.status, 1);
	assert.match(bare.stderr, /BASE_SHA must be a full commit SHA/);
	for (const base of ["", "main", BASE.slice(1), BASE.toUpperCase().replace(/^./, "A"), `${BASE}0`])
		fails(changed, /BASE_SHA must be a full commit SHA/, base);
	fails(changed, /git merge-base/, "0".repeat(40));
	const unrelated = changed.git("commit-tree", "-m", "unrelated", `${BASE}^{tree}`);
	fails(changed, /git merge-base/, unrelated);
});

/** A repository whose base also holds the missing facts comparison and its first run. */
function facts() {
	const changed = repository();
	// report.mjs reads shared helpers of the Casbin harness.
	for (const path of ["missing-facts", "casbin/lib/pins.mjs"]) {
		const from = join(root, "verification/comparison", path);
		cpSync(from, join(changed.cwd, "verification/comparison", path), {
			recursive: true,
			filter: (file) => !file.includes("node_modules"),
		});
	}
	return { ...changed, base: changed.commit() };
}
const FACTS = "verification/comparison/missing-facts";
const FIRST_RUN = `${FACTS}/results/run-1.jsonl`;

test("the missing facts comparison may be added, and its README and summary may change", () => {
	const changed = facts();
	passes(changed);
	changed.write(`${FACTS}/README.md`, "edited\n");
	changed.commit();
	passes(changed, changed.base);
});

test("a recorded missing facts run cannot be changed, renamed or removed", () => {
	for (const change of [
		({ read, write }) => write(FIRST_RUN, read(FIRST_RUN).replace('"deny"', '"allow"')),
		({ remove }) => remove(FIRST_RUN),
		({ git }) => git("mv", FIRST_RUN, `${FACTS}/results/run-9.jsonl`),
		({ remove }) => remove(FACTS),
	]) {
		const changed = facts();
		change(changed);
		changed.commit();
		fails(
			changed,
			/run-1\.jsonl: published evidence was changed or removed \(git status [MD]\)/,
			changed.base,
		);
	}
});

test("a missing facts summary must be current, and results/ holds nothing else", () => {
	const stale = facts();
	const summary = `${FACTS}/results/summary.md`;
	stale.write(summary, `${stale.read(summary)}edited\n`);
	stale.commit();
	fails(stale, /after report\.mjs: {2}M \S+\/missing-facts\/results\/summary\.md/, stale.base);

	const extra = facts();
	extra.write(`${FACTS}/results/notes.txt`, "note\n");
	extra.commit();
	fails(extra, /notes\.txt: not a run or the summary/, extra.base);

	const unrecorded = facts();
	unrecorded.write(`${FACTS}/fixtures/policy.csv`, "p, other, on-hold, approve, deny\n");
	unrecorded.commit();
	fails(unrecorded, /missing-facts\/report\.mjs failed: exit code 1/, unrecorded.base);
});

test("a missing facts manifest or lockfile that is not pinned fails, without any installed package", () => {
	const pins = `${FACTS}/pins.json`;
	for (const [change, message] of [
		[
			({ read, write }) =>
				write(`${FACTS}/package.json`, read(`${FACTS}/package.json`).replace("7.1.4", "7.1.3")),
			/package\.json: expected [0-9a-f]{64}, found/,
		],
		[
			({ read, write }) =>
				write(
					`${FACTS}/bun.lock`,
					read(`${FACTS}/bun.lock`).replace("cerbos@0.58.0", "cerbos@0.57.0"),
				),
			/bun\.lock cerbos: expected cerbos@0\.58\.0, found cerbos@0\.57\.0/,
		],
		[
			({ read, write }) => {
				const { install, ...rest } = JSON.parse(read(pins));
				delete install["bun.lock"];
				write(pins, JSON.stringify({ install, ...rest }));
			},
			/pins\.json install: missing bun\.lock/,
		],
	]) {
		const changed = facts();
		change(changed);
		changed.commit();
		const errors = fails(changed, message, changed.base);
		assert.match(errors, /missing-facts\/report\.mjs failed: exit code 1/);
	}
});
