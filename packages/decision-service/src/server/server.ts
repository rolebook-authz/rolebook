import { randomBytes as nodeRandomBytes } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import type { IncomingMessage, Server as HttpServer, ServerResponse } from "node:http";
import { createServer as createNetServer } from "node:net";
import type { AddressInfo, Server as NetServer, Socket } from "node:net";
import { createServer as createTlsServer } from "node:tls";
import { REQUEST_ID_BYTES } from "../constants.js";
import { lowerHex } from "../grammar.js";
import { noDecisionResponse, noRequestIdFault } from "../http.js";
import { readPeerCertificate } from "../transport.js";
import type { ErrorCode, VerifiedPeerCertificate } from "../types.js";
import {
	PROMETHEUS_CONTENT_TYPE,
	ServerMetrics,
	type DecisionServerEvent,
	type DecisionServerRoute,
} from "./metrics.js";
import {
	normalizeAddress,
	readOptions,
	type CreateDecisionServerOptions,
	type ResolvedOptions,
} from "./options.js";
import { peerCertificateFromSocket } from "./peer.js";
import { acceptableTarget, FORBIDDEN_METHODS, readRawHeaders } from "./request.js";

/** The fixed origin of every `Request` handed to the service. The `Host` header is never used. */
const ORIGIN = "http://decision-service.invalid";
const CHECK = /^\/v1\/scopes\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/decisions:check$/;
const CHECK_BATCH = /^\/v1\/scopes\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/decisions:checkBatch$/;

export interface DecisionServerAddress {
	readonly address: string;
	readonly family: string;
	readonly port: number;
}

export interface DecisionServer {
	/** Binds the listener. Defaults: port 8443, host 127.0.0.1. Resolves with the bound address. */
	listen(options?: {
		readonly port?: number;
		readonly host?: string;
	}): Promise<DecisionServerAddress>;
	/**
	 * Graceful shutdown, idempotent: stops accepting, turns `/readyz` not-ready, closes idle
	 * connections, waits up to `drainTimeoutMs` for in-flight requests, destroys what remains and
	 * finally closes the service.
	 */
	close(): Promise<void>;
}

function pemBuffer(value: string | Uint8Array): string | Buffer {
	return typeof value === "string" ? value : Buffer.from(value);
}

interface Exchange {
	counted: boolean;
	answered: boolean;
	readyWaiter?: (ready: boolean) => void;
}

/**
 * Unanswered requests one connection may have open at once; a pipelined request past it is refused
 * 503 and the connection closes. A quarter of `maxInFlight`, at most 8 and at least 2, so no single
 * connection can take every slot unless `maxInFlight` is itself 1 or 2.
 */
export function maxPipelined(maxInFlight: number): number {
	return Math.max(2, Math.min(8, Math.floor(maxInFlight / 4)));
}

interface Connection {
	/** The release callback of every request whose answer has not left the socket, oldest first. */
	readonly open: Set<() => void>;
	/** Starts the delivery deadline of a written answer, by its release callback, until it starts. */
	readonly written: Map<() => void, () => void>;
	watchdog: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Starts the delivery deadline of the oldest open request once its answer is written. Answers leave
 * a connection in request order, so the ones behind it are not being sent yet.
 */
function startDelivery(connection: Connection): void {
	for (const oldest of connection.open) {
		const start = connection.written.get(oldest);
		connection.written.delete(oldest);
		start?.();
		return;
	}
}

interface CountedBody {
	readonly stream: ReadableStream<Uint8Array>;
	/** Stops forwarding; remaining bytes are still read, counted and discarded. */
	discard(): void;
}

/**
 * Counts request body bytes on the wire whether or not anyone reads them, so a body the service
 * never consumed (and Node drains on keep-alive) is bounded too. Crossing `cap` calls `overflow`.
 */
function countedBody(request: IncomingMessage, cap: number, overflow: () => void): CountedBody {
	let received = 0;
	let open = true;
	let overflowed = false;
	let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
	const settle = (action: (target: ReadableStreamDefaultController<Uint8Array>) => void): void => {
		if (!open) return;
		open = false;
		action(controller as ReadableStreamDefaultController<Uint8Array>);
	};
	const stream = new ReadableStream<Uint8Array>({
		start(target) {
			controller = target;
		},
		pull() {
			request.resume();
		},
		cancel() {
			// The reader has already closed the stream. Keep draining and counting wire bytes.
			open = false;
			request.resume();
		},
	});
	request.on("data", (chunk: Buffer) => {
		received += chunk.length;
		if (received > cap) {
			settle((target) => target.error(new RangeError("request body too large")));
			if (!overflowed) {
				overflowed = true;
				overflow();
			}
			return;
		}
		if (!open) return;
		(controller as ReadableStreamDefaultController<Uint8Array>).enqueue(new Uint8Array(chunk));
		if (((controller as ReadableStreamDefaultController<Uint8Array>).desiredSize ?? 0) <= 0)
			request.pause();
	});
	request.once("end", () => settle((target) => target.close()));
	const unavailable = (target: ReadableStreamDefaultController<Uint8Array>): void =>
		target.error(new Error("request body unavailable"));
	request.once("error", () => settle(unavailable));
	return {
		stream,
		discard: () => {
			settle(unavailable);
			request.resume();
		},
	};
}

class Server implements DecisionServer {
	readonly #options: ResolvedOptions;
	readonly #http: HttpServer;
	readonly #listener: NetServer;
	readonly #metrics = new ServerMetrics();
	/** HTTP-level connections (the TLS socket under TLS) and their open requests. */
	readonly #connections = new Map<Socket, Connection>();
	/** Every accepted TCP socket, including TLS handshakes still in progress. */
	readonly #raw = new Set<Socket>();
	readonly #maxPipelined: number;
	#inFlight = 0;
	#startup: Promise<DecisionServerAddress> | undefined;
	#closing = false;
	#closed: Promise<void> | undefined;
	#drained: (() => void) | undefined;
	/** The one in-flight readiness callback invocation shared by concurrent `/readyz` callers. */
	#readiness: Promise<boolean> | undefined;
	/** Pending `/readyz` callers; shutdown answers them not-ready at once. */
	readonly #readyWaiters = new Set<(ready: boolean) => void>();
	/**
	 * A socket or accept error after listening must not crash the process. It is only counted:
	 * the error object's text never reaches logs or metrics.
	 */
	readonly #listenerError = (): void => this.#metrics.listenerError();

	constructor(options: ResolvedOptions) {
		this.#options = options;
		this.#maxPipelined = maxPipelined(options.maxInFlight);
		this.#http = createHttpServer(
			{
				maxHeaderSize: options.maxHeaderBytes,
				keepAliveTimeout: options.keepAliveTimeoutMs,
				headersTimeout: options.headersTimeoutMs,
				requestTimeout: options.headersTimeoutMs + options.requestDeadlineMs,
				joinDuplicateHeaders: false,
			},
			(request, response) => void this.#handle(request, response),
		);
		// 0 disables Node's field-count cut, which silently truncates `rawHeaders` and would hide a
		// repeated singleton or proxy field past it. `readRawHeaders` refuses too many fields instead;
		// `maxHeaderSize` still bounds the header block's bytes.
		this.#http.maxHeadersCount = 0;
		// The HTTP parser always runs on sockets this listener hands over, in plain and TLS mode
		// alike, so both modes share one code path. Under TLS the TLSSocket carries the verified
		// peer certificate; Bun and Node expose it there.
		const accept = (socket: Socket): void => {
			const connection: Connection = { open: new Set(), written: new Map(), watchdog: undefined };
			this.#connections.set(socket, connection);
			this.#arm(socket, options.headersTimeoutMs);
			socket.once("close", () => {
				this.#disarm(socket);
				this.#connections.delete(socket);
				// On Node.js 24 before 24.16.0, Node.js 25 and Node.js 26.0, an answer still queued
				// behind another one never emits "close" when the socket closes (nodejs/node#62534).
				for (const release of connection.open) release();
			});
			this.#http.emit("connection", socket);
		};
		const tls = options.tls;
		this.#listener =
			tls === undefined
				? createNetServer(accept)
				: createTlsServer(
						{
							key: pemBuffer(tls.key),
							cert: pemBuffer(tls.cert),
							...(tls.ca === undefined
								? {}
								: { ca: (Array.isArray(tls.ca) ? tls.ca : [tls.ca]).map(pemBuffer) }),
							requestCert: tls.requestCert === true,
							// Always on: an unverified certificate never completes the handshake.
							rejectUnauthorized: true,
							minVersion: tls.minVersion as "TLSv1.2" | "TLSv1.3",
							handshakeTimeout: options.headersTimeoutMs,
						},
						accept as (socket: unknown) => void,
					);
		this.#listener.on("connection", (socket: Socket) => {
			this.#raw.add(socket);
			socket.once("close", () => this.#raw.delete(socket));
		});
	}

	/** Destroys a connection that has not completed a request's headers within `ms`. */
	#arm(socket: Socket, ms: number): void {
		const connection = this.#connections.get(socket) as Connection;
		clearTimeout(connection.watchdog);
		connection.watchdog = setTimeout(() => socket.destroy(), ms);
		connection.watchdog.unref();
	}

	#disarm(socket: Socket): void {
		clearTimeout(this.#connections.get(socket)?.watchdog);
	}

	listen(
		options: { readonly port?: number; readonly host?: string } = {},
	): Promise<DecisionServerAddress> {
		if (this.#startup !== undefined || this.#closed !== undefined)
			return Promise.reject(new Error("createDecisionServer: listen() was already called"));
		const { promise, resolve, reject } = Promise.withResolvers<DecisionServerAddress>();
		// Record startup before even reading the caller's options, which can run getters.
		this.#startup = promise;
		this.#listener.once("error", reject);
		try {
			this.#listener.listen(options.port ?? 8443, options.host ?? "127.0.0.1", () => {
				this.#listener.on("error", this.#listenerError);
				this.#listener.removeListener("error", reject);
				const bound = this.#listener.address() as AddressInfo;
				resolve(Object.freeze({ address: bound.address, family: bound.family, port: bound.port }));
			});
		} catch (error) {
			this.#listener.removeListener("error", reject);
			reject(error);
		}
		return promise;
	}

	close(): Promise<void> {
		this.#closed ??= this.#shutdown();
		return this.#closed;
	}

	async #shutdown(): Promise<void> {
		this.#closing = true;
		for (const answer of this.#readyWaiters) answer(false);
		// A pending bind can still succeed. Startup failures belong to the listen() caller.
		if (this.#startup !== undefined) await this.#startup.catch(() => undefined);
		const stopped = new Promise<void>((resolve) => {
			if (this.#listener.listening) this.#listener.close(() => resolve());
			else resolve();
		});
		for (const [socket, connection] of this.#connections)
			if (connection.open.size === 0) socket.destroy();
		// Let the not-ready answers just written reach their sockets before anything is destroyed.
		await new Promise<void>((resolve) => setImmediate(resolve));
		if (this.#inFlight > 0)
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, this.#options.drainTimeoutMs);
				this.#drained = () => {
					clearTimeout(timer);
					resolve();
				};
			});
		for (const socket of this.#raw) socket.destroy();
		for (const socket of this.#connections.keys()) socket.destroy();
		await stopped;
		// A readiness callback still running is waited for, bounded, so it is not left dangling.
		const readiness = this.#readiness;
		if (readiness !== undefined) await this.#bounded(readiness);
		await this.#options.service.close();
	}

	#classify(target: string, method: string): DecisionServerRoute {
		if (CHECK.test(target)) return "check";
		if (CHECK_BATCH.test(target)) return "checkBatch";
		if (method === "GET" && target === "/healthz") return "healthz";
		if (method === "GET" && target === "/readyz") return "readyz";
		if (method === "GET" && target === "/metrics" && this.#options.prometheus) return "metrics";
		return "other";
	}

	#record(event: DecisionServerEvent): void {
		this.#metrics.record(event);
		const observe = this.#options.observe;
		if (observe === undefined) return;
		try {
			const returned = observe(Object.freeze(event)) as { then?: unknown } | undefined;
			if (typeof returned?.then === "function")
				(returned as Promise<unknown>).then(undefined, () => undefined);
		} catch {
			// An observability hook can never change a response.
		}
	}

	async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const started = performance.now();
		const socket = request.socket;
		const connection = this.#connections.get(socket) as Connection;
		this.#disarm(socket);
		const target = request.url as string;
		const method = request.method as string;
		const route = this.#classify(target, method);
		const exchange: Exchange = { counted: false, answered: false };
		const abort = new AbortController();
		const deadline = setTimeout(() => abort.abort(), this.#options.requestDeadlineMs);
		const body = countedBody(request, this.#options.maxBodyBytes, () => {
			abort.abort();
			if (exchange.answered) socket.destroy();
			else void this.#refuse(response, exchange, "request_too_large", true);
		});
		let flush: ReturnType<typeof setTimeout> | undefined;
		// Runs once, on whichever comes first: the response's "close" or the connection's.
		const release = (): void => {
			if (!connection.open.delete(release)) return;
			exchange.readyWaiter?.(false);
			connection.written.delete(release);
			clearTimeout(deadline);
			clearTimeout(flush);
			// Whatever the service left unread is still drained, counted and capped.
			body.discard();
			if (!response.writableFinished) abort.abort();
			if (connection.open.size === 0 && this.#connections.has(socket))
				this.#arm(socket, this.#options.keepAliveTimeoutMs + this.#options.headersTimeoutMs);
			if (exchange.counted) {
				this.#inFlight--;
				if (this.#inFlight === 0) this.#drained?.();
			}
			this.#record({
				route,
				status: response.headersSent ? response.statusCode : 0,
				durationMs: performance.now() - started,
			});
			startDelivery(connection);
		};
		connection.open.add(release);
		response.once("close", release);
		try {
			if (connection.open.size > this.#maxPipelined)
				await this.#refuse(response, exchange, "service_busy", true);
			else await this.#route(request, response, exchange, route, abort.signal, body);
		} catch {
			await this.#refuse(response, exchange, "internal_fault");
		}
		// The answer is written, but its slot is only freed once it leaves the socket. A peer that
		// stops reading would hold it forever: Node has no timeout for sending. The deadline starts
		// once every earlier answer on the connection has left, so it never cuts one of those short.
		if (!connection.open.has(release)) return;
		connection.written.set(release, () => {
			flush = setTimeout(() => socket.destroy(), this.#options.requestDeadlineMs);
			flush.unref();
		});
		startDelivery(connection);
	}

	async #route(
		request: IncomingMessage,
		response: ServerResponse,
		exchange: Exchange,
		route: DecisionServerRoute,
		signal: AbortSignal,
		body: CountedBody,
	): Promise<void> {
		const options = this.#options;
		if (route === "healthz") return this.#plain(response, exchange, 200, "ok\n");
		if (route === "readyz") {
			const ready = await this.#ready(exchange);
			return this.#plain(response, exchange, ready ? 200 : 503, ready ? "ready\n" : "not ready\n");
		}
		if (route === "metrics") {
			const text = this.#metrics.render(this.#inFlight, options.service.decisionTelemetryMetrics);
			return this.#plain(response, exchange, 200, text, false, PROMETHEUS_CONTENT_TYPE);
		}
		const target = request.url as string;
		const method = request.method as string;
		if (!acceptableTarget(target)) return this.#refuse(response, exchange, "route_not_found");
		if (FORBIDDEN_METHODS.has(method))
			return this.#refuse(
				response,
				exchange,
				route === "other" ? "route_not_found" : "method_not_allowed",
			);
		const raw = readRawHeaders(request.rawHeaders, options.proxy?.header);
		if (raw.kind === "too_many_fields")
			return this.#plain(response, exchange, 431, "request header fields too large\n", true);
		if (raw.kind === "refuse") return this.#refuse(response, exchange, raw.error);
		const declared = raw.headers.get("content-length");
		if (declared !== null && /^[0-9]+$/.test(declared) && Number(declared) > options.maxBodyBytes)
			return this.#refuse(response, exchange, "request_too_large", true);
		if (this.#closing || this.#inFlight >= options.maxInFlight)
			return this.#refuse(response, exchange, "service_busy");

		let peerCertificate: VerifiedPeerCertificate | undefined;
		const proxy = options.proxy;
		if (proxy !== undefined && proxy.trusted.has(normalizeAddress(request.socket.remoteAddress))) {
			// A trusted proxy terminated mTLS: only its one configured field can carry the
			// certificate. Its own TLS identity toward this server is not the caller's.
			if (raw.proxyValue !== undefined) {
				let decoded: unknown;
				try {
					decoded = proxy.decode(raw.proxyValue);
				} catch {
					return this.#refuse(response, exchange, "authentication_unavailable");
				}
				peerCertificate = decoded === undefined ? undefined : readPeerCertificate(decoded);
			}
		} else peerCertificate = peerCertificateFromSocket(request.socket);

		this.#inFlight++;
		exchange.counted = true;
		const withBody = method !== "GET" && method !== "HEAD";
		if (!withBody) body.discard();
		const init: RequestInit & { duplex?: "half" } = {
			method,
			headers: raw.headers,
			signal,
			...(withBody ? { body: body.stream, duplex: "half" } : {}),
		};
		const answer = await options.service.fetch(
			new Request(ORIGIN + target, init),
			peerCertificate === undefined ? undefined : { peerCertificate },
		);
		await this.#write(response, exchange, answer);
	}

	/**
	 * Concurrent callers share one in-flight readiness callback invocation; each waits at most
	 * `readinessTimeoutMs` and shutdown answers every waiter not-ready. A check started after the
	 * previous one settled invokes the callback again.
	 */
	#ready(exchange: Exchange): Promise<boolean> {
		if (!this.#listener.listening || this.#closing) return Promise.resolve(false);
		const callback = this.#options.readiness;
		if (callback === undefined) return Promise.resolve(true);
		return new Promise<boolean>((resolve) => {
			const answer = (ready: boolean): void => {
				clearTimeout(timer);
				delete exchange.readyWaiter;
				this.#readyWaiters.delete(answer);
				resolve(ready && !this.#closing);
			};
			const timer = setTimeout(() => answer(false), this.#options.readinessTimeoutMs);
			exchange.readyWaiter = answer;
			this.#readyWaiters.add(answer);
			this.#readiness ??= this.#invokeReadiness(callback);
		});
	}

	#invokeReadiness(callback: () => unknown): Promise<boolean> {
		const check = (async () => {
			try {
				return (await callback()) === true;
			} catch {
				return false;
			}
		})();
		void check.then((ready) => {
			if (this.#readiness === check) this.#readiness = undefined;
			const waiters = [...this.#readyWaiters];
			for (const answer of waiters) answer(ready);
		});
		return check;
	}

	/** Waits for `promise`, but no longer than `readinessTimeoutMs`. */
	#bounded(promise: Promise<unknown>): Promise<void> {
		return new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, this.#options.readinessTimeoutMs);
			void promise.then(() => {
				clearTimeout(timer);
				resolve();
			});
		});
	}

	#requestId(): string | undefined {
		try {
			const source = this.#options.randomBytes ?? ((length: number) => nodeRandomBytes(length));
			const bytes = source(REQUEST_ID_BYTES);
			if (!(bytes instanceof Uint8Array) || bytes.length !== REQUEST_ID_BYTES) return undefined;
			return lowerHex(bytes);
		} catch {
			return undefined;
		}
	}

	/** A host refusal in the service's own v1 shape: media type, no-store and a request ID. */
	#refuse(
		response: ServerResponse,
		exchange: Exchange,
		error: ErrorCode,
		closeConnection = false,
	): Promise<void> {
		const requestId = this.#requestId();
		const answer =
			requestId === undefined ? noRequestIdFault() : noDecisionResponse(error, requestId);
		return this.#write(response, exchange, answer, closeConnection);
	}

	async #write(
		response: ServerResponse,
		exchange: Exchange,
		answer: Response,
		closeConnection = false,
	): Promise<void> {
		if (exchange.answered) return;
		exchange.answered = true;
		const payload = Buffer.from(await answer.arrayBuffer());
		if (response.destroyed) return;
		const headers: Record<string, string> = {};
		answer.headers.forEach((value, name) => {
			headers[name] = value;
		});
		this.#send(response, answer.status, headers, payload, closeConnection);
	}

	#plain(
		response: ServerResponse,
		exchange: Exchange,
		status: number,
		text: string,
		closeConnection = false,
		contentType = "text/plain; charset=utf-8",
	): void {
		exchange.answered = true;
		const headers = { "content-type": contentType, "cache-control": "no-store" };
		this.#send(response, status, headers, Buffer.from(text, "utf8"), closeConnection);
	}

	#send(
		response: ServerResponse,
		status: number,
		headers: Record<string, string>,
		payload: Buffer,
		closeConnection: boolean,
	): void {
		headers["content-length"] = String(payload.length);
		if (closeConnection || this.#closing) headers["connection"] = "close";
		response.writeHead(status, headers);
		response.end(payload);
	}
}

/**
 * A hardened HTTP/1.1 (optionally TLS) listener around `service.fetch`: raw-target and duplicate
 * header refusal, spoofable proxy header stripping, verified peer certificates from the TLS stack
 * only, body and header caps, per-request and response-delivery deadlines, in-flight caps for the
 * listener and for each connection, `/healthz`, `/readyz`, optional Prometheus `/metrics`, and
 * graceful shutdown.
 */
export function createDecisionServer(options: CreateDecisionServerOptions): DecisionServer {
	return new Server(readOptions(options));
}
