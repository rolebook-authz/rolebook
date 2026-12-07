import type { CliIo } from "./io.js";
import { safeJson, safeText } from "./safe.js";

/**
 * Writes one JSON document, or the text lines, to stdout. JSON keeps every value exact (controls
 * as JSON escapes); text shows each control as a visible escape, so a value from the server or the
 * command line can neither break a line nor forge one.
 */
export function emit(
	io: CliIo,
	json: boolean,
	data: unknown,
	lines: () => readonly string[],
): void {
	if (json) io.stdout(`${safeJson(data, 2)}\n`);
	else io.stdout(`${lines().map(safeText).join("\n")}\n`);
}

/** JSON with Date values as RFC 3339 strings. */
export function plain(value: unknown): unknown {
	return JSON.parse(JSON.stringify(value));
}
