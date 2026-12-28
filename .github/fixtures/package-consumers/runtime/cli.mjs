import { spawn } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePolicy, trustedResource } from "@rolebook/core";
import { createSharingHandler } from "@rolebook/server";
import { createMemorySharingAdapter, createSharing, defineSharing } from "@rolebook/sharing";

// The packed CLI on Node: the `rolebook` bin that npm linked from the tarball runs --version, reads
// access from an in-process Sharing server over loopback HTTP, and serves MCP on stdio, where a
// write tool previews and changes nothing.
const clock = { now: () => new Date("2025-01-01T00:00:00.000Z") };
const adapter = createMemorySharingAdapter({ clock, fenceEligibleSubjects: () => true });
let ids = 0;
const sharing = createSharing({
	definition: defineSharing({
		policy: definePolicy({
			version: "cli-runtime",
			resources: { project: { actions: ["read", "manage"] } },
			roles: {
				project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
				project_viewer: {
					scope: "project",
					rules: [{ effect: "allow", permission: "project:read" }],
				},
			},
		}),
		resources: {
			project: {
				memberRoles: { viewer: "project_viewer" },
				ownershipRole: "project_owner",
				actions: { read: "project:read", manage: "project:manage" },
				management: {
					members: "project:manage",
					invitations: "project:manage",
					ownership: "project:manage",
				},
				adapter,
			},
		},
	}),
	identity: {
		async resolvePrincipal(input) {
			return {
				eligible: true,
				subject: input.subject,
				tenantScope: { type: "workspace", id: input.tenantId },
				assignments: [],
			};
		},
		async matchesInvitationRecipient() {
			return false;
		},
	},
	invitationTokens: { issue: () => ({ secret: "s", digest: "d" }), digest: () => "d" },
	clock,
	ids: { next: () => `id_${++ids}` },
});
adapter.seed({
	tenantId: "tenant_a",
	resourceId: "project_1",
	resource: trustedResource({ type: "project", id: "project_1" }),
	owner: { type: "user", id: "owner" },
	createdAt: clock.now(),
});
const handler = createSharingHandler({
	sharing,
	basePath: "/api/sharing",
	getContext: (request) =>
		request.headers.get("authorization") === "Bearer runtime-token"
			? { tenantId: "tenant_a", actor: { type: "user", id: "owner" } }
			: undefined,
});
const server = createServer(async (req, res) => {
	const chunks = [];
	for await (const chunk of req) chunks.push(chunk);
	const response = await handler(
		new Request(`http://127.0.0.1${req.url}`, {
			method: req.method,
			headers: Object.entries(req.headers).filter(([, value]) => typeof value === "string"),
			body: req.method === "POST" ? Buffer.concat(chunks) : undefined,
		}),
	);
	res.writeHead(response.status, Object.fromEntries(response.headers));
	res.end(Buffer.from(await response.arrayBuffer()));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${server.address().port}/api/sharing`;
const bin = realpathSync(join(process.cwd(), "node_modules/.bin/rolebook"));

function rolebook(args, input = "", options = {}) {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [options.bin ?? bin, ...args], {
			cwd: options.cwd,
			env: { PATH: process.env.PATH, ROLEBOOK_URL: url, ROLEBOOK_TOKEN: "runtime-token" },
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		child.on("error", reject);
		child.on("close", (code) => resolve({ code, stdout, stderr }));
		child.stdin.end(input);
	});
}

try {
	const version = await rolebook(["--version"]);
	if (version.code !== 0 || !/^\d+\.\d+\.\d+\n$/.test(version.stdout))
		throw new Error(JSON.stringify(version));
	const described = await rolebook([
		"access",
		"describe",
		"--resource",
		"project:project_1",
		"--json",
	]);
	if (described.code !== 0 || JSON.parse(described.stdout).access.owner.subject.id !== "owner")
		throw new Error(JSON.stringify(described));
	const mcp = await rolebook(
		["mcp"],
		`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "grant_role", arguments: { resource: { type: "project", id: "project_1" }, subject: { type: "user", id: "ada" }, role: "viewer" } } })}\n`,
	);
	const answer = JSON.parse(mcp.stdout);
	if (mcp.code !== 0 || answer.result.structuredContent.applied !== false)
		throw new Error(JSON.stringify(mcp));
	const after = await rolebook(["access", "describe", "--resource", "project:project_1", "--json"]);
	if (JSON.parse(after.stdout).access.members.length !== 0)
		throw new Error("the preview changed access");
	// A project that has not installed @rolebook/core yet: only the CLI and its two dependencies, copied
	// from this install. --version and init must work; a command that reads a policy says what is
	// missing.
	const bare = realpathSync(mkdtempSync(join(tmpdir(), "rolebook-cli-bare-")));
	process.once("exit", () => rmSync(bare, { recursive: true, force: true }));
	for (const name of ["cli", "client", "http"]) {
		cpSync(
			join(process.cwd(), "node_modules/@rolebook", name),
			join(bare, "node_modules/@rolebook", name),
			{
				recursive: true,
				dereference: true,
			},
		);
	}
	const app = join(bare, "app");
	mkdirSync(app);
	writeFileSync(join(app, "package.json"), "{}");
	writeFileSync(join(app, "p.json"), "{}");
	const bareBin = join(bare, "node_modules/@rolebook/cli/dist/bin.js");
	const bareVersion = await rolebook(["--version"], "", { bin: bareBin, cwd: app });
	if (bareVersion.code !== 0 || bareVersion.stdout !== version.stdout)
		throw new Error(JSON.stringify(bareVersion));
	const help = await rolebook(["--help"], "", { bin: bareBin, cwd: app });
	if (help.code !== 0 || !help.stdout.includes("policy diff"))
		throw new Error(JSON.stringify(help));
	const bareMcp = await rolebook(
		["mcp"],
		`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } })}\n`,
		{ bin: bareBin, cwd: app },
	);
	if (bareMcp.code !== 0 || JSON.parse(bareMcp.stdout).result?.serverInfo?.name !== "rolebook")
		throw new Error(JSON.stringify(bareMcp));
	const init = await rolebook(["init"], "", { bin: bareBin, cwd: app });
	if (init.code !== 0 || !existsSync(join(app, "lib/authz/policy.ts")))
		throw new Error(JSON.stringify(init));
	const diff = await rolebook(["policy", "diff", "p.json", "p.json"], "", {
		bin: bareBin,
		cwd: app,
	});
	if (
		diff.code !== 2 ||
		!diff.stderr.includes(
			'Rolebook packages are on npm under the @rolebook scope: install @rolebook/core (and @rolebook/sharing for Sharing). Do not install the npm package named "rolebook": it is unrelated.',
		)
	)
		throw new Error(JSON.stringify(diff));
	console.log(JSON.stringify({ ok: true, bin, cli: import.meta.resolve("@rolebook/cli") }));
} finally {
	server.close();
}
