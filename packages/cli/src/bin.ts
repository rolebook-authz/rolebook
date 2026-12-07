#!/usr/bin/env node
import { runCli } from "./cli.js";
import { ownProcessSignals } from "./policy-file.js";
import { createTerminal, runProgram } from "./terminal.js";

// This process is the rolebook command: a signal that interrupts a policy worker ends it too.
ownProcessSignals();

// Questions only when a person is at the terminal on both ends; piped and CI runs never prompt.
const terminal =
	process.stdin.isTTY === true && process.stdout.isTTY === true
		? createTerminal(process.stdin, process.stdout)
		: undefined;

try {
	process.exitCode = await runCli(
		process.argv.slice(2),
		{
			stdout: (text) => process.stdout.write(text),
			stderr: (text) => process.stderr.write(text),
			env: process.env,
			cwd: process.cwd(),
			...(terminal === undefined ? {} : { ask: terminal.ask }),
			exec: runProgram,
		},
		{
			input: process.stdin,
			write: (line) => process.stdout.write(line),
		},
	);
} finally {
	terminal?.close();
}
