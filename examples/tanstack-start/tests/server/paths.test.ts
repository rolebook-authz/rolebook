import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { it, type TestContext } from "node:test";
import { EXAMPLE_ROOT } from "../../scripts/example-root.ts";
import { ConfigurationError } from "../../src/server/config.server.ts";
import {
	DATA_DIRECTORY_ENV,
	deleteDatabase,
	resolveDatabaseFile,
} from "../../src/server/paths.server.ts";
import { createDataDirectory } from "./harness.ts";

function fixture(t: TestContext) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "rolebook-start-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const outside = join(root, "outside");
	const example = join(root, "example");
	mkdirSync(outside);
	mkdirSync(example);
	return { example, outside, data: join(example, "data") };
}

it("refuses a linked data root before resolving a database for reset", (t) => {
	const { example, outside, data } = fixture(t);
	symlinkSync(outside, data, "junction");
	assert.throws(() => resolveDatabaseFile({}, example), ConfigurationError);
	// The tests' own directories are made below the same root.
	assert.throws(() => createDataDirectory(example), ConfigurationError);
	assert.deepEqual(readdirSync(outside), []);
});

it("needs the example's absolute path, and never uses the working directory instead", () => {
	for (const root of [undefined, "", "."])
		assert.throws(() => resolveDatabaseFile({}, root), ConfigurationError);
});

it("refuses traversal and linked directories before creating any subdirectories", (t) => {
	const { example, outside, data } = fixture(t);
	mkdirSync(data);
	symlinkSync(outside, join(data, "linked"), "junction");
	for (const dir of ["../../outside/new", "linked/new"]) {
		assert.throws(
			() => resolveDatabaseFile({ [DATA_DIRECTORY_ENV]: dir }, example),
			ConfigurationError,
		);
		assert.equal(existsSync(join(outside, "new")), false);
	}
});

it("refuses links in place of SQLite files", (t) => {
	const { example, outside, data } = fixture(t);
	mkdirSync(data);
	for (const suffix of ["", "-wal", "-shm", "-journal"]) {
		const link = join(data, `app.db${suffix}`);
		symlinkSync(outside, link, "junction");
		assert.throws(() => resolveDatabaseFile({}, example), ConfigurationError);
		rmSync(link);
	}
});

it("refuses a database hard-linked to another file", (t) => {
	const { example, outside, data } = fixture(t);
	mkdirSync(data);
	const other = join(outside, "other.db");
	writeFileSync(other, "");
	linkSync(other, join(data, "app.db"));
	assert.throws(() => resolveDatabaseFile({}, example), ConfigurationError);
});

it("resets only the selected database and its SQLite files", (t) => {
	const { example, data } = fixture(t);
	const file = resolveDatabaseFile({ [DATA_DIRECTORY_ENV]: "nested/demo" }, example);
	assert.equal(file, join(data, "nested", "demo", "app.db"));
	const other = resolveDatabaseFile({}, example);
	const files = [file, `${file}-wal`, `${file}-shm`, `${file}-journal`];
	for (const path of [other, ...files]) writeFileSync(path, "");
	assert.deepEqual(deleteDatabase(file), files);
	assert.equal(existsSync(other), true);
	assert.deepEqual(deleteDatabase(file), []);
});

it("resets the example's database from any directory, and leaves that directory alone", (t) => {
	const { outside } = fixture(t);
	mkdirSync(join(outside, "data"));
	const bystander = join(outside, "data", "app.db");
	writeFileSync(bystander, "keep");
	const directory = createDataDirectory(EXAMPLE_ROOT);
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const database = join(directory, "app.db");
	writeFileSync(database, "");

	const reset = (...args: string[]) =>
		spawnSync(process.execPath, [join(EXAMPLE_ROOT, "scripts/reset.ts"), ...args], {
			cwd: outside,
			env: { [DATA_DIRECTORY_ENV]: basename(directory) },
		}).status;
	assert.equal(reset(), 1);
	assert.equal(existsSync(database), true, "nothing is deleted without --yes");
	assert.equal(reset("--yes"), 0);
	assert.equal(existsSync(database), false);
	assert.equal(readFileSync(bystander, "utf8"), "keep");
});
