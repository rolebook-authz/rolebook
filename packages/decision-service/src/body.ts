import { copyBytes } from "./grammar.js";
import { raceDeadline, swallow, type RequestClock, type Settled } from "./runtime.js";

export type BodyRead =
	| { readonly kind: "bytes"; readonly bytes: Uint8Array }
	| { readonly kind: "too_large" }
	| { readonly kind: "length_mismatch" }
	| { readonly kind: "stream_error" }
	| { readonly kind: "deadline" }
	| { readonly kind: "aborted" }
	| { readonly kind: "clock" };

type Chunk = { readonly done: boolean; readonly value?: unknown };

function release(reader: ReadableStreamDefaultReader<Uint8Array>): void {
	reader.cancel().catch(swallow);
}

/**
 * Streams at most `cap` bytes, counting the bytes actually received rather than trusting a
 * declared length. Stops at the first chunk that crosses `cap`, at a declared length the stream
 * contradicts, at the deadline or on abort, and cancels the stream in each case. Retained memory is
 * private copies of at most `cap` admitted bytes (in at most `cap` nonempty chunks) plus one
 * `total`-byte result.
 */
export async function readBoundedBody(
	body: ReadableStream<Uint8Array> | null,
	cap: number,
	declared: number | undefined,
	deadline: number,
	signal: AbortSignal,
	clock: RequestClock,
): Promise<BodyRead> {
	if (body === null)
		return declared === undefined || declared === 0
			? { kind: "bytes", bytes: new Uint8Array(0) }
			: { kind: "length_mismatch" };
	let reader: ReadableStreamDefaultReader<Uint8Array>;
	try {
		reader = body.getReader();
	} catch {
		return { kind: "stream_error" };
	}
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const work: Promise<Settled<Chunk>> = reader.read().then(
			(chunk): Settled<Chunk> => ({ ok: true, value: chunk }),
			(): Settled<Chunk> => ({ ok: false }),
		);
		const raced = await raceDeadline(work, deadline, signal, clock);
		if (raced.kind !== "settled") {
			release(reader);
			return raced;
		}
		if (!raced.result.ok) {
			release(reader);
			return { kind: "stream_error" };
		}
		const chunk = raced.result.value;
		if (chunk.done) break;
		// Copied now, before the next await, through the same internal-slot intrinsics as every
		// other byte input: a producer that reuses or mutates its buffer cannot rewrite bytes
		// already read, and a chunk larger than the remaining allowance is never copied.
		const copy = copyBytes(chunk.value, cap - total);
		if (copy === undefined) {
			release(reader);
			return { kind: "stream_error" };
		}
		if (copy === "too_large") {
			release(reader);
			return { kind: "too_large" };
		}
		// Empty chunks are skipped, so the retained list never has more entries than `cap` bytes.
		if (copy.length === 0) continue;
		total += copy.length;
		if (declared !== undefined && total > declared) {
			release(reader);
			return { kind: "length_mismatch" };
		}
		chunks.push(copy);
	}
	if (declared !== undefined && total !== declared) return { kind: "length_mismatch" };
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.length;
	}
	return { kind: "bytes", bytes };
}
