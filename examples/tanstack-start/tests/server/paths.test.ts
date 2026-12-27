import assert from "node:assert/strict";
import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { ConfigurationError } from "../../src/server/config.server.ts";
import {
	DATA_DIRECTORY_ENV,
	deleteDatabase,
	resolveDatabaseFile,
} from "../../src/server/paths.server.ts";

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
