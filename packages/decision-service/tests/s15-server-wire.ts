import { readFileSync } from "node:fs";
import { connect as connectNet, type Socket } from "node:net";
import { connect as connectTls, type ConnectionOptions } from "node:tls";
import type { WireResponse } from "./fixtures/sdk-response-parser.js";

// A byte-exact HTTP/1.1 client for the server tests: Fetch clients would merge duplicate headers
// and normalize targets before they ever reach the wire, which is exactly what these tests probe.

const TLS_DIR = new URL("./fixtures/tls/", import.meta.url);
/** Test-only PEM fixtures (throwaway CA, server and client certificates). Never use elsewhere. */
export const pem = (name: string): string => readFileSync(new URL(name, TLS_DIR), "utf8");

export interface RawResponse {
	readonly status: number;
	readonly headers: ReadonlyMap<string, string>;
	readonly body: string;
}

export function asWire(response: RawResponse): WireResponse {
	return {
		status: response.status,
		headers: { get: (name) => response.headers.get(name.toLowerCase()) ?? null },
		body: response.body,
	};
}

export class RawClient {
	readonly socket: Socket;
	#buffer = Buffer.alloc(0);
	#closed = false;
	#wake: (() => void) | undefined;
	readonly closed: Promise<void>;

	private constructor(socket: Socket) {
		this.socket = socket;
		socket.on("data", (chunk: Buffer) => {
			this.#buffer = Buffer.concat([this.#buffer, chunk]);
			this.#wake?.();
		});
		socket.on("error", () => undefined);
		this.closed = new Promise((resolve) => {
			socket.once("close", () => {
				this.#closed = true;
				this.#wake?.();
				resolve();
			});
		});
	}

	static connect(port: number, tls?: ConnectionOptions): Promise<RawClient> {
		return new Promise((resolve, reject) => {
			const socket =
				tls === undefined
					? connectNet(port, "127.0.0.1")
					: connectTls({ host: "127.0.0.1", port, servername: "localhost", ...tls });
			socket.once(tls === undefined ? "connect" : "secureConnect", () =>
				resolve(new RawClient(socket)),
			);
			socket.once("error", reject);
		});
	}

	write(data: string | Uint8Array): void {
		this.socket.write(data);
	}

	#parse(): RawResponse | undefined {
		const end = this.#buffer.indexOf("\r\n\r\n");
		if (end < 0) return undefined;
		const lines = this.#buffer.subarray(0, end).toString("latin1").split("\r\n");
		const status = Number((lines[0] as string).split(" ")[1]);
		const headers = new Map<string, string>();
		for (const line of lines.slice(1)) {
			const colon = line.indexOf(":");
			headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
		}
		const length = Number(headers.get("content-length") ?? "0");
		if (this.#buffer.length < end + 4 + length) return undefined;
		const body = this.#buffer.subarray(end + 4, end + 4 + length).toString("utf8");
		this.#buffer = this.#buffer.subarray(end + 4 + length);
		return { status, headers, body };
	}

	/** The next complete response; rejects when the connection closes first. */
	async next(timeoutMs = 4000): Promise<RawResponse> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const parsed = this.#parse();
			if (parsed !== undefined) return parsed;
			if (this.#closed) throw new Error("connection closed");
			if (Date.now() > deadline) throw new Error("no response in time");
			await new Promise<void>((resolve) => {
				this.#wake = resolve;
				setTimeout(resolve, 20);
			});
		}
	}

	destroy(): void {
		this.socket.destroy();
	}
}

/** Formats one request. `headers` are written verbatim and in order; nothing is added. */
export function http1(
	method: string,
	target: string,
	headers: readonly (readonly [string, string])[],
	body = "",
): string {
	const lines = [
		`${method} ${target} HTTP/1.1`,
		...headers.map(([name, value]) => `${name}: ${value}`),
	];
	return `${lines.join("\r\n")}\r\n\r\n${body}`;
}

/** One request on a fresh connection, then the connection is closed. */
export async function exchange(
	port: number,
	payload: string | Uint8Array,
	tls?: ConnectionOptions,
): Promise<RawResponse> {
	const client = await RawClient.connect(port, tls);
	try {
		client.write(payload);
		return await client.next();
	} finally {
		client.destroy();
	}
}
