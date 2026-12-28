/* global process */
// node|bun measure.mjs --session s1|s2|confirm [--out <dir>] [--allow-busy-host]
//                      [--smoke | --pairs <n> --warmups <n>]
// Times single decisions and ordered lists on warm engines. Prints no timing: report.mjs judges the file.
import { observeRun, prepareVariant, sampleArms } from "./lib/sample.mjs";
import { now, runSession } from "./lib/session.mjs";
import { planWorkloads } from "./lib/workloads.mjs";

await runSession("measure", process.argv.slice(2), async ({ plan, pairs, warmups, log }) => {
	const samples = {};
	for (const workload of planWorkloads(plan)) {
		const variants = plan.variants[workload.kind];
		const engines = {};
		for (const variant of variants)
			engines[variant] = await prepareVariant(variant, workload.world);
		samples[workload.id] = {
			caseOrder: workload.caseOrder,
			arms: await sampleArms({
				variants,
				pairs,
				warmups,
				observe: (variant) => observeRun(engines[variant], workload, now),
			}),
		};
		log(`sampled ${workload.id}`);
	}
	return samples;
});
