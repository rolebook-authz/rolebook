import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { createTerminal, runProgram } from "../src/terminal.js";
import { project } from "./temp.js";

describe("terminal", () => {
	test("asks on the output, keeps typed-ahead lines, and ends with undefined", async () => {
		const input = new PassThrough();
		const output = new PassThrough();
		let written = "";
		output.on("data", (chunk) => {
			written += chunk;
		});
		const terminal = createTerminal(input, output);
		input.write("sharing\npostgres\n");
		expect(await terminal.ask("Mode? ")).toBe("sharing");
		expect(await terminal.ask("Database? ")).toBe("postgres");
		input.end();
		expect(await terminal.ask("Sign-in? ")).toBeUndefined();
		expect(written).toBe("Mode? Database? Sign-in? ");
		terminal.close();
		// Closing a terminal that never asked touches nothing.
		createTerminal(new PassThrough(), new PassThrough()).close();
	});

	test("runs a program without a shell and answers its exit status", async () => {
		const cwd = project({});
		const script = "process.stdout.write(process.cwd()); process.exit(Number(process.argv[1]))";
		expect(
			await runProgram(process.execPath, ["-e", script, "3"], { cwd, stdoutToStderr: true }),
		).toBe(3);
		expect(
			await runProgram(process.execPath, ["-e", script, "0"], { cwd, stdoutToStderr: false }),
		).toBe(0);
		// Arguments reach the program as they are: nothing is expanded by a shell.
		expect(
			await runProgram(
				process.execPath,
				["-e", "process.exit(process.argv[1] === '$HOME ^4.0.0' ? 0 : 1)", "$HOME ^4.0.0"],
				{ cwd, stdoutToStderr: true },
			),
		).toBe(0);
		expect(await runProgram("rolebook-no-such-program", [], { cwd, stdoutToStderr: true })).toBe(1);
	});
});
