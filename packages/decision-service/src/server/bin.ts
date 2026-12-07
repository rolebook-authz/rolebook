#!/usr/bin/env node
// Container entry point. All behavior lives in `runDecisionServer`, which is tested; this shim only
// supplies the process environment and turns a startup failure into a nonzero exit code. The
// failure line names an allowlisted code only, never the error's message.
import { runDecisionServer, startupFailureLine } from "./main.js";

runDecisionServer({ env: process.env }).catch((error: unknown) => {
	process.stderr.write(`${startupFailureLine(error)}\n`);
	process.exitCode = 1;
});
