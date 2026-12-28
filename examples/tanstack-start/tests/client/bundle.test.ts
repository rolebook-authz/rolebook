/** What the build sent to the browser. */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";

const read = (side: "client" | "server") => {
	const directory = new URL(`../../dist/${side}/`, import.meta.url);
	return readdirSync(directory, { recursive: true, encoding: "utf8" })
		.filter((name) => name.endsWith(".js"))
		.map((name) => readFileSync(new URL(name, directory), "utf8"))
		.join("\n");
};
const client = read("client");
const server = read("server");
const markers = (code: string) => [...new Set(code.match(/server-only:[a-z-]+/g))].sort();

test("every server-only body is in the server build and none is in the browser's", () => {
	expect(markers(server)).toEqual([
		"server-only:function-middleware",
		"server-only:get-document",
		"server-only:get-people",
		"server-only:get-viewer",
		"server-only:request-middleware",
		"server-only:runtime",
		"server-only:select-organization",
		"server-only:sign-out",
	]);
	expect(markers(client)).toEqual([]);
});

test("the browser gets no server package, SQL, secret name or seeded text", () => {
	// Better Auth's browser client is expected here, so its name alone is not a sign of a leak.
	for (const text of [
		"node:sqlite",
		"DatabaseSync",
		"createSharingCore",
		"createSqliteSharingAdapter",
		"createHmacInvitationTokens",
		"tanstackStartCookies",
		"ROLEBOOK_EXAMPLE_SECRET",
		"document_rolebook",
		"FROM document",
		"document:manage_members",
		"Lisbon",
		"solar kiln",
	]) {
		expect(client, text).not.toContain(text);
	}
	for (const text of ["DatabaseSync", "ROLEBOOK_EXAMPLE_SECRET", "FROM document"])
		expect(server, text).toContain(text);
});
