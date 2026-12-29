import { createHash } from "node:crypto";
import { isTransientFetchError } from "../io";
import { REGISTRY } from "./container/npm";
import { CheckError } from "./container/task";
import type { RegistryRecord } from "./plan";
import type { Reason } from "./reasons";

export const NPM = {
	version: "11.17.0",
	integrity:
		"sha512-PurxiZexEHDTE4SSaLI3ZrnbAGiZfeyUcQcxcP5D+hfytNAze/D1IzDuInTn9XVLIbAQUnQuSPXJx02LHjLvQw==",
};
const RETRY_DELAYS = [1000, 2000];

export type Network = {
	fetch: (url: string, init: RequestInit) => Promise<Response>;
	delay: (ms: number) => Promise<unknown>;
	signal: AbortSignal;
};

export async function readBody(
	response: Response,
	limit: number,
	oversized: Reason,
): Promise<Buffer> {
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	for await (const chunk of response.body ?? []) {
		bytes += chunk.length;
		if (bytes > limit) throw new CheckError(oversized);
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

/** Repeats an idempotent read after a transient fault only. Any other fault stops it at once. */
export async function readWithRetries<T>(
	network: Network,
	reasons: { refused: Reason; unavailable: Reason },
	read: () => Promise<{ value: T } | { transient: boolean }>,
): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		let transient: boolean;
		try {
			const result = await read();
			if ("value" in result) return result.value;
			transient = result.transient;
		} catch (error) {
			if (network.signal.aborted) throw network.signal.reason;
			if (error instanceof CheckError) throw error;
			transient = isTransientFetchError(error);
		}
		if (!transient) throw new CheckError(reasons.refused);
		const wait = RETRY_DELAYS[attempt];
		if (wait === undefined) throw new CheckError(reasons.unavailable);
		await network.delay(wait);
	}
}

/** Reads one registry path without following redirects, and retries only transient faults. */
export async function readRegistry(
	path: string,
	limits: { bytes: number; timeoutMs: number },
	network: Network,
): Promise<Buffer> {
	const reasons = { refused: "REGISTRY_REFUSED", unavailable: "REGISTRY_UNAVAILABLE" } as const;
	return readWithRetries(network, reasons, async () => {
		const response = await network.fetch(`${REGISTRY}${path}`, {
			redirect: "manual",
			credentials: "omit",
			signal: AbortSignal.any([network.signal, AbortSignal.timeout(limits.timeoutMs)]),
		});
		if (response.status === 200)
			return { value: await readBody(response, limits.bytes, "REGISTRY_REFUSED") };
		await response.body?.cancel();
		if (response.status === 404) throw new CheckError("REGISTRY_NOT_FOUND");
		return { transient: response.status === 429 || response.status >= 500 };
	});
}

export async function readLatest(name: string, network: Network): Promise<RegistryRecord> {
	try {
		const body = await readRegistry(
			`${encodeURIComponent(name)}/latest`,
			{ bytes: 1024 * 1024, timeoutMs: 15_000 },
			network,
		);
		return JSON.parse(body.toString("utf8"));
	} catch (error) {
		if (error instanceof CheckError) throw new CheckError(error.reason, name);
		if (error instanceof SyntaxError) throw new CheckError("REGISTRY_RECORD_MISMATCH", name);
		throw error;
	}
}

/** The npm release that installs and verifies, checked against its pinned integrity. */
export async function readNpmTarball(tool: typeof NPM, network: Network): Promise<Buffer> {
	const bytes = await readRegistry(
		`npm/-/npm-${tool.version}.tgz`,
		{ bytes: 8 * 1024 * 1024, timeoutMs: 60_000 },
		network,
	);
	if (`sha512-${createHash("sha512").update(bytes).digest("base64")}` !== tool.integrity)
		throw new CheckError("TOOL_INTEGRITY_MISMATCH");
	return bytes;
}
