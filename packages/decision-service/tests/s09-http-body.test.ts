import { afterEach, describe, expect, test } from "bun:test";
import { readBoundedBody } from "../src/body.js";
import { MonotonicFloor, RequestClock } from "../src/runtime.js";
import {
	BASE,
	batchEnvelope,
	batchPath,
	checkPath,
	chunkStream,
	cleanup,
	encoder,
	envelope,
	item,
	MEDIA,
	post,
	send,
	setup,
} from "./helpers.js";

afterEach(cleanup);

const BODY = (): Uint8Array<ArrayBuffer> => encoder.encode(JSON.stringify(envelope()));

describe("S09 routes", () => {
	test("query strings, path aliases and other spellings are unknown routes", async () => {
		const harness = setup();
		for (const path of [
			`${checkPath()}?`,
			`${checkPath()}?x=1`,
			`${checkPath()}/`,
			"/v1/scopes/acme//decisions:check",
			"//v1/scopes/acme/decisions:check",
			"/v1/scopes/%61cme/decisions:check",
			"/v1/scopes/acme/decisions%3Acheck",
			"/v1/scopes/acme/decisions:checkbatch",
			"/v1/scopes/acme/decisions:Check",
			"/v1/scopes/_acme/decisions:check",
			`/v1/scopes/${"a".repeat(65)}/decisions:check`,
			"/v2/scopes/acme/decisions:check",
			"/v1/scopes/acme/decisions",
			"/",
		]) {
			const { status, body, response } = await send(harness, path, envelope());
			expect([path, status, body["error"]]).toEqual([path, 404, "route_not_found"]);
			expect(response.headers.get("allow")).toBeNull();
		}
		expect(harness.verifier.calls).toHaveLength(0);
	});

	test("a 64-character scope id is a valid route segment", async () => {
		const harness = setup();
		const { status, body } = await send(harness, checkPath("a".repeat(64)), envelope());
		expect([status, body["error"]]).toEqual([403, "forbidden"]);
	});

	test("another method on an exact route is 405 with Allow: POST", async () => {
		const harness = setup();
		for (const method of ["GET", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"]) {
			const response = await harness.service.fetch(post(checkPath(), envelope(), { method }));
			expect(response.status).toBe(405);
			expect(response.headers.get("allow")).toBe("POST");
			if (method !== "HEAD")
				expect(((await response.json()) as Record<string, unknown>)["error"]).toBe(
					"method_not_allowed",
				);
		}
		const unknown = await harness.service.fetch(post("/nope", envelope(), { method: "GET" }));
		expect(unknown.status).toBe(404);
	});
});

describe("S09 fixed headers", () => {
	test("media type variants: exact, case, charset and spacing are accepted", async () => {
		const harness = setup();
		for (const type of [
			MEDIA,
			MEDIA.toUpperCase(),
			`${MEDIA}; charset=utf-8`,
			`${MEDIA};charset=UTF-8`,
			`${MEDIA} ;\tCharset="utf-8"`,
		])
			expect(
				(await send(harness, checkPath(), envelope(), { headers: { "content-type": type } }))
					.status,
			).toBe(200);
	});

	test("other media types and parameters are 415", async () => {
		const harness = setup();
		for (const type of [
			"application/json",
			`${MEDIA}; charset=utf-16`,
			`${MEDIA}; charset=utf-8; charset=utf-8`,
			`${MEDIA}; version=1`,
			`${MEDIA};`,
			`${MEDIA}; charset = utf-8`,
			`${MEDIA}x`,
		]) {
			const { status, body } = await send(harness, checkPath(), envelope(), {
				headers: { "content-type": type },
			});
			expect([type, status, body["error"]]).toEqual([type, 415, "unsupported_media"]);
		}
		const missing = await send(harness, checkPath(), envelope(), { omit: ["content-type"] });
		expect(missing.status).toBe(415);
		expect(harness.verifier.calls).toHaveLength(0);
	});

	test("Content-Encoding must be absent or identity", async () => {
		const harness = setup();
		expect(
			(
				await send(harness, checkPath(), envelope(), {
					headers: { "content-encoding": "identity" },
				})
			).status,
		).toBe(200);
		for (const encoding of ["gzip", "br", "identity, gzip"]) {
			const { status, body } = await send(harness, checkPath(), envelope(), {
				headers: { "content-encoding": encoding },
			});
			expect([status, body["error"]]).toEqual([415, "unsupported_media"]);
		}
	});

	test("an invalid Content-Length is 400 and an oversized one is 413, before authentication", async () => {
		const harness = setup();
		for (const [length, status, error] of [
			["abc", 400, "malformed_input"],
			["-1", 400, "malformed_input"],
			["1.0", 400, "malformed_input"],
			["10, 10", 400, "malformed_input"],
			["65537", 413, "request_too_large"],
			["99999999999999999999999", 413, "request_too_large"],
		] as const) {
			const result = await send(harness, checkPath(), chunkStream([BODY()]), {
				headers: { "content-length": length },
				token: null,
			});
			expect([length, result.status, result.body["error"]]).toEqual([length, status, error]);
		}
		expect(harness.verifier.calls).toHaveLength(0);
	});

	test("malformed Authorization fields are 401 without calling the verifier", async () => {
		const harness = setup();
		for (const token of [
			"Basic YWxpY2U6cGFzcw==",
			"Bearer",
			"Bearer ",
			"Bearer  alice-token",
			"Bearer alice token",
			"Bearer ===",
			"Bearer a=b",
			"Bearer alice-token, Bearer other",
			"Bearer\talice-token",
			"Token alice-token",
			`Bearer ${"a".repeat(8186)}`,
		]) {
			const { status, body, response } = await send(harness, checkPath(), envelope(), { token });
			expect([status, body["error"]]).toEqual([401, "unauthenticated"]);
			expect(response.headers.get("www-authenticate")).toBe("Bearer");
		}
		expect(harness.verifier.calls).toHaveLength(0);
		// 8192 bytes exactly is within the cap and reaches the verifier.
		await send(harness, checkPath(), envelope(), { token: `Bearer ${"a".repeat(8185)}` });
		expect(harness.verifier.calls).toHaveLength(1);
		// Padding after a token character is admitted by the grammar.
		await send(harness, checkPath(), envelope(), { token: "Bearer YWJj==" });
		expect(harness.verifier.calls).toHaveLength(2);
	});

	test("a duplicated Authorization header is coalesced by Fetch and refused", async () => {
		const harness = setup();
		const headers = new Headers({ "content-type": MEDIA });
		headers.append("authorization", "Bearer alice-token");
		headers.append("authorization", "Bearer alice-token");
		const response = await harness.service.fetch(
			new Request(BASE + checkPath(), { method: "POST", headers, body: BODY() }),
		);
		expect(response.status).toBe(401);
	});
});

describe("S09 body streaming and precedence", () => {
	test("a streamed body without Content-Length is accepted", async () => {
		const harness = setup();
		const bytes = BODY();
		const halves = [bytes.subarray(0, 10), bytes.subarray(10)];
		const { status } = await send(harness, checkPath(), chunkStream(halves), {
			omit: ["content-length"],
		});
		expect(status).toBe(200);
	});

	test("a Content-Length that disagrees with the stream is malformed", async () => {
		const harness = setup();
		const bytes = BODY();
		for (const declared of [bytes.length - 1, bytes.length + 1, 0]) {
			const { status, body } = await send(harness, checkPath(), chunkStream([bytes]), {
				headers: { "content-length": String(declared) },
			});
			expect([declared, status, body["error"]]).toEqual([declared, 400, "malformed_input"]);
		}
		expect(
			(
				await send(harness, checkPath(), chunkStream([bytes]), {
					headers: { "content-length": String(bytes.length) },
				})
			).status,
		).toBe(200);
		expect(
			(
				await send(harness, checkPath(), chunkStream([bytes]), {
					headers: { "content-length": `000${bytes.length}` },
				})
			).status,
		).toBe(200);
	});

	test("an overflowing stream is 413 at the first chunk past the cap", async () => {
		const harness = setup();
		let pulls = 0;
		const chunk = new Uint8Array(8192).fill(0x20);
		const endless = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulls++;
				controller.enqueue(chunk);
			},
		});
		const { status, body } = await send(harness, checkPath(), endless);
		expect([status, body["error"]]).toEqual([413, "request_too_large"]);
		// 64 KiB / 8 KiB = 8 chunks fit; reading stops at the 9th plus whatever was pre-pulled.
		expect(pulls).toBeLessThan(16);
	});

	test("authentication failure outranks a malformed or oversized body", async () => {
		const harness = setup();
		const malformed = await send(harness, checkPath(), "{nope", { token: null });
		expect(malformed.status).toBe(401);
		// Streamed, so the size breach is only discoverable by reading, which a 401 never does.
		const large = await send(
			harness,
			checkPath(),
			chunkStream([new Uint8Array(70000).fill(0x20)]),
			{
				token: "Bearer nobody",
			},
		);
		expect(large.status).toBe(401);
	});

	test("a body that was already consumed is malformed", async () => {
		const harness = setup();
		const request = post(checkPath(), envelope());
		await request.text();
		const response = await harness.service.fetch(request);
		expect(response.status).toBe(400);
	});

	test("duplicate batch ids are malformed and call no provider", async () => {
		const harness = setup();
		const { status, body } = await send(
			harness,
			batchPath(),
			batchEnvelope([
				{ id: "same", check: item() },
				{ id: "same", check: item() },
			]),
		);
		expect([status, body["error"]]).toEqual([400, "malformed_input"]);
		for (const id of ["", "x".repeat(65), "has space", 7]) {
			const bad = await send(harness, batchPath(), batchEnvelope([{ id, check: item() }]));
			expect(bad.status).toBe(400);
		}
		expect(harness.calls).toHaveLength(0);
	});

	test("invalid request selectors are malformed before authority loads", async () => {
		const harness = setup();
		for (const check of [
			item({ field: "" }),
			item({ field: "a..b" }),
			item({ field: "a.constructor" }),
			item({ field: null }),
			item({ action: "*" }),
			item({ action: "read:all" }),
			item({ subject: { type: "user", id: "" } }),
			item({ subject: { type: "user", id: "x".repeat(129) } }),
			item({ subject: { type: "1user", id: "a" } }),
			item({ subject: { type: "prototype", id: "a" } }),
			item({ resource: { type: "project", id: "p1", extra: 1 } }),
			item({ resource: "project:p1" }),
		]) {
			const { status, body } = await send(harness, checkPath(), envelope(check));
			expect([status, body["error"]]).toEqual([400, "malformed_input"]);
		}
		expect(harness.calls).toHaveLength(0);
	});
});

describe("S09 bounded body reader", () => {
	const clock = (): RequestClock =>
		new RequestClock(
			() => 0,
			() => 0,
			new MonotonicFloor(),
		);

	test("it cancels the stream when it stops early", async () => {
		let cancelled = false;
		// An open stream: after its two chunks it neither closes nor errors, so cancellation is
		// the only way it ends. (A stream that already closed has nothing left to cancel.)
		const stream = chunkStream([new Uint8Array(10), new Uint8Array(10)], {
			hang: true,
			onCancel: () => {
				cancelled = true;
			},
		});
		const result = await readBoundedBody(
			stream,
			15,
			undefined,
			100,
			new AbortController().signal,
			clock(),
		);
		expect(result).toEqual({ kind: "too_large" });
		await new Promise((resolve) => setTimeout(resolve, 1));
		expect(cancelled).toBe(true);
	});

	test("non-byte chunks and stream errors are stream errors", async () => {
		const text = new ReadableStream({
			pull(controller) {
				controller.enqueue("text");
			},
		}) as unknown as ReadableStream<Uint8Array>;
		expect(
			await readBoundedBody(text, 100, undefined, 100, new AbortController().signal, clock()),
		).toEqual({
			kind: "stream_error",
		});
		const failing = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.error(new Error("connection reset"));
			},
		});
		expect(
			await readBoundedBody(failing, 100, undefined, 100, new AbortController().signal, clock()),
		).toEqual({
			kind: "stream_error",
		});
	});

	test("a null body is empty unless a nonzero length was declared", async () => {
		const signal = new AbortController().signal;
		const empty = await readBoundedBody(null, 100, undefined, 100, signal, clock());
		expect(empty).toEqual({ kind: "bytes", bytes: new Uint8Array(0) });
		expect(await readBoundedBody(null, 100, 0, 100, signal, clock())).toEqual({
			kind: "bytes",
			bytes: new Uint8Array(0),
		});
		expect(await readBoundedBody(null, 100, 5, 100, signal, clock())).toEqual({
			kind: "length_mismatch",
		});
	});

	test("empty chunks are skipped and never count as bytes", async () => {
		const empties = Array.from({ length: 1000 }, () => new Uint8Array(0));
		const stream = chunkStream([...empties, Uint8Array.of(0x41), ...empties]);
		const result = await readBoundedBody(stream, 1, 1, 100, new AbortController().signal, clock());
		expect(result).toEqual({ kind: "bytes", bytes: Uint8Array.of(0x41) });
		const none = await readBoundedBody(
			chunkStream(empties),
			0,
			0,
			100,
			new AbortController().signal,
			clock(),
		);
		expect(none).toEqual({ kind: "bytes", bytes: new Uint8Array(0) });
	});

	test("admitted bytes are copied before the next read: a reused producer buffer cannot rewrite them", async () => {
		const shared = new Uint8Array(2);
		const parts = [Uint8Array.of(0x61, 0x62), Uint8Array.of(0x63, 0x64), Uint8Array.of(0x65, 0x66)];
		let next = 0;
		// highWaterMark 0: the source is pulled only for an outstanding read, so each refill of the
		// shared buffer happens after the reader received the previous chunk and before it reads on.
		const stream = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					const part = parts[next++];
					if (part === undefined) {
						shared.fill(0x7a);
						controller.close();
						return;
					}
					shared.set(part);
					controller.enqueue(shared);
				},
			},
			{ highWaterMark: 0 },
		);
		const result = await readBoundedBody(
			stream,
			100,
			6,
			100,
			new AbortController().signal,
			clock(),
		);
		expect(result.kind).toBe("bytes");
		const bytes = (result as { bytes: Uint8Array }).bytes;
		expect(new TextDecoder().decode(bytes)).toBe("abcdef");
		expect(bytes.buffer).not.toBe(shared.buffer);
	});

	test("a single chunk larger than the remaining allowance is refused without being retained", async () => {
		const result = await readBoundedBody(
			chunkStream([new Uint8Array(4), new Uint8Array(7)], { hang: true }),
			10,
			undefined,
			100,
			new AbortController().signal,
			clock(),
		);
		expect(result).toEqual({ kind: "too_large" });
	});

	test("a stream that cannot be read is a stream error", async () => {
		const locked = chunkStream([new Uint8Array(1)]);
		locked.getReader();
		expect(
			await readBoundedBody(locked, 100, undefined, 100, new AbortController().signal, clock()),
		).toEqual({
			kind: "stream_error",
		});
	});

	test("an aborted read stops at once", async () => {
		const controller = new AbortController();
		controller.abort();
		const result = await readBoundedBody(
			chunkStream([], { hang: true }),
			100,
			undefined,
			100,
			controller.signal,
			clock(),
		);
		expect(result).toEqual({ kind: "aborted" });
	});
});
