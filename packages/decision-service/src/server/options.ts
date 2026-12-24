import { isIP } from "node:net";
import type { DecisionService, VerifiedPeerCertificate } from "../types.js";
import type { DecisionServerEvent } from "./metrics.js";

type Pem = string | Uint8Array;

export interface DecisionServerTlsOptions {
	readonly key: Pem;
	readonly cert: Pem;
	/** Trust anchors for client certificates. Required when `requestCert` is set. */
	readonly ca?: Pem | readonly Pem[];
	/**
	 * Require a client certificate that chains to `ca`. Unverified certificates are always refused
	 * during the handshake (`rejectUnauthorized` is forced on), so none ever reaches the service.
	 */
	readonly requestCert?: boolean;
	/** Defaults to `TLSv1.2`. */
	readonly minVersion?: "TLSv1.2" | "TLSv1.3";
}

/**
 * For a deployment whose mTLS is terminated by a proxy in front of this server. Only a request whose
 * TCP peer address is listed in `trustedProxyAddresses` may supply the certificate, through exactly
 * one `header` field that `decode` turns into a verified certificate (or undefined). From any other
 * address that field, like every other client-certificate or forwarding field, is stripped.
 */
export interface ProxyClientCertificateOptions {
	/** Lowercase field name, for example `x-forwarded-client-cert`. */
	readonly header: string;
	/** Literal IPv4 or IPv6 addresses of the proxy hops (IPv4-mapped IPv6 is normalized). */
	readonly trustedProxyAddresses: readonly string[];
	readonly decode: (value: string) => VerifiedPeerCertificate | undefined;
}

export interface DecisionServerOptions {
	readonly tls?: DecisionServerTlsOptions;
	readonly proxyClientCertificate?: ProxyClientCertificateOptions;
	/** Streamed request body cap, counted on the wire. Default 257 KiB (the batch cap plus slack). */
	readonly maxBodyBytes?: number;
	/** Request line and header block cap. Default 16 KiB. */
	readonly maxHeaderBytes?: number;
	/** Time allowed to receive the request line and headers. Default 10 s. */
	readonly headersTimeoutMs?: number;
	/**
	 * Per-request deadline, wired to the `Request`'s AbortSignal. A client then has the same time
	 * again to read the answer before its connection is destroyed. Default 10 s.
	 */
	readonly requestDeadlineMs?: number;
	/** Idle keep-alive connection lifetime. Default 5 s. */
	readonly keepAliveTimeoutMs?: number;
	/**
	 * Decision requests served at once; more are 503 `service_busy`. Default 64. One connection may
	 * have at most a quarter of these open (between 2 and 8); a pipelined request past that is 503
	 * and closes the connection.
	 */
	readonly maxInFlight?: number;
	/** How long `close()` waits for in-flight requests before destroying connections. Default 10 s. */
	readonly drainTimeoutMs?: number;
	/**
	 * Extra readiness condition for `GET /readyz`. A throw or any value but `true` is not ready.
	 * Concurrent `/readyz` requests share one in-flight invocation.
	 */
	readonly readiness?: () => boolean | Promise<boolean>;
	/** How long one `/readyz` request waits for `readiness` before answering 503. Default 2 s. */
	readonly readinessTimeoutMs?: number;
	/** Called once per finished request with route family, status and duration only. */
	readonly observe?: (event: DecisionServerEvent) => void;
	/** Serve `GET /metrics` in the Prometheus text format. Off by default. */
	readonly metrics?: { readonly prometheus: boolean };
	/** Secure random bytes for host-generated request IDs. Defaults to `node:crypto`. */
	readonly randomBytes?: (length: number) => Uint8Array;
}

export interface CreateDecisionServerOptions extends DecisionServerOptions {
	readonly service: DecisionService;
}

export interface ResolvedOptions {
	readonly service: DecisionService;
	readonly tls: DecisionServerTlsOptions | undefined;
	readonly proxy:
		| {
				readonly header: string;
				readonly trusted: ReadonlySet<string>;
				readonly decode: (value: string) => unknown;
		  }
		| undefined;
	readonly maxBodyBytes: number;
	readonly maxHeaderBytes: number;
	readonly headersTimeoutMs: number;
	readonly requestDeadlineMs: number;
	readonly keepAliveTimeoutMs: number;
	readonly maxInFlight: number;
	readonly drainTimeoutMs: number;
	readonly readiness: (() => unknown) | undefined;
	readonly readinessTimeoutMs: number;
	readonly observe: ((event: DecisionServerEvent) => unknown) | undefined;
	readonly prometheus: boolean;
	readonly randomBytes: ((length: number) => Uint8Array) | undefined;
}

const KNOWN = new Set([
	"service",
	"tls",
	"proxyClientCertificate",
	"maxBodyBytes",
	"maxHeaderBytes",
	"headersTimeoutMs",
	"requestDeadlineMs",
	"keepAliveTimeoutMs",
	"maxInFlight",
	"drainTimeoutMs",
	"readiness",
	"readinessTimeoutMs",
	"observe",
	"metrics",
	"randomBytes",
]);
const TOKEN = /^[a-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
const RESERVED_HEADERS = new Set([
	"authorization",
	"content-type",
	"content-length",
	"content-encoding",
	"host",
	"transfer-encoding",
	"connection",
]);

/** The code a configuration `TypeError` carries, so a startup failure can name it safely. */
export const INVALID_CONFIGURATION = "invalid_configuration";

/** A configuration `TypeError` tagged with the `invalid_configuration` code. */
export function configurationError(message: string): TypeError {
	return Object.assign(new TypeError(message), { code: INVALID_CONFIGURATION });
}

function invalid(message: string): never {
	throw configurationError(`createDecisionServer: ${message}`);
}

function positive(value: unknown, name: string, fallback: number): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
		invalid(`${name} must be a positive integer`);
	return value;
}

function optionalFunction<T>(value: unknown, name: string): T | undefined {
	if (value !== undefined && typeof value !== "function") invalid(`${name} must be a function`);
	return value as T | undefined;
}

function pem(value: unknown): boolean {
	return (typeof value === "string" && value.length > 0) || value instanceof Uint8Array;
}

function readTls(value: unknown): DecisionServerTlsOptions | undefined {
	if (value === undefined) return undefined;
	if (value === null || typeof value !== "object") invalid("tls must be an object");
	const tls = value as Record<string, unknown>;
	if (!pem(tls["key"]) || !pem(tls["cert"])) invalid("tls.key and tls.cert must be PEM data");
	const ca = tls["ca"];
	if (ca !== undefined && !pem(ca) && !(Array.isArray(ca) && ca.length > 0 && ca.every(pem)))
		invalid("tls.ca must be PEM data or a nonempty list of it");
	const requestCert = tls["requestCert"] ?? false;
	if (typeof requestCert !== "boolean") invalid("tls.requestCert must be a boolean");
	if (requestCert && ca === undefined) invalid("tls.requestCert needs tls.ca trust anchors");
	const minVersion = tls["minVersion"] ?? "TLSv1.2";
	if (minVersion !== "TLSv1.2" && minVersion !== "TLSv1.3")
		invalid("tls.minVersion must be TLSv1.2 or TLSv1.3");
	return Object.freeze({
		key: tls["key"] as Pem,
		cert: tls["cert"] as Pem,
		...(ca === undefined ? {} : { ca: ca as Pem | readonly Pem[] }),
		requestCert,
		minVersion,
	});
}

/** IPv4-mapped IPv6 addresses compare as their IPv4 form. */
export function normalizeAddress(address: string | undefined): string {
	if (address === undefined) return "";
	const lower = address.toLowerCase();
	return lower.startsWith("::ffff:") && isIP(lower.slice(7)) === 4 ? lower.slice(7) : lower;
}

function readProxy(value: unknown): ResolvedOptions["proxy"] {
	if (value === undefined) return undefined;
	if (value === null || typeof value !== "object")
		invalid("proxyClientCertificate must be an object");
	const proxy = value as Record<string, unknown>;
	const header = proxy["header"];
	if (typeof header !== "string" || !TOKEN.test(header) || RESERVED_HEADERS.has(header))
		invalid("proxyClientCertificate.header must be a lowercase, non-reserved field name");
	const addresses = proxy["trustedProxyAddresses"];
	if (!Array.isArray(addresses) || addresses.length === 0)
		invalid("proxyClientCertificate.trustedProxyAddresses must be a nonempty list");
	const trusted = new Set<string>();
	for (const address of addresses as unknown[]) {
		if (typeof address !== "string" || isIP(address) === 0)
			invalid("proxyClientCertificate.trustedProxyAddresses must list literal IP addresses");
		trusted.add(normalizeAddress(address));
	}
	const decode = proxy["decode"];
	if (typeof decode !== "function") invalid("proxyClientCertificate.decode must be a function");
	return Object.freeze({
		header,
		trusted,
		decode: (raw: string) => Reflect.apply(decode, proxy, [raw]) as unknown,
	});
}

export function readOptions(value: unknown): ResolvedOptions {
	if (value === null || typeof value !== "object") invalid("options must be an object");
	const options = value as Record<string, unknown>;
	for (const key of Object.keys(options))
		if (!KNOWN.has(key)) invalid(`unknown option ${JSON.stringify(key)}`);
	const service = options["service"] as Partial<DecisionService> | undefined;
	if (typeof service?.fetch !== "function" || typeof service.close !== "function")
		invalid("service must be a DecisionService");
	const metrics = options["metrics"];
	if (
		metrics !== undefined &&
		(metrics === null ||
			typeof metrics !== "object" ||
			typeof (metrics as Record<string, unknown>)["prometheus"] !== "boolean")
	)
		invalid("metrics must be { prometheus: boolean }");
	return Object.freeze({
		service: service as DecisionService,
		tls: readTls(options["tls"]),
		proxy: readProxy(options["proxyClientCertificate"]),
		maxBodyBytes: positive(options["maxBodyBytes"], "maxBodyBytes", 257 * 1024),
		maxHeaderBytes: positive(options["maxHeaderBytes"], "maxHeaderBytes", 16 * 1024),
		headersTimeoutMs: positive(options["headersTimeoutMs"], "headersTimeoutMs", 10_000),
		requestDeadlineMs: positive(options["requestDeadlineMs"], "requestDeadlineMs", 10_000),
		keepAliveTimeoutMs: positive(options["keepAliveTimeoutMs"], "keepAliveTimeoutMs", 5_000),
		maxInFlight: positive(options["maxInFlight"], "maxInFlight", 64),
		drainTimeoutMs: positive(options["drainTimeoutMs"], "drainTimeoutMs", 10_000),
		readiness: optionalFunction<() => unknown>(options["readiness"], "readiness"),
		readinessTimeoutMs: positive(options["readinessTimeoutMs"], "readinessTimeoutMs", 2_000),
		observe: optionalFunction<(event: DecisionServerEvent) => unknown>(
			options["observe"],
			"observe",
		),
		prometheus: (metrics as { prometheus?: boolean } | undefined)?.prometheus === true,
		randomBytes: optionalFunction<(length: number) => Uint8Array>(
			options["randomBytes"],
			"randomBytes",
		),
	});
}
