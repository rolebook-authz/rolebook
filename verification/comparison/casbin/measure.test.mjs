/* global process */
// The clock is a counter and the accepted hosts are invented, so no result here depends on time.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { sessionArguments } from "./lib/arguments.mjs";
import { fixtureJson } from "./lib/fixtures.mjs";
import { environment, hostSample, isIdle } from "./lib/host.mjs";
import { readJson, ROOT } from "./lib/pins.mjs";
import { fileName, LOCK } from "./lib/results.mjs";
import { observeRun, prepareVariant, sampleArms, schedule } from "./lib/sample.mjs";
import { runSession } from "./lib/session.mjs";
import { expectedParity, planColdStarts, planWorkloads } from "./lib/workloads.mjs";
import {
	BUSY,
	copyHarness,
	FACTS,
	IDLE,
	NEVER_IDLE,
	pins,
	plan,
	syntheticSession,
} from "./testing.mjs";

const scratch = mkdtempSync(join(tmpdir(), "casbin-measure-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const directory = () => mkdtempSync(join(scratch, "out-"));
const counter = () => {
	let value = 0n;
	return () => {
		value += 1n;
		return value;
	};
};

test("sizes come from the plan unless they are overridden", () => {
	const parsed = (...args) => {
		const { pairs, warmups, allowBusyHost } = sessionArguments(args, plan);
		return [pairs, warmups, allowBusyHost];
	};
	assert.deepEqual(parsed("--session", "s1"), [21, 5, false]);
	assert.deepEqual(parsed("--session", "confirm"), [101, 5, false]);
	assert.deepEqual(parsed("--session", "s2", "--smoke", "--allow-busy-host"), [2, 1, true]);
	assert.deepEqual(parsed("--session=s2", "--pairs", "3", "--warmups", "0"), [3, 0, false]);
	assert.equal(sessionArguments(["--session", "s1"], plan).out, `${ROOT}results`);
	assert.equal(
		sessionArguments(["--session", "s1", "--out", "/tmp/x"], plan).out,
		resolve("/tmp/x"),
	);
});

test("unknown, repeated, missing and malformed arguments are refused", () => {
	for (const [args, pattern] of [
		[[], /--session must be s1, s2, confirm/],
		[["--session", "s3"], /--session must be/],
		[["--session"], /argument missing|requires/i],
		[["--session", "s1", "--session", "s2"], /--session is given twice/],
		[["--session", "s1", "--smoke", "--smoke"], /--smoke is given twice/],
		[["--session", "s1", "--pairs", "0"], /--pairs must be/],
		[["--session", "s1", "--pairs", "2.5"], /--pairs must be/],
		[["--session", "s1", "--pairs", "1e2"], /--pairs must be/],
		[["--session", "s1", "--warmups=-1"], /--warmups must be/],
		[["--session", "s1", "--out="], /--out needs a value/],
		[["--session", "s1", "--smoke", "--pairs", "5"], /--smoke sets/],
		[["--session", "s1", "--smoke", "--warmups", "5"], /--smoke sets/],
		[["--session", "s1", "--allow-busy"], /allow-busy/],
		[["--session", "s1", "extra"], /extra/],
	])
		assert.throws(() => sessionArguments(args, plan), pattern, args.join(" "));
});

test("the plan pairs every Rolebook method with both matchers of every Casbin method", () => {
	const methods = {
		single: ["enforceSync", "enforce"],
		list: ["enforceSync-list", "enforce-list", "batchEnforce"],
	};
	const rolebook = { single: ["check", "bound", "explain"], list: ["bound-list"] };
	for (const kind of ["single", "list"]) {
		const ours = rolebook[kind].map((method) => `rolebook/${method}`);
		const theirs = plan.matchers.flatMap((matcher) =>
			methods[kind].map((method) => `casbin/${matcher}/${method}`),
		);
		assert.deepEqual(plan.variants[kind], [...ours, ...theirs]);
		assert.deepEqual(
			plan.pairs[kind],
			ours.flatMap((left) => theirs.map((right) => [left, right])),
		);
	}
});

test("the plan times every matched world, ordered list and scaling cell", () => {
	const cases = fixtureJson("cases.json");
	const { matched, lists, scaling } = plan.workloads;
	const listed = new Set(cases.loops.map(({ world }) => world));
	// The permissions world exists for its ordered list and is timed as one.
	assert.deepEqual(
		Object.keys(cases.worlds).filter((id) => !matched.includes(id)),
		["permissions"],
	);
	assert.ok(listed.has("permissions"));
	assert.deepEqual(
		lists,
		cases.loops.map(({ id }) => id),
	);
	assert.deepEqual(
		scaling,
		fixtureJson("scaling.json").worlds.map(({ id }) => id),
	);
	for (const { caseOrder, cases: each } of planWorkloads(plan))
		for (const { id } of each)
			assert.equal(caseOrder.filter((name) => name === id).length, caseOrder.length / each.length);
	const change = (key, value) => ({ ...plan, [key]: value });
	assert.throws(
		() => planWorkloads(change("workloads", { ...plan.workloads, lists: ["no"] })),
		/unknown/,
	);
	assert.throws(() => planColdStarts(change("cold", { domain: "no" })), /unknown/);
});

test("the order alternates and every observation is kept", async () => {
	assert.deepEqual(schedule(["a", "b"], 0), [
		["a", "main"],
		["b", "main"],
		["a", "control-1"],
		["a", "control-2"],
		["b", "control-1"],
		["b", "control-2"],
	]);
	assert.deepEqual(schedule(["a", "b"], 1), [
		["b", "main"],
		["a", "main"],
		["b", "control-2"],
		["b", "control-1"],
		["a", "control-2"],
		["a", "control-1"],
	]);
	let calls = 0;
	const observe = async () => {
		calls += 1;
		return calls;
	};
	const arms = await sampleArms({ variants: ["a", "b"], pairs: 3, warmups: 2, observe });
	assert.equal(calls, 2 * 2 + 3 * 6);
	const kept = Object.values(arms).flatMap((each) => Object.values(each).flat());
	// Only the four warmups are left out.
	assert.deepEqual(
		kept.sort((left, right) => left - right),
		Array.from({ length: 18 }, (_, index) => index + 5),
	);
});

test("every variant of every workload gives the expected answers", async () => {
	const once = { ...plan, roundsPerRun: { matched: 1, lists: 1, scaling: 1 } };
	for (const workload of planWorkloads(once))
		for (const variant of plan.variants[workload.kind]) {
			const engine = await prepareVariant(variant, workload.world);
			assert.deepEqual(await observeRun(engine, workload, counter()), {
				runNs: 1,
				operationsNs: workload.caseOrder.map(() => 1),
			});
		}
	await assert.rejects(prepareVariant("other/check", {}), /unknown engine/);
});

test("a wrong answer or an exception ends the run", async () => {
	const workload = planWorkloads(plan)[0];
	const [first, ...others] = workload.cases;
	const wrong = { ...workload, cases: [{ ...first, expect: ["NOT_GRANTED"] }, ...others] };
	for (const variant of plan.variants.single) {
		const engine = await prepareVariant(variant, workload.world);
		await assert.rejects(observeRun(engine, wrong, counter()), /^Error: exact: a timed operation/);
		const fail = () => {
			throw new TypeError("unexpected");
		};
		await assert.rejects(observeRun({ ...engine, call: fail }, workload, counter()), TypeError);
	}
});

test("a fault inside the Rolebook evaluator ends the run, although it is answered with a denial", async () => {
	const workloads = planWorkloads(plan);
	for (const [id, variants] of [
		["abac", ["rolebook/check", "rolebook/bound", "rolebook/explain"]],
		["items-8", ["rolebook/bound-list"]],
	]) {
		const workload = workloads.find((each) => each.id === id);
		for (const variant of variants) {
			const engine = await prepareVariant(variant, workload.world);
			const answers = [];
			// The evaluator looks its rules up in a `Map`. Only the timed call sees the broken one.
			const call = (input) => {
				const { get } = Map.prototype;
				Map.prototype.get = () => {
					throw new Error("broken lookup");
				};
				try {
					answers.push(engine.call(input));
					return answers.at(-1);
				} finally {
					Map.prototype.get = get;
				}
			};
			await assert.rejects(
				observeRun({ ...engine, call }, workload, counter()),
				/Rolebook reported an internal error/,
			);
			// Taken alone, each answer would pass as an ordinary denial.
			assert.equal(answers.flat()[0].code, "INVALID_REQUEST");
			assert.ok(answers.flat().every(({ allowed }) => allowed === false));
		}
	}
});

test("a request that Casbin rejects ends the run", async () => {
	const workload = planWorkloads(plan).find(({ id }) => id === "abac");
	const [first] = workload.cases;
	// The matcher reads a property of the resource, and there is no resource.
	const requests = [{ ...first.requests[0], attributes: null }];
	const unreadable = { cases: [{ ...first, requests }], caseOrder: [first.id] };
	for (const matcher of plan.matchers)
		for (const method of ["enforce", "enforce-list", "batchEnforce"]) {
			const engine = await prepareVariant(`casbin/${matcher}/${method}`, workload.world);
			const answer = engine.call(engine.input(requests));
			assert.ok(answer instanceof Promise);
			await assert.rejects(answer, TypeError);
			await assert.rejects(observeRun(engine, unreadable, counter()), TypeError);
		}
});

test("a host is idle only within both limits, and malformed values are never idle", () => {
	const idle = (sample, cpus = 10) => isIdle({ ...IDLE, ...sample }, plan.idleHost, cpus);
	assert.equal(idle({ idleCpu: 0.8, load: [5, 9, 9] }), true);
	assert.equal(idle({ idleCpu: 0.79 }), false);
	assert.equal(idle({ load: [5.01, 0, 0] }), false);
	assert.equal(idle({ idleCpu: Number.NaN }), false);
	assert.equal(idle({ load: null }), false);
	assert.equal(isIdle({ ...IDLE, load: [4, 0, 0] }, plan.idleHost, 8), true);
	for (const [sample, cpus] of NEVER_IDLE)
		assert.equal(isIdle(sample, plan.idleHost, cpus), false, JSON.stringify([sample, cpus]));
	for (const sample of [undefined, null, 1, "idle", [], {}])
		assert.equal(isIdle(sample, plan.idleHost, 10), false);
});

test("a host sample keeps the load unrounded, and Windows has none", async () => {
	const averages = () => [4.004, 1.23456, 0];
	const sample = (os) => hostSample({ wait: 0, averages, os });
	assert.deepEqual((await sample("Linux")).load, [4.004, 1.23456, 0]);
	assert.deepEqual((await sample("Darwin")).load, [4.004, 1.23456, 0]);
	assert.equal((await sample("Windows_NT")).load, null);
});

/** Runs a session with an invented host and parity result, and records which steps ran. */
async function session(kind, args, { hosts = [IDLE, IDLE], sample, ...steps } = {}) {
	const ran = [];
	const queue = hosts.map((host, index) => ({ at: `2030-01-01T00:0${index}:00.000Z`, ...host }));
	await runSession(
		kind,
		args,
		sample ??
			(async () => {
				ran.push("sample");
				return {};
			}),
		{
			runtime: FACTS.runtime,
			environment: () => FACTS,
			hostSample: async () => {
				ran.push("host");
				return queue.shift();
			},
			verifyParity: async () => {
				ran.push("parity");
				return expectedParity();
			},
			log() {},
			...steps,
		},
	);
	return ran;
}

test("parity and the host check come before the samples, and an idle session is accepted", async () => {
	const out = directory();
	assert.deepEqual(await session("measure", ["--session", "s1", "--out", out]), [
		"host",
		"parity",
		"sample",
		"host",
	]);
	const saved = readJson(join(out, "measure-s1-node.json"));
	assert.deepEqual([saved.status, saved.accepted, saved.rejections], ["finished", true, []]);
	assert.deepEqual([saved.pairs, saved.warmups], [21, 5]);
});

test("a busy host is refused, and a waived check is never accepted", async () => {
	const out = directory();
	const args = ["--session", "s1", "--out", out];
	await assert.rejects(session("measure", args, { hosts: [BUSY] }), /host is not idle/);
	await assert.rejects(session("measure", [...args, "--smoke"], { hosts: [BUSY] }), /not idle/);
	assert.deepEqual(readdirSync(out), []);
	const recorded = async (name, extra, options) => {
		await session("measure", ["--session", name, "--out", out, ...extra], options);
		const { accepted, rejections } = readJson(join(out, `measure-${name}-node.json`));
		assert.equal(accepted, false);
		return rejections;
	};
	// An idle host does not undo the waiver.
	assert.deepEqual(await recorded("s1", ["--allow-busy-host"]), ["the idle host check was waived"]);
	assert.deepEqual(await recorded("s2", [], { hosts: [IDLE, BUSY] }), [
		"the host was not idle when the session finished",
	]);
	assert.deepEqual(await recorded("confirm", ["--smoke"]), [
		"2 pairs instead of 101",
		"1 warmups instead of 5",
	]);
});

test("a session is recorded once, on one build, and the confirmation comes last", async () => {
	const out = directory();
	const run = (name, options) => session("cold", ["--session", name, "--out", out], options);
	await assert.rejects(run("confirm"), /needs s1 and s2 first/);
	await run("s1");
	await assert.rejects(run("s1"), /recorded once/);
	const other = { ...FACTS, rolebookBuildSha256: "3".repeat(64) };
	await assert.rejects(run("s2", { environment: () => other }), /another rolebookBuildSha256/);
	await assert.rejects(run("s2", { runtime: "node 1.0.0" }), /outside the plan/);
	const sample = async () => {
		throw new Error("interrupted");
	};
	await assert.rejects(run("s2", { sample }), /interrupted/);
	// The interrupted session stays visible and is not repeated.
	assert.equal(readJson(join(out, "cold-s2-node.json")).status, "started");
	await assert.rejects(run("s2"), /recorded once/);
	await assert.rejects(run("confirm"), /s2 is still running or was interrupted/);
});

test("no session starts beside an unfinished one or after one of another method", async () => {
	const place = (out, kind, name, change) =>
		writeFileSync(
			join(out, fileName(kind, name, FACTS.runtime)),
			JSON.stringify({ ...syntheticSession({ kind, session: name }, () => 100), ...change }),
		);
	const refuses = async (out, name, pattern, steps) => {
		let samples = 0;
		const sample = async () => {
			samples += 1;
		};
		const args = ["--session", name, "--out", out];
		await assert.rejects(session("cold", args, { sample, ...steps }), pattern);
		assert.equal(samples, 0);
		assert.equal(existsSync(join(out, `cold-${name}-node.json`)), false);
	};
	for (const [unfinished, next] of [
		["s1", "s2"],
		["s2", "s1"],
		["confirm", "s1"],
	]) {
		const out = directory();
		place(out, "cold", unfinished, { status: "started" });
		await refuses(out, next, new RegExp(`${unfinished} is still running or was interrupted`));
	}
	const other = directory();
	place(other, "cold", "s1", { method: "4".repeat(64) });
	await refuses(other, "s2", /s1 was recorded with other pins, another plan or other code/);
	// The other session claims its file while this one still runs its parity checks.
	const late = directory();
	const verifyParity = async () => {
		place(late, "cold", "s1", { status: "started" });
		return expectedParity();
	};
	await refuses(late, "s2", /s1 is still running/, { verifyParity });
	// A session of the other kind is judged apart.
	const apart = directory();
	place(apart, "measure", "s1", { status: "started" });
	await session("cold", ["--session", "s1", "--out", apart]);
});

test("one session at a time records in a directory, whatever its name, kind or runtime", async () => {
	const out = directory();
	const lock = join(out, LOCK);
	const args = (name) => ["--session", name, "--out", out];
	const bun = plan.runtimes[1];
	const others = [
		["measure", "s2", {}],
		["cold", "s1", {}],
		["measure", "s1", { runtime: bun, environment: () => ({ ...FACTS, runtime: bun }) }],
	];
	/** Every other session is refused before its host check, and the lock of the first one stays. */
	const refuseOthers = async (chosen, pattern) => {
		for (const [kind, name, steps] of chosen) {
			const ran = [];
			const step = (id) => async () => ran.push(id);
			await assert.rejects(
				session(kind, args(name), {
					sample: step("sample"),
					hostSample: step("host"),
					verifyParity: step("parity"),
					...steps,
				}),
				pattern,
			);
			assert.deepEqual(ran, []);
			assert.equal(existsSync(lock), true);
		}
	};
	let samples = 0;
	await session("measure", args("s1"), {
		// No session file exists yet, so only the lock can refuse the others.
		verifyParity: async () => {
			assert.deepEqual(readdirSync(out), [LOCK]);
			await refuseOthers(others, /\.recording\.lock exists/);
			return expectedParity();
		},
		sample: async () => {
			samples += 1;
			await refuseOthers(others.slice(0, 1), /s1 is still running/);
			await refuseOthers(others.slice(1), /\.recording\.lock exists/);
			return {};
		},
	});
	assert.equal(samples, 1);
	assert.deepEqual(readdirSync(out), ["measure-s1-node.json"]);
	assert.equal(readJson(join(out, "measure-s1-node.json")).accepted, true);
	// The lock is free again, also after a session that failed.
	const sample = async () => {
		throw new Error("interrupted");
	};
	await assert.rejects(session("cold", args("s1"), { sample }), /interrupted/);
	assert.equal(existsSync(lock), false);
	await session("measure", args("s2"));

	// Two attempts that start together: one records, the other never samples.
	const together = directory();
	const attempts = ["s1", "s2"].map((name) => {
		const ran = [];
		const done = session("measure", ["--session", name, "--out", together], {
			sample: async () => {
				ran.push(name);
				return {};
			},
		});
		return { name, ran, done };
	});
	const settled = await Promise.allSettled(attempts.map(({ done }) => done));
	const won = settled.findIndex(({ status }) => status === "fulfilled");
	assert.deepEqual(settled.map(({ status }) => status).sort(), ["fulfilled", "rejected"]);
	assert.match(settled[1 - won].reason.message, /\.recording\.lock exists/);
	assert.deepEqual(attempts[won].ran, [attempts[won].name]);
	assert.deepEqual(attempts[1 - won].ran, []);
	assert.deepEqual(readdirSync(together), [`measure-${attempts[won].name}-node.json`]);

	// A lock that somebody removed is no error, and a lock of another holder is never removed.
	const removed = directory();
	await session("measure", ["--session", "s1", "--out", removed], {
		sample: async () => {
			rmSync(join(removed, LOCK));
			return {};
		},
	});
	const held = directory();
	writeFileSync(join(held, LOCK), "other");
	await assert.rejects(session("cold", ["--session", "s1", "--out", held]), /lock exists/);
	assert.deepEqual(readdirSync(held), [LOCK]);
	assert.equal(readFileSync(join(held, LOCK), "utf8"), "other");
});

test("a build, a source or a pinned file that changes during the samples is never accepted", async () => {
	const args = (out) => ["--session", "s1", "--out", out];
	const unfinished = (out) => {
		const saved = readJson(join(out, "measure-s1-node.json"));
		assert.deepEqual(
			[saved.status, saved.accepted, saved.samples],
			["started", undefined, undefined],
		);
	};
	for (const change of [
		{ rolebookBuildSha256: "3".repeat(64) },
		{ rolebookSourceTree: "3".repeat(40) },
		{ rolebookSourceClean: false },
		{ rolebookCommit: "3".repeat(40) },
	]) {
		const out = directory();
		let facts = FACTS;
		const sample = async () => {
			facts = { ...FACTS, ...change };
			return {};
		};
		await assert.rejects(
			session("measure", args(out), { sample, environment: () => facts }),
			new RegExp(`stays unfinished.*: ${Object.keys(change)[0]}$`),
		);
		unfinished(out);
	}

	// The same with real files, in a copy that has its own build.
	const edits = [
		[
			({ root }) => appendFileSync(join(root, "../../../dist/index.js"), "\n"),
			/unfinished.*: rolebookBuildSha256$/,
		],
		[({ add }) => add("lib/extra.mjs", ""), /unfinished.*Pinned inputs changed:\nlib\/extra\.mjs/],
		// New pins that match the changed file are another method.
		[
			async ({ add, repin }) => {
				add("lib/extra.mjs", "");
				await repin();
			},
			/unfinished.*: pins\.json$/,
		],
	];
	for (const [edit, pattern] of edits) {
		const copy = copyHarness(scratch, { ownBuild: true });
		const load = (name) => import(pathToFileURL(join(copy.root, "lib", name)).href);
		const [{ runSession: runCopy }, { buildDigest }] = [
			await load("session.mjs"),
			await load("pins.mjs"),
		];
		const out = directory();
		const steps = {
			runtime: FACTS.runtime,
			environment: () => ({ ...FACTS, rolebookBuildSha256: buildDigest() }),
			hostSample: async () => IDLE,
			verifyParity: async () => expectedParity(),
			log() {},
		};
		await assert.rejects(
			runCopy("measure", args(out), () => edit(copy), steps),
			pattern,
		);
		unfinished(out);
	}
});

test("a parity mismatch or a changed pin stops a session before any sample", async () => {
	const copy = copyHarness(scratch);
	const { runSession: runCopy } = await import(
		pathToFileURL(join(copy.root, "lib/session.mjs")).href
	);
	const refuses = async (kind, pattern) => {
		const out = join(directory(), "results");
		let samples = 0;
		await assert.rejects(
			runCopy(
				kind,
				["--session", "s1", "--smoke", "--allow-busy-host", "--out", out],
				async () => {
					samples += 1;
				},
				{
					runtime: FACTS.runtime,
					environment: () => FACTS,
					hostSample: async () => IDLE,
					log() {},
				},
			),
			pattern,
		);
		assert.equal(samples, 0);
		// Neither a session nor the lock is left behind.
		assert.deepEqual(existsSync(out) ? readdirSync(out) : [], []);
	};
	copy.editJson("fixtures/cases.json", ({ oracle }) => {
		oracle.find(([id]) => id === "acl/exact")[1] = "NOT_GRANTED";
	});
	for (const kind of ["measure", "cold"]) await refuses(kind, /Pinned inputs changed/);
	await copy.repin();
	for (const kind of ["measure", "cold"])
		await refuses(kind, /Parity failed, nothing was timed:\nacl\/acl\/exact/);
});

test("the command lines verify the pins, and the plan is one of them", async () => {
	const copy = copyHarness(scratch);
	copy.editJson("plan.json", (changed) => {
		changed.leadMargin = 0;
	});
	const out = join(copy.root, "results");
	for (const script of ["measure.mjs", "cold.mjs"]) {
		const { status, stdout, stderr } = await copy.run(
			script,
			"--session",
			"s1",
			"--allow-busy-host",
		);
		assert.notEqual(status, 0);
		assert.match(stderr, /Pinned inputs changed:\n.*plan\.json/);
		assert.equal(stdout, "");
	}
	assert.equal(existsSync(out), false);
});

test("Git ignores recorded sessions, and a session names no machine or person", () => {
	const path = `${ROOT}results/${fileName("measure", "s1", FACTS.runtime)}`;
	assert.equal(spawnSync("git", ["-C", ROOT, "check-ignore", "-q", path]).status, 0);
	const facts = environment(pins);
	assert.deepEqual(Object.keys(facts), Object.keys(FACTS));
	assert.equal(facts.casbin, "5.51.1");
	const { samples: _samples, ...head } = syntheticSession({ kind: "cold" }, () => 100);
	const keysOf = (value) =>
		value !== null && typeof value === "object"
			? Object.entries(value).flatMap(([key, below]) => [key, ...keysOf(below)])
			: [];
	const forbidden =
		/^(user(name)?|host_?name|home(dir)?|cwd|path|out|env|argv|execArgv|nodeOptions)$/i;
	assert.deepEqual(
		keysOf({ facts, head }).filter((key) => forbidden.test(key)),
		[],
	);
	assert.ok(!Object.values(facts).includes(hostname()));
});

test("runtime flags are recorded as set or not set, never with their text", () => {
	const { NODE_OPTIONS } = process.env;
	try {
		process.env.NODE_OPTIONS = "--require /private-marker.cjs";
		const facts = environment(pins);
		assert.equal(facts.nodeOptionsSet, true);
		assert.ok(!JSON.stringify(facts).includes("private-marker"));
		delete process.env.NODE_OPTIONS;
		assert.equal(environment(pins).nodeOptionsSet, false);
	} finally {
		if (NODE_OPTIONS === undefined) delete process.env.NODE_OPTIONS;
		else process.env.NODE_OPTIONS = NODE_OPTIONS;
	}
	const script = `import { environment } from ${JSON.stringify(pathToFileURL(`${ROOT}lib/host.mjs`).href)};
		console.log(environment({ packages: { casbin: { version: "" } } }).execArgvNonEmpty);`;
	const file = join(directory(), "flags.mjs");
	writeFileSync(file, script);
	const flag = process.versions.bun ? "--smol" : "--no-warnings";
	// Bun turns `BUN_OPTIONS` into arguments, so the flags of the caller must not reach the child.
	const { NODE_OPTIONS: _node, BUN_OPTIONS: _bun, ...env } = process.env;
	const printed = (...args) =>
		spawnSync(process.execPath, [...args, file], { encoding: "utf8", env }).stdout.trim();
	assert.deepEqual([printed(), printed(flag)], ["false", "true"]);
});
