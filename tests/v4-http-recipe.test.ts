import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { Hono } from "hono";

// The recipes run against the built `@rolebook/core` package (see bunfig.toml), so dist/ must exist.
// Check before importing them, so a missing build fails with this message and not a resolution error.
for (const entry of ["../dist/index.js", "../dist/middleware/hono.js"])
	if (!existsSync(new URL(entry, import.meta.url)))
		throw new Error(
			"The recipe tests import the built `@rolebook/core` package, and dist/ is missing or incomplete. " +
				"Run `bun run build` from the repository root first.",
		);
const { aclPolicy, aliceAdmin, bob, bobReader, checkDocument, serverDocuments, trustedDocument } =
	await import("../examples/acl");
const {
	conditionDecision,
	createContextConditionApp,
	createDocumentApp,
	requestFacts,
	unavailableResponse,
} = await import("../examples/http-hono");
// The example's middleware is the built package's, so a denial must come from the same build.
const { createAuthorizer } = await import("@rolebook/core");

const documentPath = "/api/tenants/tenant_a/documents/doc_a1";

function session(id: string | undefined, method = "GET", path = documentPath): Request {
	return new Request(
		`http://app.example${path}`,
		id === undefined ? { method } : { method, headers: { session: id } },
	);
}

async function signature(response: Response) {
	const headers = [...response.headers.entries()].sort(([left], [right]) =>
		left < right ? -1 : left > right ? 1 : 0,
	);
	return {
		status: response.status,
		body: new Uint8Array(await response.arrayBuffer()),
		headers,
	};
}

describe("HTTP authorization recipe", () => {
	test("reader GET succeeds and reader PATCH is the private 404", async () => {
		const app = createDocumentApp();
		const read = await app.request(session("bob"));
		expect(read.status).toBe(200);
		expect(await read.json()).toEqual({ id: "doc_a1", title: "Plan A1" });
		const update = await app.request(session("bob", "PATCH"));
		const hidden = await signature(unavailableResponse());
		expect(await signature(update)).toEqual(hidden);
	});

	test("missing authentication returns 401 and does not load the document", async () => {
		let loads = 0;
		const app = createDocumentApp({
			loadDocument: () => {
				loads += 1;
				return undefined;
			},
		});
		const response = await app.request(session(undefined));
		expect(response.status).toBe(401);
		expect(loads).toBe(0);
	});

	test("inherited property names are not sessions and do not load the document", async () => {
		let loads = 0;
		const app = createDocumentApp({
			loadDocument: () => {
				loads += 1;
				return undefined;
			},
		});
		for (const name of ["constructor", "toString", "__proto__"]) {
			const response = await app.request(session(name));
			expect(response.status).toBe(401);
		}
		expect(loads).toBe(0);
	});

	test("empty assignments, missing documents, an ineligible tenant, and the wrong tenant share one 404", async () => {
		let loads = 0;
		const app = createDocumentApp({
			loadDocument: (tenantId, documentId) => {
				loads += 1;
				const records = Object.values(serverDocuments);
				return records.find((record) => record.tenantId === tenantId && record.id === documentId);
			},
		});
		const hidden = await signature(unavailableResponse());
		const empty = await app.request(session("carol"));
		const missing = await app.request(
			session("alice", "GET", "/api/tenants/tenant_a/documents/doc_missing"),
		);
		const ineligible = await app.request(
			session("alice", "GET", "/api/tenants/tenant_b/documents/doc_b1"),
		);
		const wrongTenant = await app.request(
			session("alice", "GET", "/api/tenants/tenant_a/documents/doc_b1"),
		);
		expect(await signature(empty)).toEqual(hidden);
		expect(await signature(missing)).toEqual(hidden);
		expect(await signature(ineligible)).toEqual(hidden);
		expect(await signature(wrongTenant)).toEqual(hidden);
		expect(loads).toBe(3);
	});

	test("an unexpected loader failure is a server error", async () => {
		const app = createDocumentApp({
			onInternalError: () => undefined,
			loadDocument: () => {
				throw new Error("database unavailable");
			},
		});
		const response = await app.request(session("alice"));
		expect(response.status).toBe(500);
		expect(await response.text()).toBe("Internal Server Error");
	});

	test("a downstream enforce denial uses the configured forbidden response", async () => {
		const app = createDocumentApp();
		// A handler added beside the recipe's routes: its enforce() denial reaches the app's onError.
		app.get("/api/tenants/:tenantId/documents/:id/edit", () => {
			createAuthorizer(aclPolicy)
				.bind({ subject: bob, assignments: [bobReader] })
				.enforce({ permission: "document:update", resource: trustedDocument(serverDocuments.a1) });
			return new Response("wrong");
		});
		const response = await app.request(session("bob", "GET", `${documentPath}/edit`));
		expect(await signature(response)).toEqual(await signature(unavailableResponse()));
	});

	/** The request facts the context-condition app binds, as Hono presents them to a route. */
	async function observedFacts(request: Request) {
		const probe = new Hono();
		probe.get("/api/tenants/:tenantId/documents/:id", (context) =>
			context.body(null, 204, { "x-facts": JSON.stringify(requestFacts(context)) }),
		);
		const response = await probe.request(request);
		return JSON.parse(response.headers.get("x-facts") ?? "null");
	}

	test("HEAD follows GET, keeps method HEAD, and returns no body", async () => {
		const app = createContextConditionApp();
		const response = await app.request(session("bob", "HEAD"));
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("");
		expect(await observedFacts(session("bob", "HEAD"))).toEqual({
			path: documentPath,
			method: "HEAD",
		});
	});

	test("unsupported methods and unknown paths do not reach the document loader", async () => {
		let loads = 0;
		const app = createDocumentApp({
			loadDocument: () => {
				loads += 1;
				return serverDocuments.a1;
			},
		});
		const posted = await app.request(session("bob", "POST"));
		const options = await app.request(session("bob", "OPTIONS"));
		const unknown = await app.request(session("bob", "GET", "/missing"));
		const health = await app.request(session(undefined, "GET", "/health"));
		expect(posted.status).toBe(404);
		expect(options.status).toBe(404);
		expect(unknown.status).toBe(404);
		expect(health.status).toBe(200);
		expect(loads).toBe(0);
	});

	test("query strings stay out of the pathname fact", async () => {
		const app = createContextConditionApp();
		const request = () => session("bob", "GET", `${documentPath}?download=1`);
		const response = await app.request(request());
		expect(response.status).toBe(200);
		expect(await observedFacts(request())).toEqual({ path: documentPath, method: "GET" });
	});

	test("a context-condition allow needs both facts, and the main policy does not", () => {
		expect(
			conditionDecision("document:read", serverDocuments.a1, {
				path: documentPath,
				method: "GET",
			}).allowed,
		).toBe(true);
		expect(conditionDecision("document:read", serverDocuments.a1).allowed).toBe(false);
		expect(
			conditionDecision("document:read", serverDocuments.a1, {
				path: documentPath,
				method: "PATCH",
			}).allowed,
		).toBe(false);
		expect(
			conditionDecision(
				"document:update",
				serverDocuments.a1,
				{ path: documentPath, method: "PATCH" },
				aliceAdmin,
			).allowed,
		).toBe(true);
		expect(
			conditionDecision("document:update", serverDocuments.a1, { path: documentPath }, aliceAdmin)
				.allowed,
		).toBe(false);
		expect(
			checkDocument(bobReader.subject, [bobReader], "document:read", serverDocuments.a1).allowed,
		).toBe(true);
	});
});

// The docs checks read these pages, but a change to examples/ alone does not run them.
test("every example the README and the guides name exists", () => {
	const pages = [
		"README.md",
		"docs/HTTP_API_EXAMPLES.md",
		"docs/site/fact-schemas.mdx",
		"docs/site/installation.mdx",
		"docs/site/recipes/http-authorization.mdx",
	].map((page) => readFileSync(new URL(`../${page}`, import.meta.url), "utf8"));
	// Only the root examples/ directory, so not a path such as sdks/rust/examples/.
	const matches = pages.join("\n").matchAll(/(?<![\w./-])(?:\.{1,2}\/)?(examples\/[\w./-]*\w)/g);
	const examples = [...new Set([...matches].map((match) => match[1]))];
	expect(examples).toContain("examples/acl.ts");
	expect(examples).toContain("examples/authoring.ts");
	expect(examples).toContain("examples/http-hono.ts");
	expect(examples).toContain("examples/http/FRAMEWORK_RECIPES.md");
	for (const example of examples)
		expect(existsSync(new URL(`../${example}`, import.meta.url)), example).toBe(true);
});
