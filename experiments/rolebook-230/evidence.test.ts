import { expect, test } from "bun:test";
import {
	checkDigests,
	checkEvidence,
	checkProfile,
	type Files,
	readFiles,
	RECORDS,
} from "./evidence.js";
import { verdict } from "./plan.js";

const files = readFiles();
// oxlint-disable-next-line typescript/no-explicit-any -- the tests break this data on purpose
type Json = any;
// The records with one of them changed as parsed JSON.
function edited(name: "evidence.json" | "profile.json", change: (value: Json) => void): Files {
	const value = JSON.parse(files[name]);
	change(value);
	return { ...files, [name]: JSON.stringify(value) };
}
const evidence = (change: (value: Json) => void) => () =>
	checkEvidence(edited("evidence.json", change));
const profile = (change: (value: Json) => void) => () =>
	checkProfile(edited("profile.json", change));

test("the committed records pass", () => {
	expect(checkProfile(files)).toBe("BUILD");
	expect(checkEvidence(files)).toBe("STOP");
	checkDigests(files);
});

test("four empty blocks fail, although the frozen verdict calls them a go", () => {
	const block = { session: 1, fixture: "larger", state: "done", work: [], results: [] } as const;
	const blocks = [block, block, block, block].map((b) => ({ ...b, work: [], results: [] }));
	expect(verdict(blocks)).toBe("GO");
	expect(evidence((e) => Object.assign(e, { verdict: "GO", blocks }))).toThrow(
		"the blocks are not those of the plan",
	);
	const distinct = [1, 2].flatMap((session) =>
		["larger", "two tables"].map((fixture) => ({ ...block, session, fixture })),
	);
	expect(evidence((e) => Object.assign(e, { verdict: "GO", blocks: distinct }))).toThrow(
		"does not have the workloads of the plan",
	);
	expect(
		evidence((e) => {
			e.blocks = [];
		}),
	).toThrow();
});

test("a repeated, unfinished or later block fails", () => {
	expect(evidence((e) => e.blocks.push(e.blocks[0]))).toThrow(
		"the blocks are not those of the plan",
	);
	expect(
		evidence((e) => {
			e.blocks[0].state = "started";
		}),
	).toThrow("is not done");
	expect(evidence((e) => e.blocks.push({ ...e.blocks[0], fixture: "two tables" }))).toThrow(
		"the trial had ended before session 1, two tables",
	);
});

test("a missing, repeated or renamed workload or work record fails", () => {
	for (const list of ["results", "work"]) {
		const message = list === "work" ? "the work of every workload" : "the workloads of the plan";
		for (let i = 0; i < 18; i++)
			expect(evidence((e) => e.blocks[0][list].splice(i, 1))).toThrow(message);
		expect(evidence((e) => e.blocks[0][list].push(e.blocks[0][list][0]))).toThrow(message);
		expect(
			evidence((e) => {
				e.blocks[0][list][1] = e.blocks[0][list][0];
			}),
		).toThrow(message);
		expect(
			evidence((e) => {
				e.blocks[0][list][17].workload = "checked other";
			}),
		).toThrow(message);
		expect(
			evidence((e) => {
				e.blocks[0][list][0].target = false;
			}),
		).toThrow(message);
	}
});

test("edited samples, counters, classifications and verdicts fail", () => {
	const result = (e: Json) => e.blocks[0].results[0];
	expect(
		evidence((e) => {
			const { samples, p50 } = result(e).confirmation;
			samples.trial[samples.trial.indexOf(p50.trial)] = 0.001;
		}),
	).toThrow("differs from its samples");
	expect(evidence((e) => result(e).confirmation.samples.trial.pop())).toThrow("incomplete");
	expect(
		evidence((e) => {
			result(e).confirmation.p50.trial = 3.9;
		}),
	).toThrow("differs from its samples");
	expect(evidence((e) => delete result(e).confirmation)).toThrow("has other phases");
	expect(
		evidence((e) => {
			result(e).outcome = "pass";
		}),
	).toThrow("is classified differently");
	expect(
		evidence((e) => {
			e.blocks[0].work[0].trial.calls = 6;
		}),
	).toThrow("is classified differently");
	expect(
		evidence((e) => {
			result(e).screening.statements.trial.alternative = 20;
		}),
	).toThrow("ran other statements");
	expect(
		evidence((e) => {
			e.verdict = "GO";
		}),
	).toThrow("the rules give another verdict");
});

test("an edited profile fails", () => {
	expect(profile((p) => p.results.pop())).toThrow("the cases of the plan");
	expect(profile((p) => p.results[0].samples.catalog.pop())).toThrow("is incomplete");
	expect(profile((p) => p.results[0].samples.catalog.fill(0.5))).toThrow(
		"differs from its samples",
	);
	expect(
		profile((p) => {
			p.share = 0.1;
		}),
	).toThrow("share differs");
	expect(
		profile((p) => {
			p.verdict = "STOP";
		}),
	).toThrow("another profile verdict");
});

test("other plan or patch bytes fail", () => {
	for (const name of ["plan.ts", "catalog-access.patch"] as const)
		expect(() => checkEvidence({ ...files, [name]: `${files[name]} ` })).toThrow(
			"evidence.json names other files",
		);
	expect(() => checkProfile({ ...files, "plan.ts": "" })).toThrow("profile.json names other files");
	expect(
		profile((p) => {
			p.environment.revision = p.environment.revision.slice(1);
		}),
	).toThrow("names no commit");
});

test("idle CPU and logs that disagree fail", () => {
	const target = "session 1, larger, confirming database second page";
	expect(
		evidence((e) => {
			e.idleCpuBeforeStart[target][0] = 0.722;
		}),
	).toThrow("evidence.log and its JSON file differ");
	expect(
		evidence((e) => {
			e.idleCpuBeforeStart[target][0] = 0.1;
		}),
	).toThrow("the host was busy");
	expect(evidence((e) => delete e.idleCpuBeforeStart[target])).toThrow("no idle CPU");
	expect(
		evidence((e) => {
			e.idleCpuBeforeStart.other = [1, 1, 1];
		}),
	).toThrow("of other steps");
	expect(
		profile((p) => {
			p.idleCpuBeforeStart.larger[0] = 0.681;
		}),
	).toThrow("profile.log and its JSON file differ");
	const log = files["evidence.log"];
	const check = (text: string) => () => checkEvidence({ ...files, "evidence.log": text });
	expect(check(log.replace("idle 0.721", "idle 0.722"))).toThrow("differ");
	expect(check(log.replace(/^.*confirming.*\n/m, ""))).toThrow("differ");
	expect(check(log.replace(/^(.*confirming.*\n)/m, "$1$1"))).toThrow("differ");
	expect(check(log.replace("T04:18", "T05:18"))).toThrow("wrong time");
	expect(check(log.trimEnd())).toThrow("is cut off");
});

test("one changed character in a record fails its digest", () => {
	for (const name of RECORDS) {
		const text = files[name];
		for (const at of [0, Math.floor(text.length / 2), text.length - 1]) {
			const other = `${text.slice(0, at)}${text[at] === "1" ? "2" : "1"}${text.slice(at + 1)}`;
			expect(() => checkDigests({ ...files, [name]: other })).toThrow(
				`README.md does not record this ${name}`,
			);
		}
	}
});
