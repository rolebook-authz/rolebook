import { parseStrictJson } from "@rolebook/http";
import { CliError } from "./io.js";

/**
 * How the CLI and the MCP server reach the user's own Rolebook server. The server derives the
 * tenant and the actor from these credentials with its own `getContext`; nothing here, and nothing
 * a command or tool argument supplies, names a tenant or an actor.
 */
export interface ServerConfig {
	/** The mounted Sharing HTTP API, for example https://app.example.com/api/sharing. */
	readonly baseUrl: string;
	/** Credential headers from the environment. Never printed. */
	readonly headers: Readonly<Record<string, string>>;
	readonly timeoutMs: number;
}

/** Environment variables, in the order they are documented. */
export const ENV = Object.freeze({
	url: "ROLEBOOK_URL",
	token: "ROLEBOOK_TOKEN",
	cookie: "ROLEBOOK_COOKIE",
	headers: "ROLEBOOK_HEADERS",
	timeout: "ROLEBOOK_TIMEOUT_MS",
	policy: "ROLEBOOK_POLICY",
});

/** Headers the HTTP layer owns; credentials may not replace them. */
const RESERVED = new Set([
	"content-type",
	"content-length",
	"host",
	"connection",
	"transfer-encoding",
	"origin",
	"sec-fetch-site",
]);

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
/** Visible ASCII and spaces, no control characters: a value cannot smuggle another header. */
const HEADER_VALUE = /^[\x20-\x7e]{1,8192}$/;

function configError(message: string): CliError {
	return new CliError("CONFIG", message);
}

function isLoopback(hostname: string): boolean {
	return (
		hostname === "localhost" ||
		hostname === "[::1]" ||
		/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)
	);
}

/** The base URL, refused unless it is https or a loopback http address. */
export function parseBaseUrl(text: string): string {
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		throw configError(`${ENV.url} is not a URL`);
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") {
		throw configError(`${ENV.url} must use https`);
	}
	if (url.protocol === "http:" && !isLoopback(url.hostname)) {
		throw configError(
			`${ENV.url} must use https. Plain http is accepted only for localhost, 127.0.0.1 and [::1]`,
		);
	}
	if (url.username !== "" || url.password !== "") {
		throw configError(`${ENV.url} must not contain a user name or password`);
	}
	if (url.search !== "" || url.hash !== "") {
		throw configError(`${ENV.url} must not contain a query or a fragment`);
	}
	const path = url.pathname.endsWith("/") ? url.pathname.slice(0, -1) : url.pathname;
	return `${url.origin}${path}`;
}

function credentialHeaders(env: CliEnv): Record<string, string> {
	const headers: Record<string, string> = {};
	const token = present(env[ENV.token]);
	const cookie = present(env[ENV.cookie]);
	const extra = present(env[ENV.headers]);
	if (token !== undefined) {
		if (!/^[\x21-\x7e]{1,8192}$/.test(token)) {
			throw configError(`${ENV.token} must be printable ASCII without spaces`);
		}
		headers.authorization = `Bearer ${token}`;
	}
	if (cookie !== undefined) {
		if (!HEADER_VALUE.test(cookie))
			throw configError(`${ENV.cookie} has characters a header cannot hold`);
		headers.cookie = cookie;
	}
	if (extra !== undefined) {
		// Strict: a duplicate key is refused rather than silently keeping the last value.
		const strict = parseStrictJson(extra);
		const parsed = strict.ok ? strict.value : undefined;
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw configError(`${ENV.headers} must be a JSON object of header names to strings`);
		}
		for (const [name, value] of Object.entries(parsed)) {
			const lower = name.toLowerCase();
			if (!HEADER_NAME.test(name))
				throw configError(`${ENV.headers} has a key that is not a header name`);
			if (RESERVED.has(lower)) throw configError(`${ENV.headers} may not set ${lower}`);
			if (lower === "__proto__" || lower === "constructor" || lower === "prototype") {
				throw configError(`${ENV.headers} has a key that is not a header name`);
			}
			if (typeof value !== "string" || !HEADER_VALUE.test(value)) {
				throw configError(`${ENV.headers} has a value that is not a header string`);
			}
			if (Object.hasOwn(headers, lower)) throw configError(`${ENV.headers} sets a header twice`);
			headers[lower] = value;
		}
	}
	return headers;
}

type CliEnv = Readonly<Record<string, string | undefined>>;

function present(value: string | undefined): string | undefined {
	return value === undefined || value.length === 0 ? undefined : value;
}

/**
 * The server configuration, or a `CONFIG` error. Fails closed: no URL, or no credential at all,
 * is an error rather than an anonymous request.
 */
export function resolveServerConfig(env: CliEnv, urlFlag?: string): ServerConfig {
	const url = urlFlag ?? present(env[ENV.url]);
	if (url === undefined) {
		throw configError(
			`No Rolebook server is configured. Set ${ENV.url} to your mounted Sharing API, for example https://app.example.com/api/sharing`,
		);
	}
	const baseUrl = parseBaseUrl(url);
	const headers = credentialHeaders(env);
	if (Object.keys(headers).length === 0) {
		throw configError(
			`No identity is configured. Set ${ENV.token}, ${ENV.cookie} or ${ENV.headers} to credentials your Rolebook server accepts`,
		);
	}
	const timeoutText = present(env[ENV.timeout]);
	let timeoutMs = 10_000;
	if (timeoutText !== undefined) {
		if (!/^[1-9][0-9]{0,5}$/.test(timeoutText) || Number(timeoutText) > 120_000) {
			throw configError(`${ENV.timeout} must be a whole number of milliseconds from 1 to 120000`);
		}
		timeoutMs = Number(timeoutText);
	}
	return Object.freeze({ baseUrl, headers: Object.freeze(headers), timeoutMs });
}
