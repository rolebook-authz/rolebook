import { parseStrictJson } from "@rolebook/http";

function declaredLength(request: Request): number | undefined {
	const header = request.headers.get("content-length");
	if (header === null || !/^[0-9]+$/.test(header)) return undefined;
	const value = Number(header);
	return Number.isSafeInteger(value) ? value : undefined;
}

async function readStream(
	body: ReadableStream<Uint8Array>,
	maxBodyBytes: number,
): Promise<Uint8Array | undefined> {
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > maxBodyBytes) {
			await reader.cancel();
			return undefined;
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

export async function readBoundedBody(
	request: Request,
	maxBodyBytes: number,
): Promise<{ readonly ok: true; readonly bytes: Uint8Array } | { readonly ok: false }> {
	const declared = declaredLength(request);
	if (declared !== undefined && declared > maxBodyBytes) return { ok: false };
	if (request.body === null) return { ok: true, bytes: new Uint8Array() };
	const bytes = await readStream(request.body, maxBodyBytes);
	if (bytes === undefined) return { ok: false };
	return { ok: true, bytes };
}

/** Why a body could not be read as JSON: over the limit, not UTF-8, or not JSON. */
export type JsonBodyFailure = "too-large" | "utf8" | "json";

/**
 * Read the body within `maxBodyBytes`, decode it as strict UTF-8, and parse it as strict JSON (no
 * duplicate object keys, nesting of at most 64). The limit is enforced while reading, before any
 * byte is decoded or parsed.
 */
export async function readJsonBody(
	request: Request,
	maxBodyBytes: number,
): Promise<
	| { readonly ok: true; readonly value: unknown }
	| { readonly ok: false; readonly failure: JsonBodyFailure }
> {
	const body = await readBoundedBody(request, maxBodyBytes);
	if (!body.ok) return { ok: false, failure: "too-large" };
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(body.bytes);
	} catch {
		return { ok: false, failure: "utf8" };
	}
	// Strict JSON: a duplicate object key is refused rather than read last-wins, so
	// `{"action":"read","action":"delete"}` can never mean something other than what a strict
	// reader (a proxy, an audit log, the native SDKs) sees. Nesting deeper than 64 is refused too.
	const parsed = parseStrictJson(text);
	return parsed.ok ? { ok: true, value: parsed.value } : { ok: false, failure: "json" };
}
