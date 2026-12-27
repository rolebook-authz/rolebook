/* global process */
// node|bun cold.mjs --session s1|s2|confirm [--out <dir>] [--allow-busy-host]
//                   [--smoke | --pairs <n> --warmups <n>]
// Times the first decision of a new process, one process for each observation. Prints no timing.
import { execFileSync } from "node:child_process";
import { ROOT } from "./lib/pins.mjs";
import { sampleArms } from "./lib/sample.mjs";
import { runSession } from "./lib/session.mjs";

await runSession("cold", process.argv.slice(2), async ({ plan, pairs, warmups, log }) => {
	const samples = {};
	for (const id of Object.keys(plan.cold)) {
		samples[id] = {
			arms: await sampleArms({
				variants: plan.variants.single,
				pairs,
				warmups,
				observe: (variant) =>
					JSON.parse(
						execFileSync(process.execPath, [`${ROOT}lib/cold-child.mjs`, variant, id], {
							encoding: "utf8",
						}),
					),
			}),
		};
		log(`sampled ${id}`);
	}
	return samples;
});
