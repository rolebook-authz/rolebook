import { afterEach, describe, expect, test } from "bun:test";
import { readProviderResult } from "../src/authority.js";
import {
	ALICE,
	assignment,
	batchEnvelope,
	batchPath,
	BOB,
	checkPath,
	cleanup,
	documentObject,
	envelope,
	item,
	p1,
	send,
	setup,
	type Harness,
} from "./helpers.js";

afterEach(cleanup);

async function outcome(harness: Harness, action = "read"): Promise<[number, unknown]> {
	const { status, body } = await send(harness, checkPath(), envelope(item({ action })));
	return [status, body["kind"] === "decision" ? body["code"] : body["error"]];
}

describe("S06 confirmed absence, complete emptiness and unavailability are distinct", () => {
	test("not_found is 403 subject_or_resource_unavailable, never an empty authority", async () => {
		const harness = setup();
		harness.answer = () => ({ kind: "not_found" });
		expect(await outcome(harness)).toEqual([403, "subject_or_resource_unavailable"]);
	});

	test("a complete document with no assignments is a completed NOT_GRANTED", async () => {
		const harness = setup();
		harness.answer = () => ({ assignments: [] });
		expect(await outcome(harness)).toEqual([200, "NOT_GRANTED"]);
	});

	test("unavailable and a throwing provider are 503 authority_unavailable, never a deny", async () => {
		const harness = setup();
		harness.answer = () => ({ kind: "unavailable" });
		expect(await outcome(harness)).toEqual([503, "authority_unavailable"]);
		harness.answer = () => "throw";
		expect(await outcome(harness)).toEqual([503, "authority_unavailable"]);
	});

	test("a provider that throws synchronously is authority_unavailable", async () => {
		const harness = setup();
		harness.service.replaceRegistry(
			harness.registry({
				scopes: [
					harness.scope("acme", {
						generation: "acme-sync",
						provider: {
							load: () => {
								throw new Error("sync failure");
							},
						},
					}),
					harness.scope("globex"),
				],
			}),
		);
		expect(await outcome(harness)).toEqual([503, "authority_unavailable"]);
	});

	test("an omitted optional fact reaches Core as unknown", async () => {
		const harness = setup();
		// The conditional deny on resource.archived matches conservatively when the fact is absent.
		harness.answer = () => ({ resourceAttributes: {} });
		expect(await outcome(harness, "delete")).toEqual([200, "EXPLICIT_DENY"]);
		harness.answer = () => ({ resourceAttributes: { archived: false } });
		expect(await outcome(harness, "delete")).toEqual([200, "ALLOWED"]);
		harness.answer = () => ({ resourceAttributes: { archived: null } });
		expect(await outcome(harness, "delete")).toEqual([200, "ALLOWED"]);
	});

	test("a malformed unrelated assignment still invalidates the binding", async () => {
		const harness = setup();
		for (const unrelated of [
			assignment(BOB, "no_such_role"),
			{ subject: { ...BOB }, role: "workspace_editor", scope: { resource: { type: "workspace" } } },
			{ ...(assignment(BOB, "workspace_editor") as object), extra: true },
		]) {
			harness.answer = () => ({ assignments: [assignment(ALICE, "workspace_editor"), unrelated] });
			expect(await outcome(harness)).toEqual([503, "authority_invalid"]);
		}
	});
});

describe("S06 provider output admission", () => {
	test("a detached authority buffer invalidates only its batch item", async () => {
		const harness = setup();
		const bytes = new Uint8Array(1);
		structuredClone(bytes.buffer, { transfer: [bytes.buffer] });
		harness.answer = ({ itemId }) =>
			itemId === "bad" ? { kind: "complete", bytes } : { resourceAttributes: { archived: false } };
		const { status, body } = await send(
			harness,
			batchPath(),
			batchEnvelope([
				{ id: "bad", check: item() },
				{ id: "good", check: item() },
			]),
		);
		expect(status).toBe(200);
		expect(body["results"]).toMatchObject([
			{ id: "bad", result: { kind: "no_decision", error: "authority_invalid" } },
			{ id: "good", result: { kind: "decision", code: "ALLOWED" } },
		]);
	});

	test("malformed provider results are authority_invalid", () => {
		const good = p1({});
		const getter = {
			get kind() {
				return "not_found";
			},
		};
		const proxy = new Proxy(new Uint8Array(1), {});
		const invalid: unknown[] = [
			null,
			undefined,
			"complete",
			[],
			{},
			{ kind: "complete" },
			{ kind: "complete", bytes: [1, 2] },
			{ kind: "complete", bytes: good.buffer },
			{ kind: "complete", bytes: new DataView(good.buffer) },
			{ kind: "complete", bytes: new Uint16Array(2) },
			{ kind: "complete", bytes: proxy },
			{ kind: "complete", bytes: good, extra: 1 },
			{ kind: "not_found", extra: 1 },
			{ kind: "unavailable", reason: "x" },
			{ kind: "partial", bytes: good },
			getter,
			Object.assign(Object.create({ inherited: true }), { kind: "not_found" }),
			{ [Symbol("kind")]: "not_found", kind: "not_found" },
			new Proxy(
				{ kind: "not_found" },
				{
					getPrototypeOf() {
						throw new Error("hostile trap");
					},
				},
			),
		];
		for (const value of invalid) expect(readProviderResult(value)).toEqual({ kind: "invalid" });
		expect(readProviderResult({ kind: "not_found" })).toEqual({ kind: "not_found" });
		expect(readProviderResult({ kind: "unavailable" })).toEqual({ kind: "unavailable" });
	});

	test("complete bytes are copied: a Buffer subclass is accepted and later mutation is invisible", () => {
		const source = Buffer.from(p1({ a: 1 }));
		const result = readProviderResult({ kind: "complete", bytes: source });
		source.fill(0x20);
		expect(result.kind).toBe("complete");
		const bytes = (result as { bytes: Uint8Array }).bytes;
		expect(bytes).not.toBe(source);
		expect(new TextDecoder().decode(bytes)).toBe('{"a":1}');
		expect(Object.getPrototypeOf(bytes)).toBe(Uint8Array.prototype);
	});

	test("partial or mismatched documents are authority_invalid", async () => {
		const harness = setup();
		type Patch = (document: Record<string, unknown>) => void;
		const set =
			(key: string, value: unknown): Patch =>
			(document) => {
				document[key] = value;
			};
		const setIn =
			(parent: string, key: string, value: unknown): Patch =>
			(document) => {
				(document[parent] as Record<string, unknown>)[key] = value;
			};
		const patches: Patch[] = [
			(document) => {
				delete document["binding"];
			},
			set("complete", false),
			set("extra", 1),
			set("authorityProfileId", "other-profile"),
			set("modelId", "model-other"),
			set("policyDigest", "0".repeat(64)),
			set("sourceRevision", ""),
			set("sourceRevision", "x".repeat(129)),
			set("observedAtMs", -1),
			set("observedAtMs", 1.5),
			set("observedAtMs", "1"),
			setIn("binding", "roles", []),
			setIn("binding", "assignments", {}),
			setIn("binding", "principals", {}),
			setIn("binding", "context", []),
			setIn("binding", "subject", { type: "user", id: "alice", roles: ["admin"] }),
			setIn("binding", "subject", { type: "user", id: "alice", attributes: [] }),
			setIn("binding", "subject", "alice"),
			set("binding", []),
			set("resource", null),
			setIn("resource", "ref", { type: "project" }),
			setIn("resource", "ancestors", {}),
			setIn("resource", "attributes", []),
			setIn("resource", "owner", "alice"),
		];
		for (const patch of patches) {
			harness.answer = () => ({ patch });
			expect(await outcome(harness)).toEqual([503, "authority_invalid"]);
		}
		harness.answer = () => ({ kind: "complete", bytes: p1([]) });
		expect(await outcome(harness)).toEqual([503, "authority_invalid"]);
	});

	test("optional binding members are admitted when well formed", async () => {
		const harness = setup();
		harness.answer = () => ({
			principals: [],
			context: { tenant: "acme" },
			subjectAttributes: { mfa: true },
		});
		expect(await outcome(harness)).toEqual([200, "ALLOWED"]);
	});

	test("a raw -0 observedAtMs is the instant zero, and is stale under a recent clock", async () => {
		const harness = setup();
		harness.answer = ((input: never) => {
			const text = JSON.stringify(documentObject(input, { observedAtMs: 123 }, harness.clock));
			return { kind: "complete", bytes: new TextEncoder().encode(text.replace(":123,", ":-0,")) };
		}) as never;
		expect(await outcome(harness)).toEqual([503, "authority_unavailable"]);
	});
});
