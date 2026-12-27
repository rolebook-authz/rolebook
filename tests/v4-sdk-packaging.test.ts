import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { packagingCommands } from "../.github/scripts/docker-verification";

test("SDK rehearsal uses the release workflow and maintainer guide commands", () => {
	const commands = packagingCommands({
		environment: "/build",
		assets: '"$RELEASE_OUTPUT"',
		version: '"$RELEASE_VERSION"',
		commit: '"$RELEASE_COMMIT"',
	}).map(({ argv }) => argv.join(" "));
	expect(commands.shift()).toBe("python -m venv /build");
	const release = readFileSync(
		join(import.meta.dir, "../.github/workflows/sdk-release.yml"),
		"utf8",
	);
	const lines = release.split("\n").map((line) => line.trim().replace(/^run: /, ""));
	for (const command of commands) expect(lines).toContain(command);
	const guide = readFileSync(join(import.meta.dir, "../docs/MAINTAINING.md"), "utf8");
	expect(guide).toContain("build --no-isolation sdks/python");
	const cargo = commands.find((command) => command.startsWith("cargo package "));
	if (!cargo) throw new Error("Missing Rust packaging command");
	expect(guide.split("\n")).toContain(cargo);
});
