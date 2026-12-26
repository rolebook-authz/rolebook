import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fixtureJson, fixtureText, uniqueById } from "./lib/fixtures.mjs";
import { createTally } from "./lib/parity.mjs";
import { readJson, readText, REPO, ROOT } from "./lib/pins.mjs";
import { settle, settleAsync } from "./lib/records.mjs";
import { readDecision, rolebookArms } from "./lib/rolebook.mjs";

const scratch = mkdtempSync(join(tmpdir(), "casbin-parity-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
let copies = 0;

/** A private copy of the harness beside the same build, so no test edits a tracked file. */
function harness({ ownPackages = false } = {}) {
	copies += 1;
	const repo = join(scratch, String(copies));
	const root = join(repo, "verification/comparison/casbin");
	mkdirSync(root, { recursive: true });
	symlinkSync(`${REPO}dist`, join(repo, "dist"));
	for (const name of ["fixtures", "lib", "bun.lock", "package.json", "parity.mjs", "pin.mjs"])
		cpSync(`${ROOT}${name}`, join(root, name), { recursive: true });
	cpSync(`${ROOT}pins.json`, join(root, "pins.json"));
	if (ownPackages) cpSync(`${ROOT}node_modules`, join(root, "node_modules"), { recursive: true });
	else symlinkSync(`${ROOT}node_modules`, join(root, "node_modules"));
	const run = (script) =>
		new Promise((resolve) => {
			execFile(
				process.execPath,
				[join(root, script)],
				{ cwd: root, encoding: "utf8" },
				(error, stdout, stderr) => resolve({ status: error ? error.code : 0, stdout, stderr }),
			);
		});
	return {
		edit(name, change) {
			const before = readText(join(root, name));
			const text = change(before);
			assert.notEqual(text, before, `${name} was not changed`);
			writeFileSync(join(root, name), text);
		},
		editJson(name, change) {
			const value = readJson(join(root, name));
			change(value);
			writeFileSync(join(root, name), JSON.stringify(value));
		},
		copyDirectory: (from, to) => cpSync(join(root, from), join(root, to), { recursive: true }),
		remove: (name) => rmSync(join(root, name), { recursive: true }),
		add: (name, text) => writeFileSync(join(root, name), text),
		/** Accepts the change in the copy, so that only the parity checks can catch it. */
		repin: async () => assert.equal((await run("pin.mjs")).status, 0),
		parity: () => run("parity.mjs"),
	};
}

/** The run judged the cases and failed on them. */
async function refusesDecision(copy, pattern) {
	await copy.repin();
	const { status, stderr } = await copy.parity();
	assert.equal(status, 1);
	assert.match(stderr, pattern);
	assert.doesNotMatch(stderr, /Pinned inputs changed/);
}
/** The run stopped before either engine decided anything. */
async function refusesPins(copy, pattern) {
	const { status, stdout, stderr } = await copy.parity();
	assert.notEqual(status, 0);
	assert.match(stderr, /Pinned inputs changed/);
	assert.match(stderr, pattern);
	assert.equal(stdout, "");
}
const oracleOf = (cases, id) => cases.oracle.find((entry) => entry[0] === id);

// Each test works on its own copies, so a few can run at once.
describe("parity harness", { concurrency: 4 }, () => {
	test("an unchanged copy passes", async () => {
		const { status, stdout, stderr } = await harness().parity();
		assert.equal(status, 0, stderr);
		assert.match(stdout, /^total: [1-9]\d* checks, 0 failures$/m);
	});

	test("a flipped expected outcome fails on every arm of both engines", async () => {
		const copy = harness();
		copy.editJson("fixtures/cases.json", (cases) => {
			oracleOf(cases, "acl/exact")[1] = "NOT_GRANTED";
		});
		await refusesPins(copy, /fixtures\/cases\.json/);
		await copy.repin();
		const { status, stderr } = await copy.parity();
		assert.equal(status, 1);
		assert.equal(stderr.match(/^FAIL matched\/acl\/acl\//gm).length, 18);
	});

	test("a flipped scaling or ledger outcome fails", async () => {
		const scaling = harness();
		scaling.editJson("fixtures/scaling.json", (manifest) => {
			manifest.outcomes.deny = "ALLOWED";
		});
		await refusesDecision(scaling, /FAIL scaling\/matrix\/dense-same-action\/4\/deny\/casbin/);
		const ledger = harness();
		ledger.editJson("fixtures/ledger.json", ({ entries }) => {
			entries[0].casbin[0].steps[0].expect = "false";
		});
		await refusesDecision(ledger, /FAIL ledger\/casbin\/allow-override-ignores-deny/);
	});

	test("a changed fixture, module, lockfile or pin stops the run", async () => {
		for (const name of ["fixtures/domain.csv", "lib/casbin.mjs", "bun.lock", "package.json"]) {
			const copy = harness();
			copy.edit(name, (text) => `${text} `);
			await refusesPins(copy, new RegExp(name.replace(".", "\\.")));
		}
		const added = harness();
		added.add("fixtures/extra.csv", "");
		await refusesPins(added, /fixtures\/extra\.csv: expected undefined/);
		for (const [change, pattern] of [
			[
				({ packages }) => Object.assign(packages.casbin, { integrity: "sha512-other" }),
				/casbin integrity/,
			],
			[({ packages }) => Object.assign(packages.casbin, { version: "5.51.0" }), /casbin version/],
			[
				({ packages }) => Object.assign(packages.casbin, { entry: "lib/cjs/index.js" }),
				/casbin entry: not a pinned file/,
			],
			[
				({ packages }) => Object.assign(packages.casbin, { entry: "package.json" }),
				/casbin loads the pinned entry: .*lib\/esm\/index\.mjs/,
			],
			[(pins) => delete pins.files["fixtures/acl.csv"], /fixtures\/acl\.csv/],
		]) {
			const copy = harness();
			copy.editJson("pins.json", (pins) => void change(pins));
			await refusesPins(copy, pattern);
		}
	});

	test("a changed installed file stops the run", async () => {
		for (const [name, file] of [
			["casbin", "lib/esm/index.mjs"],
			["@casbin/expression-eval", "dist/expression-eval.js"],
			["jsep", "build/jsep.js"],
		]) {
			const copy = harness({ ownPackages: true });
			copy.edit(`node_modules/${name}/${file}`, (text) => `${text}\n`);
			await refusesPins(copy, new RegExp(`${name}/${file}`));
		}
	});

	for (const [parent, name, file] of [
		["casbin", "@casbin/expression-eval", "dist/expression-eval.js"],
		["@casbin/expression-eval", "jsep", "build/jsep.js"],
	])
		test(`a nested copy of ${name} stops the run`, async () => {
			const copy = harness({ ownPackages: true });
			const nested = `node_modules/${parent}/node_modules/${name}`;
			copy.copyDirectory(`node_modules/${name}`, nested);
			copy.edit(`${nested}/${file}`, (text) => `${text}\n`);
			await refusesPins(copy, new RegExp(`${name} loads the pinned entry: .*${nested}/${file}`));
		});

	test("a package that is not installed stops the run", async () => {
		const copy = harness({ ownPackages: true });
		copy.remove("node_modules/jsep");
		await refusesPins(copy, /jsep loads the pinned entry: .*failed with/);
	});

	for (const [title, change, pattern] of [
		["bun.lock", ({ install }) => delete install["bun.lock"], /install: missing bun\.lock/],
		["package jsep", ({ packages }) => delete packages.jsep, /packages: missing jsep/],
		[
			"file build/jsep.js",
			({ packages }) => delete packages.jsep.files["build/jsep.js"],
			/jsep files: missing build\/jsep\.js/,
		],
	])
		test(`a removed pin of ${title} stops the run`, async () => {
			const copy = harness();
			copy.editJson("pins.json", (pins) => void change(pins));
			await refusesPins(copy, pattern);
		});

	test("an unexpected or empty pin stops the run", async () => {
		for (const [change, pattern] of [
			[({ install }) => Object.assign(install, { other: "0" }), /install: unexpected other/],
			[({ install }) => Object.assign(install, { "bun.lock": null }), /install bun\.lock: must be/],
			[({ packages }) => Object.assign(packages, { other: {} }), /packages: unexpected other/],
			[
				({ packages }) => Object.assign(packages.jsep, { integrity: "" }),
				/jsep integrity: must be/,
			],
		]) {
			const copy = harness();
			copy.editJson("pins.json", (pins) => void change(pins));
			await refusesPins(copy, pattern);
		}
	});

	test("an ordered list with a second user or subject fails", () => {
		const request = { type: "report", object: "a", action: "read" };
		for (const { ordered } of rolebookArms(fixtureJson("acl.rolebook.json"), []))
			for (const [first, second] of [
				[{ user: "ana" }, { user: "ben" }],
				[
					{ user: "ana", subject: { limit: 1 } },
					{ user: "ana", subject: { limit: 2 } },
				],
			])
				assert.throws(
					() =>
						ordered([
							{ ...request, ...first },
							{ ...request, ...second },
						]),
					/one user and one subject/,
				);
	});

	test("missing, extra and duplicate case IDs fail", async () => {
		for (const [change, pattern] of [
			[(cases) => cases.oracle.pop(), /oracle: missing \[permissions\/transfer\]/],
			[(cases) => cases.worlds.acl.cases.pop(), /extra|missing/],
			[(cases) => cases.oracle.push(["acl/unknown", "ALLOWED"]), /extra|missing/],
			[(cases) => cases.oracle.push(cases.oracle[0]), /duplicate ID acl\/exact/],
			[(cases) => cases.worlds.acl.cases.push(cases.worlds.acl.cases[0]), /duplicate ID/],
			[(cases) => cases.loops.push(cases.loops[0]), /duplicate ID items-1/],
		]) {
			const copy = harness();
			copy.editJson("fixtures/cases.json", (cases) => void change(cases));
			await refusesDecision(copy, pattern);
		}
		assert.throws(() => uniqueById("none", []), /empty/);
	});

	test("a loop or group that runs no check fails", async () => {
		const empty = harness();
		empty.editJson("fixtures/cases.json", (cases) => {
			cases.loops[2].count = 0;
		});
		await refusesDecision(empty, /loop items-32: must have at least one item/);
		const removed = harness();
		removed.editJson("fixtures/cases.json", (cases) => void cases.loops.pop());
		await refusesDecision(removed, /loops: expected 1360 checks, ran 1234/);
		const worlds = harness();
		worlds.editJson("fixtures/scaling.json", (manifest) => void manifest.worlds.pop());
		await refusesDecision(worlds, /inherited-closure: expected 76 checks, ran 0/);
		// A zero that was also written down as expected is still refused.
		const tally = createTally();
		tally.expectCounts({ none: 0 });
		assert.equal(tally.failures.length, 1);
	});

	test("an exception is its own outcome and never a denial", async () => {
		const fail = () => {
			throw new TypeError("unexpected");
		};
		assert.equal(settle(fail, String), "THROWN:TypeError");
		assert.equal(await settleAsync(async () => fail(), String), "REJECTED:TypeError");
		assert.equal(
			readDecision({ allowed: true, code: "NOT_GRANTED" }),
			"INCONSISTENT:true:NOT_GRANTED",
		);
		// The matcher now throws for requests whose expected Casbin answer is `false`.
		const copy = harness();
		copy.edit("fixtures/abac.guide-order.conf", (text) =>
			text.replace("r.obj.owner != null", "r.obj.absent.owner != null"),
		);
		await copy.repin();
		const { status, stderr } = await copy.parity();
		assert.equal(status, 1);
		assert.match(
			stderr,
			/not-owner\/casbin\/guide-order\/enforceSync: expected false, got THROWN:/,
		);
		assert.match(stderr, /not-owner\/casbin\/guide-order\/enforce: expected false, got REJECTED:/);
		const ledger = harness();
		ledger.editJson("fixtures/ledger.json", ({ entries }) => {
			const entry = entries.find(({ id }) => id === "missing-nested-property");
			entry.casbin[0].steps[0].expect = "false";
		});
		await refusesDecision(
			ledger,
			/missing-nested-property\/0\/0\/enforceSync: expected false, got THROWN:/,
		);
	});

	test("state left over from a revocation fails", async () => {
		const copy = harness();
		copy.editJson("fixtures/cases.json", ({ revocation }) => {
			delete revocation.steps.at(-1).reset;
		});
		await refusesDecision(copy, /revocation\/clean-snapshot\/casbin\/guide-order\/links-restored/);
		const skipped = harness();
		skipped.editJson("fixtures/cases.json", ({ revocation }) => {
			delete revocation.steps[1].remove;
		});
		await refusesDecision(skipped, /revocation\/editor-revoked\/read\/rolebook-ordinary\/one-shot/);
	});

	test("the domain fixture is the one in the migration guide", () => {
		const guide = readText(`${REPO}docs/site/migrating-from-casbin.mdx`);
		for (const [title, name] of [
			["model.conf", "domain.guide-order.conf"],
			["policy.csv", "domain.csv"],
		]) {
			const block = guide.split(`title="${title}"\n`)[1].split("```")[0];
			assert.equal(fixtureText(name), block);
		}
	});
});
