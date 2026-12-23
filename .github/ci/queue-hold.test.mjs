/* global process */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { groupEvent, queueRepository } from "./queue-fixture.mjs";

const script = fileURLToPath(new URL("./queue-hold.mjs", import.meta.url));
const ON_HOLD =
	"::error::main is on hold for a release promotion. This pull request was not at fault. Do not queue it again until the maintainer reopens the queue.\n";

/** A release record queued directly on `main`, and an ordinary pull request beside it. */
function release(t) {
	const queue = queueRepository(t, { "a.ts": "a", "b.ts": "b" });
	const record = queue.branch(queue.main, { "a.ts": "released" });
	const other = queue.branch(queue.main, { "b.ts": "changed" });
	const group = queue.merge(queue.main, record);
	const prepare = (hold, checkout = group, event = groupEvent(checkout, queue.main)) => {
		queue.git("checkout", "-q", "--detach", checkout);
		const path = join(queue.cwd, ".git/event.json");
		writeFileSync(path, JSON.stringify(event));
		const env = { PATH: process.env.PATH, GITHUB_EVENT_PATH: path };
		if (hold !== undefined) env.HOLD = hold;
		return { cwd: queue.cwd, env, encoding: "utf8" };
	};
	const run = (...args) => spawnSync(process.execPath, [script], prepare(...args));
	/** Runs the script for each of `holds` at the same time, on the record's own group. */
	const runAll = (holds) => {
		const { cwd, env } = prepare();
		return Promise.all(
			holds.map(async (hold) => {
				const options = { cwd, env: hold === undefined ? env : { ...env, HOLD: hold } };
				const child = spawn(process.execPath, [script], options);
				const [stderr, [status]] = await Promise.all([text(child.stderr), once(child, "close")]);
				return { hold, status, stderr };
			}),
		);
	};
	return { ...queue, record, other, group, prepare, run, runAll };
}

test("open lets every merge group through and all refuses every one", (t) => {
	const { main, record, other, group, merge, run } = release(t);
	const follower = merge(group, other);
	for (const [checkout, base, parents] of [
		[group, main, [main, record]],
		[follower, group, [group, other]],
	]) {
		const event = groupEvent(checkout, base);
		const open = run("open", checkout, event);
		assert.equal(open.status, 0, open.stderr);
		assert.equal(open.stderr, "");
		const state = { HEAD: checkout, parents, ...event.merge_group };
		delete state.head_ref;
		assert.deepEqual(JSON.parse(open.stdout), { hold: "open", ...state, allowed: true });

		const all = run("all", checkout, event);
		assert.equal(all.status, 1);
		assert.equal(all.stderr, ON_HOLD);
		assert.deepEqual(JSON.parse(all.stdout), { hold: "all", ...state, allowed: false });
	}
});

test("an unset or unknown hold is refused and names the valid values", async (t) => {
	const { main, record, group, runAll } = release(t);
	const pair = `record:${main}:${record}`;
	const results = await runAll([
		undefined,
		"",
		"Open",
		"OPEN",
		"open ",
		" open",
		"open\n",
		"All",
		"true",
		"record",
		"record:",
		"record::",
		`record:${main}`,
		`record:${main}:`,
		`record::${record}`,
		`record:${main.slice(0, 12)}:${record.slice(0, 12)}`,
		`record:${main}:${record.slice(1)}`,
		`record:${main}0:${record}`,
		`RECORD:${main}:${record}`,
		`record:${main.toUpperCase()}:${record.toUpperCase()}`,
		`record:main:${record}`,
		`${pair}:${group}`,
		`${pair}:`,
		`${pair} `,
		`${pair}\n`,
		` ${pair}`,
		`record: ${main}:${record}`,
		`record:${main} ${record}`,
		`all,${pair}`,
		`open\n${pair}`,
	]);
	for (const { hold, status, stderr } of results) {
		assert.equal(status, 1, JSON.stringify(hold));
		const shown = hold ? JSON.stringify(hold) : "unset";
		assert.equal(
			stderr,
			`::error::MERGE_QUEUE_HOLD is ${shown}, so no merge group may land. This pull request was not at fault. The maintainer has to set it to open, all or record:<base>:<head>.\n`,
		);
	}
});

test("a record hold lets only its own commit through, directly on its base", (t) => {
	const { git, main, record, other, group, branch, merge, run } = release(t);
	const pair = `record:${main}:${record}`;
	const passed = run(pair);
	assert.equal(passed.status, 0, passed.stderr);
	assert.equal(JSON.parse(passed.stdout).allowed, true);

	const commit = (...parents) =>
		git("commit-tree", `${group}^{tree}`, ...parents.flatMap((sha) => ["-p", sha]), "-m", "group");
	const swapped = commit(record, main);
	const single = commit(main);
	const octopus = commit(main, record, other);
	const follower = merge(group, other);
	const moved = merge(main, other);
	const onMoved = merge(moved, record);
	// Heads that bring more than one commit, or a merge, onto the base.
	const longer = branch(record, { "a.ts": "again" });
	const merged = commit(main, other);
	const mergesLonger = commit(main, longer);
	const mergesMerged = commit(main, merged);

	const refused = {
		"another pull request": [pair, moved, main],
		"a follower": [pair, follower, group],
		"the record behind another entry": [pair, onMoved, moved],
		"the record behind another entry, with the base in the event": [pair, onMoved, main],
		"swapped parents": [pair, swapped, main],
		"one parent": [pair, single, main],
		"three parents": [pair, octopus, main],
		"a hold for another base": [`record:${moved}:${record}`, group, main],
		"a hold for another head": [`record:${main}:${other}`, group, main],
		"a hold with its parts swapped": [`record:${record}:${main}`, group, main],
		"a head whose parent is not the base": [`record:${main}:${longer}`, mergesLonger, main],
		"a head with two parents": [`record:${main}:${merged}`, mergesMerged, main],
		"another base in the event": [pair, group, moved],
		"no base in the event": [pair, group, undefined],
	};
	for (const [name, [hold, checkout, base]] of Object.entries(refused)) {
		const result = run(hold, checkout, groupEvent(checkout, base));
		assert.equal(result.status, 1, name);
		assert.equal(result.stderr, ON_HOLD, name);
	}
	for (const [name, event] of Object.entries({
		"HEAD is not the event's head": groupEvent(moved, main),
		"no head in the event": groupEvent(undefined, main),
		"another target branch": groupEvent(group, main, "refs/heads/release"),
		"a short target name": groupEvent(group, main, "main"),
	})) {
		const result = run(pair, group, event);
		assert.equal(result.status, 1, name);
		assert.equal(result.stderr, ON_HOLD, name);
	}
	assert.notEqual(run("open", group, {}).status, 0, "an event without a merge group");
});

test("the hold is checked on merge groups only, right after checkout and before the selection", () => {
	const expression = (text) => `\${{ ${text} }}`;
	const workflow = readFileSync(new URL("../workflows/ci.yml", import.meta.url), "utf8");
	const affected = workflow.slice(
		workflow.indexOf("\n  affected:\n"),
		workflow.indexOf("\n  verify-core:\n"),
	);
	const steps = affected.slice(affected.indexOf("\n    steps:\n") + "\n    steps:\n".length);
	const [checkout, hold, selection, ...rest] = steps.split(/^(?= {4}- )/m);
	assert.deepEqual(rest, []);
	assert.match(
		checkout,
		/^ {4}- uses: actions\/checkout@\S+ # \S+\n {6}with:\n {8}fetch-depth: 0\n {8}persist-credentials: false\n( {4}#.*\n)*$/,
	);
	assert.equal(
		hold,
		[
			"    - name: Check the merge queue hold",
			`      if: ${expression("github.event_name == 'merge_group'")}`,
			"      env:",
			`        HOLD: ${expression("vars.MERGE_QUEUE_HOLD")}`,
			"      run: node .github/ci/queue-hold.mjs",
			"",
		].join("\n"),
	);
	assert.match(
		selection,
		/^ {4}- name: Test and select affected checks\n {6}id: scope\n {6}uses: /,
	);
	assert.equal(workflow.split("vars.MERGE_QUEUE_HOLD").length, 2);
	assert.equal(workflow.split("queue-hold.mjs").length, 2);
});

test("the hold runs when invoked through a symlinked checkout", (t) => {
	const { cwd, prepare } = release(t);
	const { env } = prepare();
	cpSync(new URL(".", import.meta.url), join(cwd, ".github/ci"), { recursive: true });
	const scratch = mkdtempSync(join(tmpdir(), "rolebook-hold-link-"));
	t.after(() => rmSync(scratch, { recursive: true, force: true }));
	const link = join(scratch, "link");
	symlinkSync(cwd, link);
	const relative = (hold) =>
		spawnSync(process.execPath, [".github/ci/queue-hold.mjs"], {
			cwd: link,
			env: hold === undefined ? { ...env, PWD: link } : { ...env, PWD: link, HOLD: hold },
			encoding: "utf8",
		});
	const absolute = (hold) =>
		spawnSync(process.execPath, [join(link, ".github/ci/queue-hold.mjs")], {
			cwd: link,
			env: hold === undefined ? { ...env, PWD: link } : { ...env, PWD: link, HOLD: hold },
			encoding: "utf8",
		});
	for (const start of [relative, absolute]) {
		const open = start("open");
		assert.equal(open.status, 0, open.stderr);
		assert.equal(JSON.parse(open.stdout).allowed, true);
		const all = start("all");
		assert.equal(all.status, 1);
		assert.equal(all.stderr, ON_HOLD);
		assert.equal(JSON.parse(all.stdout).allowed, false);
		const unset = start(undefined);
		assert.equal(unset.status, 1);
		assert.match(unset.stderr, /^::error::MERGE_QUEUE_HOLD is unset/);
	}
});
