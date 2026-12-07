import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** A fresh directory with the given files. */
export function project(files: Readonly<Record<string, string | object>>): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "rolebook-cli-test-")));
	for (const [path, contents] of Object.entries(files)) {
		const full = join(dir, path);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(
			full,
			typeof contents === "string" ? contents : JSON.stringify(contents, null, 2),
		);
	}
	return dir;
}

export const POLICY = {
	version: "1.0.0",
	resources: { project: { actions: ["read", "update"] } },
	roles: {
		viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		editor: {
			scope: "project",
			inherits: ["viewer"],
			rules: [{ effect: "allow", permission: "project:update" }],
		},
	},
};
