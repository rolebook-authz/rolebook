import { createSharingHandler } from "@rolebook/server";
import type { InspectionAuditEvent, TenantContext } from "@rolebook/sharing";
import { runCli } from "../src/cli.js";
import type { CliIo } from "../src/io.js";
import { createFixture, editor, OTHER_TENANT, outsider, owner, TENANT, viewer } from "./fixture.js";

export const BASE_URL = "http://127.0.0.1:4321/api/sharing";
export const OWNER_TOKEN = "owner-secret-token-0123456789";

/**
 * Bearer tokens the test server accepts, and the tenant context each one stands for. The server
 * reads nothing else: no header, body field or argument can name a tenant or an actor.
 */
export const TOKENS: Readonly<Record<string, TenantContext>> = {
	[OWNER_TOKEN]: { tenantId: TENANT, actor: owner },
	"editor-token": { tenantId: TENANT, actor: editor },
	"viewer-token": { tenantId: TENANT, actor: viewer },
	"outsider-token": { tenantId: TENANT, actor: outsider },
	"other-tenant-owner-token": { tenantId: OTHER_TENANT, actor: owner },
};

/**
 * A request that applies a command, by either operation. "Nothing was sent" checks use this, so a
 * change sent as the conditional operation can never pass as nothing sent.
 */
export function isCommandUrl(url: string): boolean {
	return url.endsWith("/sharing.execute") || url.endsWith("/sharing.executeIfUnchanged");
}

/** Answers like a Sharing server that predates `sharing.executeIfUnchanged`. */
export function olderPeer(fetch: (input: string, init: RequestInit) => Promise<Response>) {
	const sent: string[] = [];
	const peer = async (input: string, init: RequestInit): Promise<Response> => {
		if (isCommandUrl(input)) sent.push(input.slice(input.lastIndexOf("/") + 1));
		if (input.endsWith("/sharing.executeIfUnchanged"))
			return new Response(
				JSON.stringify({ error: { code: "UNKNOWN_OPERATION", message: "Unknown operation" } }),
				{ status: 404, headers: { "content-type": "application/json" } },
			);
		return fetch(input, init);
	};
	return { fetch: peer, sent };
}

export interface Recorded {
	readonly url: string;
	readonly headers: Readonly<Record<string, string>>;
	readonly body: unknown;
}

export function inspectionHooks() {
	const events: InspectionAuditEvent[] = [];
	return {
		events,
		inspection: {
			limiter: {
				acquire: async () => ({ allowed: true as const, release: () => {} }),
			},
			audit: {
				append: async (event: InspectionAuditEvent) => {
					events.push(event);
				},
			},
		},
	};
}

/** An in-memory Sharing server and a fetch that calls it, recording every request. */
export function testServer(options: { readonly inspection?: boolean } = {}) {
	const hooks = inspectionHooks();
	const fixture = createFixture(
		options.inspection === false ? {} : { inspection: hooks.inspection },
	);
	const handler = createSharingHandler({
		sharing: fixture.sharing,
		basePath: "/api/sharing",
		// The application's own session lookup: a bearer token, a session cookie, or a custom header.
		getContext: (request) => {
			const bearer = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
			const cookie = /(?:^|;\s*)session=([^;]+)/.exec(request.headers.get("cookie") ?? "")?.[1];
			const custom = request.headers.get("x-session") ?? undefined;
			const token = bearer ?? cookie ?? custom;
			return token === undefined ? undefined : TOKENS[token];
		},
		onInternalError: () => {},
	});
	const requests: Recorded[] = [];
	const fetch = async (input: string, init: RequestInit): Promise<Response> => {
		const headers: Record<string, string> = {};
		new Headers(init.headers).forEach((value, key) => {
			headers[key] = value;
		});
		const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
		requests.push({ url: input, headers, body });
		return handler(new Request(input, init));
	};
	return { fixture, handler, fetch, requests, inspectionEvents: hooks.events };
}

export interface Captured {
	readonly code: number;
	readonly stdout: string;
	readonly stderr: string;
}

export function env(token: string | undefined = OWNER_TOKEN, extra: Record<string, string> = {}) {
	return {
		ROLEBOOK_URL: BASE_URL,
		...(token === undefined ? {} : { ROLEBOOK_TOKEN: token }),
		...extra,
	};
}

/** Runs the CLI in-process with captured output. */
export async function run(
	argv: readonly string[],
	options: {
		readonly env?: Readonly<Record<string, string | undefined>>;
		readonly fetch?: CliIo["fetch"];
		readonly cwd?: string;
	} = {},
): Promise<Captured> {
	let stdout = "";
	let stderr = "";
	const code = await runCli(argv, {
		stdout: (text) => {
			stdout += text;
		},
		stderr: (text) => {
			stderr += text;
		},
		env: options.env ?? {},
		cwd: options.cwd ?? process.cwd(),
		...(options.fetch === undefined ? {} : { fetch: options.fetch }),
	});
	return { code, stdout, stderr };
}

/**
 * A change applied the way a person does it: run it once to read the preview, then again with
 * --confirm and the revision that preview printed.
 */
export async function confirmed(
	argv: readonly string[],
	options: Parameters<typeof run>[1] = {},
): Promise<Captured> {
	const preview = await run([...argv.filter((arg) => arg !== "--json"), "--json"], options);
	if (preview.code !== 0) return preview;
	const revision = JSON.parse(preview.stdout).confirm as string;
	return run([...argv, "--confirm", revision], options);
}
