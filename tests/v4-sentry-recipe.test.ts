import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";

// The recipe imports the built `@rolebook/core` package, so dist/ must exist.
if (!existsSync(new URL("../dist/index.js", import.meta.url)))
	throw new Error("Run `bun run build` from the repository root first: dist/ is missing.");

interface SentEvent {
	readonly tags?: Record<string, string>;
	readonly user?: { readonly id?: string };
	readonly exception: {
		readonly values: readonly {
			readonly type: string;
			readonly value: string;
			readonly stacktrace?: { readonly frames: readonly Record<string, unknown>[] };
		}[];
	};
}

/** The item types in one envelope: a header line, then a header and a payload line per item. */
function itemTypes(envelope: string): string[] {
	return envelope
		.split("\n")
		.slice(1)
		.filter((_, index) => index % 2 === 0)
		.filter((line) => line !== "")
		.map((line) => (JSON.parse(line) as { type: string }).type);
}

/** Runs one scenario in its own process: the Sentry SDK patches process globals. */
async function run(scenario: string) {
	const child = Bun.spawn(
		[process.execPath, new URL("sentry-recipe/child.ts", import.meta.url).pathname, scenario],
		{ stdout: "pipe", stderr: "inherit", env: { PATH: process.env.PATH } },
	);
	const output = await new Response(child.stdout).text();
	expect(await child.exited).toBe(0);
	const lines = JSON.parse(output) as (string | { started: boolean; codes: string[] })[];
	const envelopes = lines.filter((line) => typeof line === "string");
	const result = lines.find((line) => typeof line !== "string");
	const events = envelopes.flatMap((envelope): SentEvent[] => {
		const items = envelope.split("\n");
		const at = items.findIndex((item) => item.startsWith('{"type":"event"'));
		return at === -1 ? [] : [JSON.parse(items[at + 1] ?? "") as SentEvent];
	});
	return { envelopes, events, result };
}

describe("Sentry recipe", () => {
	test("each fault sends one event with no subject, resource, tenant or fact value", async () => {
		const { envelopes, events, result } = await run("faults");
		expect(result?.codes).toEqual(["INVALID_REQUEST", "INVALID_REQUEST", "INVALID_REQUEST"]);
		// The SDK processes events concurrently, so compare them in a fixed order.
		const tags = events.map((event) => JSON.stringify(event.tags)).sort();
		expect(tags.map((text) => JSON.parse(text))).toEqual([
			{ "rolebook.permission": "document:read", "rolebook.error": "TypeError" },
			{ "rolebook.permission": "document:read", "rolebook.error": "unknown" },
			{ "rolebook.permission": "document:read", "rolebook.error": "unknown" },
			{ "rolebook.permission": "unknown", "rolebook.error": "Error" },
		]);
		// Whole envelopes: headers, attachments and the event itself.
		expect(envelopes.join("\n")).not.toContain("secret");
		expect(envelopes.join("\n")).not.toContain("203.0.113.7");
		// No session, client report or attachment travels with the events.
		expect(envelopes.flatMap(itemTypes)).toEqual(["event", "event", "event", "event"]);
		for (const event of events) {
			expect(Object.keys(event).sort()).toEqual([
				"environment",
				"event_id",
				"exception",
				"level",
				"platform",
				"release",
				"sdk",
				"tags",
				"timestamp",
			]);
			expect(event.exception.values).toEqual([
				{ type: "RolebookFault", value: "Rolebook could not evaluate a check" },
			]);
		}
	}, 30_000);

	test("nothing from the original stack is sent, such as a path, URL or function name", async () => {
		const { envelopes, events, result } = await run("stack");
		expect(result?.codes).toEqual(["INVALID_REQUEST"]);
		expect(events).toHaveLength(1);
		expect(events[0]?.exception.values[0]?.stacktrace).toBeUndefined();
		const sent = envelopes.join("\n");
		for (const text of [
			"/srv/",
			"alice.secret",
			"tenant_acme",
			"doc_99",
			"loadTenantSecret",
			"app.invalid",
			"child.ts",
		])
			expect(sent).not.toContain(text);
	}, 30_000);

	test("an error name that changes between reads cannot reach a tag", async () => {
		const { envelopes, events } = await run("changing-name");
		expect(events.map(({ tags }) => tags?.["rolebook.error"])).toEqual(["TypeError"]);
		expect(envelopes.join("\n")).not.toContain("secret");
	}, 30_000);

	test("different faults from one call site are not dropped as duplicates", async () => {
		const { events } = await run("same-call-site");
		expect(events.map(({ tags }) => tags?.["rolebook.permission"]).sort()).toEqual([
			"document:read",
			"document:update",
		]);
	}, 30_000);

	test("ordinary denials send nothing, thrown or returned", async () => {
		const { envelopes, result } = await run("denials");
		expect(result?.codes).toEqual(["NOT_GRANTED", "NOT_GRANTED", "INVALID_REQUEST", "thrown"]);
		// No event, and no client report that counts the dropped one.
		expect(envelopes).toEqual([]);
	}, 30_000);

	test("the application's other errors keep their own data, so the checks above are not vacuous", async () => {
		const { events } = await run("application-error");
		expect(events).toHaveLength(1);
		expect(events[0]?.user?.id).toBe("secret-subject");
		const [frame] = events[0]?.exception.values[0]?.stacktrace?.frames ?? [];
		expect(frame?.vars).toEqual({ salary: "secret-fact" });
	}, 30_000);

	test("nothing is sent without a DSN", async () => {
		const { envelopes, result } = await run("off");
		expect(result?.started).toBe(false);
		expect(envelopes).toEqual([]);
	}, 30_000);

	test("the guide shows the code that this file tests", () => {
		const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
		const compact = (text: string) => text.replace(/\s+/g, "");
		const page = read("docs/site/recipes/sentry.mdx");
		const blocks = [...page.matchAll(/```ts[^\n]*group=sentry\n([\s\S]*?)```/g)].map(
			(match) => match[1] ?? "",
		);
		expect(blocks.length).toBeGreaterThan(0);
		const example = compact(read("examples/sentry.ts"));
		for (const block of blocks) expect(example).toContain(compact(block));
	});
});
