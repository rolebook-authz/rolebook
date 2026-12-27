import { describe, expect, test } from "bun:test";
import { resolveServerConfig } from "../src/config.js";
import { MAX_LINE_BYTES, serveMcp } from "../src/mcp/server.js";
import { BASE_URL, OWNER_TOKEN } from "./harness.js";

type Chunk = string | Uint8Array;
type Received = { readonly id: number; readonly text?: string };

const TOO_LARGE = {
	jsonrpc: "2.0",
	id: null,
	error: { code: -32600, message: "Message too large" },
};
const PARSE_ERROR = { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } };
const HIGH = "\uD83D";
const LOW = "\uDE00";
const EMOJI = HIGH + LOW;

const encode = (text: string) => new TextEncoder().encode(text);
const ok = (id: number) => ({ jsonrpc: "2.0", id, result: {} });
const ping = (id: number) => JSON.stringify({ jsonrpc: "2.0", id, method: "ping" });

/**
 * Feeds the chunks to the server. `events` records each chunk as it is read and each answer as it
 * is written, so a test can tell which chunk an answer belongs to.
 */
async function serve(chunks: readonly Chunk[]) {
	const raw: string[] = [];
	const received: Received[] = [];
	const events: (number | "answer")[] = [];
	async function* input() {
		for (const [index, chunk] of chunks.entries()) {
			events.push(index + 1);
			yield chunk;
		}
	}
	await serveMcp(
		{
			config: resolveServerConfig({ ROLEBOOK_URL: BASE_URL, ROLEBOOK_TOKEN: OWNER_TOKEN }),
			cwd: process.cwd(),
		},
		{
			input: input(),
			write: (line) => {
				events.push("answer");
				raw.push(line);
			},
		},
		async (message) => {
			received.push(message as Received);
			return ok((message as Received).id);
		},
	);
	return { raw, answers: raw.map((line) => JSON.parse(line)), received, events };
}

/** The start and end of a JSON-RPC message whose `text` value is filled in between them. */
const HEAD = '{"jsonrpc":"2.0","id":1,"method":"ping","text":"';
const TAIL = '"}';
const FRAME_BYTES = HEAD.length + TAIL.length;

/** A valid message of exactly `bytes` UTF-8 bytes: ASCII filler, then `end`. */
function message(bytes: number, end = ""): string {
	const filler = bytes - FRAME_BYTES - Buffer.byteLength(end, "utf8");
	return `${HEAD}${"a".repeat(filler)}${end}${TAIL}`;
}

function split<T extends Chunk>(value: T, count: number): T[] {
	const size = value.length / count;
	return Array.from(
		{ length: count },
		(_, index) => value.slice(Math.floor(index * size), Math.floor((index + 1) * size)) as T,
	);
}

/** Runs `action` and counts the calls to `Buffer.byteLength` made meanwhile. */
async function countByteLength<T>(action: () => Promise<T>) {
	const original = Buffer.byteLength;
	let calls = 0;
	Buffer.byteLength = ((...args: Parameters<typeof original>) => {
		calls += 1;
		return original(...args);
	}) as typeof original;
	try {
		return { value: await action(), calls };
	} finally {
		Buffer.byteLength = original;
	}
}

describe("work per fragment", () => {
	const text = message(MAX_LINE_BYTES);
	for (const [kind, whole] of [
		["string", text],
		["Uint8Array", encode(text)],
	] as const) {
		for (const count of [1, 16, 1_024, 16_384]) {
			test(`a line of the maximum size in ${count} ${kind} fragments is measured few times`, async () => {
				const chunks: Chunk[] = [...split<Chunk>(whole, count), "\n"];
				const { value, calls } = await countByteLength(() => serve(chunks));
				expect(value.raw).toEqual([`${JSON.stringify(ok(1))}\n`]);
				expect(value.received).toEqual([JSON.parse(text)]);
				expect(calls).toBeGreaterThan(0);
				expect(calls).toBeLessThanOrEqual(25);
			});
		}
	}
});

describe("characters split between chunks", () => {
	for (const at of [1, 2, 3]) {
		const cut = (text: string) => {
			const bytes = encode(text);
			const middle = encode(text.slice(0, text.indexOf(EMOJI))).length + at;
			return [bytes.slice(0, middle), bytes.slice(middle)];
		};

		test(`a four-byte character split ${at}+${4 - at} is decoded whole`, async () => {
			const { answers, received } = await serve([...cut(message(200, EMOJI)), "\n"]);
			expect(answers).toEqual([ok(1)]);
			expect(received[0]?.text?.endsWith(`a${EMOJI}`)).toBe(true);
		});

		test(`the size limit is exact for a character split ${at}+${4 - at}`, async () => {
			const largest = await serve([...cut(message(MAX_LINE_BYTES, EMOJI)), "\n"]);
			expect(largest.answers).toEqual([ok(1)]);
			expect(largest.received[0]?.text?.endsWith(`a${EMOJI}`)).toBe(true);

			const over = await serve([...cut(message(MAX_LINE_BYTES + 1, EMOJI)), "\n", `${ping(2)}\n`]);
			expect(over.answers).toEqual([TOO_LARGE, ok(2)]);
			expect(over.events).toEqual([1, 2, "answer", 3, 4, "answer"]);
		});
	}

	test("a surrogate pair split between strings is joined", async () => {
		const { answers, received } = await serve([`${HEAD}${HIGH}`, `${LOW}${TAIL}\n`]);
		expect(answers).toEqual([ok(1)]);
		expect(received[0]?.text).toBe(EMOJI);
	});

	// An unpaired high surrogate counts as three bytes until its low surrogate makes the pair four.
	test("a message of exactly the limit with a split surrogate pair is accepted", async () => {
		const text = message(MAX_LINE_BYTES, EMOJI);
		const middle = text.indexOf(LOW);
		const { answers, received } = await serve([text.slice(0, middle), text.slice(middle), "\n"]);
		expect(answers).toEqual([ok(1)]);
		expect(received[0]?.text?.endsWith(`a${EMOJI}`)).toBe(true);
	});

	test("a split surrogate pair that ends exactly at the limit is not refused for its size", async () => {
		const { answers, events } = await serve(["a".repeat(1_048_572) + HIGH, LOW, "\n"]);
		// The filler is not JSON, so a line that passes the size check gets a parse error.
		expect(answers).toEqual([PARSE_ERROR]);
		expect(events).toEqual([1, 2, 3, "answer"]);
	});

	test("a split surrogate pair that passes the limit when joined is refused then", async () => {
		const { answers, events } = await serve([
			"a".repeat(1_048_573) + HIGH,
			LOW,
			"\n",
			`${ping(2)}\n`,
		]);
		expect(answers).toEqual([TOO_LARGE, ok(2)]);
		expect(events).toEqual([1, 2, "answer", 3, 4, "answer"]);
	});

	test("an unpaired surrogate that passes the limit is refused at once", async () => {
		const { answers, events } = await serve([
			"a".repeat(1_048_574) + HIGH,
			LOW,
			"\n",
			`${ping(2)}\n`,
		]);
		expect(answers).toEqual([TOO_LARGE, ok(2)]);
		expect(events).toEqual([1, "answer", 2, 3, 4, "answer"]);
	});
});

describe("the size limit", () => {
	test("multi-byte text whose estimate passes the limit is measured and accepted", async () => {
		// Two bytes per character: the estimate of three passes the limit, the real size does not.
		const value = "é".repeat(400_000);
		const text = `${HEAD}${value}${TAIL}`;
		expect(text.length * 3).toBeGreaterThan(MAX_LINE_BYTES);
		for (const whole of [text, encode(text)]) {
			const { value: result, calls } = await countByteLength(() =>
				serve([...split<Chunk>(whole, 7), "\n"]),
			);
			expect(result.answers).toEqual([ok(1)]);
			expect(result.received[0]?.text).toBe(value);
			// More than the one check of the complete line.
			expect(calls).toBeGreaterThan(1);
		}
	});

	test("an oversized line is refused once and the next frames are answered", async () => {
		const part = "a".repeat(600_000);
		const { answers, events } = await serve([
			part,
			part,
			part,
			part,
			`${part}\n${ping(2)}\n`,
			`${ping(3)}\n`,
		]);
		expect(answers).toEqual([TOO_LARGE, ok(2), ok(3)]);
		expect(events).toEqual([1, 2, "answer", 3, 4, 5, "answer", 6, "answer"]);
	});

	test("an oversized line that never ends is refused once", async () => {
		const part = "a".repeat(600_000);
		const { answers, events } = await serve([part, part, part]);
		expect(answers).toEqual([TOO_LARGE]);
		expect(events).toEqual([1, 2, "answer", 3]);
	});

	test("an oversized frame inside a chunk does not affect its neighbours", async () => {
		const { answers } = await serve([
			`${ping(1)}\n${"a".repeat(MAX_LINE_BYTES + 1)}\n${ping(2)}\n`,
		]);
		expect(answers).toEqual([ok(1), TOO_LARGE, ok(2)]);
	});
});

describe("frames and the end of the input", () => {
	test("several frames in one chunk are answered in order, without the blank lines", async () => {
		const { answers } = await serve([
			`${ping(1)}\n\n  \t\r\n${ping(2)}\r\n${ping(3).slice(0, 10)}`,
			"",
			new Uint8Array(),
			`${ping(3).slice(10)}\n`,
		]);
		expect(answers).toEqual([ok(1), ok(2), ok(3)]);
	});

	test("a last message without a newline is answered", async () => {
		const { answers } = await serve([`${ping(1)}\n${ping(2).slice(0, 5)}`, ping(2).slice(5)]);
		expect(answers).toEqual([ok(1), ok(2)]);
	});

	test("an incomplete last character is flushed into the last line", async () => {
		// On its own the flushed replacement character is a line that is not JSON.
		const { answers } = await serve([encode(EMOJI).slice(0, 2)]);
		expect(answers).toEqual([PARSE_ERROR]);
	});

	test("the flushed character counts towards the size limit", async () => {
		const incomplete = encode(EMOJI).slice(0, 2);
		// The replacement character takes three bytes.
		const largest = await serve([encode("a".repeat(MAX_LINE_BYTES - 3)), incomplete]);
		expect(largest.answers).toEqual([PARSE_ERROR]);
		const over = await serve([encode("a".repeat(MAX_LINE_BYTES - 2)), incomplete]);
		expect(over.answers).toEqual([TOO_LARGE]);
	});
});
