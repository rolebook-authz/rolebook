import { readFileSync } from "node:fs";

/** The version in this package's own package.json, so the bin never reports a stale one. */
export const VERSION: string = (
	JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
		version: string;
	}
).version;
