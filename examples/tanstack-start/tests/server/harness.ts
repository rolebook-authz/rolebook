/**
 * Seeds a throwaway database, starts the built app on it with `scripts/serve.ts`, and talks to it
 * over real HTTP the way a browser does: a cookie jar, an Origin header, and Start's own client for
 * server functions. Each test file has its own server and database.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { EXAMPLE_ROOT } from "../../scripts/example-root.ts";
import { CORS_ORIGIN_ENV, SECRET_ENV } from "../../src/server/config.server.ts";
import { DATA_DIRECTORY_ENV, resolveDatabaseFile } from "../../src/server/paths.server.ts";
import type { Seeded } from "../../src/server/seed.server.ts";
import { SEEDED_DOCUMENT_ID } from "../../src/shared/document.ts";
import { PEOPLE, type Person } from "../../src/shared/people.ts";
import type { ExpectedScope } from "../../src/shared/scope.ts";

type Send = (url: URL, init: RequestInit) => Response | Promise<Response>;

/** Taken now, because a test that opens a page replaces the global one. */
const overHttp: Send = globalThis.fetch;

// Imported by `call`, after the store above exists.
const clientRpc = () => import("@tanstack/react-start/client-rpc");

const run = promisify(execFile);

export type ServerFunction =
	| "getDocument"
	| "getPeople"
	| "getViewer"
	| "selectOrganization"
	| "signOut";

/** A server function's URL is a hash of its source position. The build's manifest names it. */
export function serverFunctionId(name: ServerFunction): string {
	const built = readFileSync(join(EXAMPLE_ROOT, "dist/server/server.js"), "utf8");
	const id = new RegExp(`"([0-9a-f]{64})": \\{\\s*functionName: "${name}_`).exec(built)?.[1];
	if (id === undefined) throw new Error(`${name} is not in the built server. Run build:app first.`);
	return id;
}

/**
 * Outside a browser, Start's client looks for its options in this store. Start creates the store
 * only if it is missing, so this file's store is the one it uses.
 */
const startContext = new AsyncLocalStorage<{ startOptions: undefined }>();
Object.assign(globalThis, { [Symbol.for("tanstack-start:start-storage-context")]: startContext });
process.env.TSS_SERVER_FN_BASE = "/_serverFn/";

export interface CallOptions {
	readonly data?: unknown;
	/** What a client middleware would pass as `sendContext`. */
	readonly context?: Record<string, unknown>;
	/** Added to a same-origin browser's headers. `undefined` leaves one out. */
	readonly headers?: Record<string, string | undefined>;
}

export class Browser {
	readonly #origin: string;
	readonly #send: Send;
	readonly #cookies = new Map<string, string>();

	constructor(origin: string, send = overHttp) {
		this.#origin = origin;
		this.#send = send;
	}

	/**
	 * Another browser holding the same cookies, for example a second tab before a change. `send`
	 * takes its requests somewhere else than to the server at the origin.
	 */
	copy(send = this.#send): Browser {
		const copy = new Browser(this.#origin, send);
		for (const [name, value] of this.#cookies) copy.#cookies.set(name, value);
		return copy;
	}

	get cookieNames(): readonly string[] {
		return [...this.#cookies.keys()];
	}

	async fetch(path: string, init: RequestInit = {}): Promise<Response> {
		const headers = new Headers(init.headers);
		if (this.#cookies.size > 0)
			headers.set(
				"cookie",
				[...this.#cookies].map(([name, value]) => `${name}=${value}`).join("; "),
			);
		if (!headers.has("origin") && init.method !== undefined && init.method !== "GET")
			headers.set("origin", this.#origin);
		const response = await this.#send(new URL(path, this.#origin), {
			redirect: "manual",
			...init,
			headers,
		});
		for (const cookie of response.headers.getSetCookie()) {
			const [, name = "", value = ""] = /^([^=]+)=([^;]*)/.exec(cookie) ?? [];
			if (value === "" || /max-age=0/i.test(cookie)) this.#cookies.delete(name);
			else this.#cookies.set(name, value);
		}
		return response;
	}

	/** Sends one Sharing command. */
	execute(command: Record<string, unknown>, headers?: Record<string, string>) {
		return this.sharing("execute", { command }, headers);
	}

	/** POSTs JSON to one Sharing operation. */
	sharing(operation: string, body: unknown, headers: Record<string, string> = {}) {
		return this.fetch(`/api/sharing/v1/sharing.${operation}`, {
			method: "POST",
			headers: { "content-type": "application/json", ...headers },
			body: typeof body === "string" ? body : JSON.stringify(body),
		});
	}

	/** Calls a server function through Start's client, and also returns the HTTP response. */
	async call(name: ServerFunction, options: CallOptions = {}) {
		const { createClientRpc } = await clientRpc();
		const rpc = createClientRpc(serverFunctionId(name));
		const method = name === "selectOrganization" || name === "signOut" ? "POST" : "GET";
		let response: Response | undefined;
		const request = {
			...options,
			method,
			headers: Object.fromEntries(
				Object.entries({ "sec-fetch-site": "same-origin", ...options.headers }).filter(
					(header): header is [string, string] => header[1] !== undefined,
				),
			),
			fetch: async (url: string, init: RequestInit) => {
				response = await this.fetch(url, init);
				return response.clone();
			},
		};
		const answer = await startContext.run({ startOptions: undefined }, () => rpc(request));
		if (response === undefined) throw new Error("No request was sent");
		return { result: answer.result, error: answer.error, response };
	}
}

export interface TestApp {
	readonly origin: string;
	readonly seeded: Seeded;
	readonly password: string;
	/** The environment the server was started with. */
	readonly env: Readonly<Record<string, string | undefined>>;
	/** A second connection to the app's database, for looking at state and changing it. */
	readonly database: DatabaseSync;
	readonly stderr: () => string;
	browser(): Browser;
	signIn(person: Person): Promise<Browser>;
	/** The data of a document read, as the page of that person in that organization sends it. */
	view(
		person: Person,
		organization: keyof Seeded["organizations"],
		id?: unknown,
	): { readonly id: unknown; readonly expected: ExpectedScope };
	/** Every document role that is stored now, whoever holds it. */
	roles(): unknown[];
	stop(): Promise<void>;
}

/** A new directory for one database, below `data/`. Refuses a linked `data/` before writing to it. */
export function createDataDirectory(exampleRoot: string): string {
	return mkdtempSync(join(dirname(resolveDatabaseFile({}, exampleRoot)), "test-"));
}

export async function startApp(
	options: {
		readonly corsOrigin?: string;
		/** The Node to run the app with, for a test that Node itself is not running. */
		readonly node?: string;
	} = {},
): Promise<TestApp> {
	const { node = process.execPath } = options;
	const directory = createDataDirectory(EXAMPLE_ROOT);
	// Somewhere else on purpose: the scripts have to find the example themselves.
	const cwd = tmpdir();
	const env = {
		PATH: process.env.PATH,
		PORT: "0",
		[SECRET_ENV]: randomBytes(32).toString("hex"),
		[DATA_DIRECTORY_ENV]: basename(directory),
		...(options.corsOrigin === undefined ? {} : { [CORS_ORIGIN_ENV]: options.corsOrigin }),
	};
	let child: ChildProcess | undefined;
	try {
		const seeding = await run(node, [join(EXAMPLE_ROOT, "scripts/seed.ts")], { cwd, env });
		const [firstLine = ""] = seeding.stdout.split("\n");
		const seeded: Seeded = JSON.parse(firstLine);
		const password = /^Password: (.+)$/m.exec(seeding.stdout)?.[1] ?? "";

		child = spawn(node, [join(EXAMPLE_ROOT, "scripts/serve.ts")], {
			cwd,
			env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const server = child;
		let stderr = "";
		server.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		const origin = await new Promise<string>((resolve, reject) => {
			server.once("exit", (code) => reject(new Error(`The server exited (${code}): ${stderr}`)));
			if (server.stdout)
				createInterface(server.stdout).on("line", (line) => {
					const url = /^Listening on (\S+)/.exec(line)?.[1];
					if (url !== undefined) resolve(url);
				});
		});
		const database = new DatabaseSync(join(directory, "app.db"));
		database.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 2000");
		return {
			origin,
			seeded,
			password,
			env,
			database,
			stderr: () => stderr,
			browser: () => new Browser(origin),
			async signIn(person) {
				const browser = new Browser(origin);
				const response = await browser.fetch("/api/auth/sign-in/email", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ email: PEOPLE[person].email, password }),
				});
				if (!response.ok) throw new Error(`Sign-in as ${person} answered ${response.status}`);
				await response.arrayBuffer();
				return browser;
			},
			view: (person, organization, id = SEEDED_DOCUMENT_ID) => ({
				id,
				expected: {
					actor: seeded.people[person],
					tenant: seeded.organizations[organization],
				},
			}),
			roles: () =>
				database.prepare("SELECT * FROM document_rolebook_member ORDER BY 1, 2, 3, 4").all(),
			async stop() {
				database.close();
				const exited = new Promise<number | null>((resolve) => server.once("exit", resolve));
				server.kill("SIGTERM");
				const code = await exited;
				rmSync(directory, { recursive: true, force: true });
				if (code !== 0) throw new Error(`The server stopped with ${code}: ${stderr}`);
			},
		};
	} catch (error) {
		child?.kill("SIGKILL");
		rmSync(directory, { recursive: true, force: true });
		throw error;
	}
}
