import { join } from "node:path";
import { currentMachine, runVerification } from "./docker-verification.ts";

process.exitCode = await runVerification(
	process.argv.slice(2),
	currentMachine(join(import.meta.dir, "../..")),
);
