// The package picker. Versions, entry points and peers come from the release inventory and the
// installation guide at build time (scripts/releases.ts). Only the choices below are written by hand.

export interface EntryPoint {
	readonly specifier: string;
	/** The first release that has it, when that is not the first release of the package. */
	readonly since?: string;
}
export interface Peer {
	readonly name: string;
	readonly range: string;
}
export interface RolebookPeer extends Peer {
	/** Whether the version on npm is inside the range. */
	readonly satisfied: boolean;
}
export interface Release {
	readonly name: string;
	/** The latest version on npm. `null` means that npm does not have the package. */
	readonly published: string | null;
	readonly entryPoints: readonly EntryPoint[];
	readonly rolebookPeers: readonly RolebookPeer[];
	readonly externalPeers: readonly Peer[];
	/** The documented ranges of peers that only some entry points need. */
	readonly optionalPeers: readonly Peer[];
}
export interface ReleaseData {
	/** When the inventory was last compared with npm. */
	readonly checkedOn: string;
	readonly releases: readonly Release[];
}

/** A supported version line of each third-party package. Tests check them against the guide. */
export const externalPins = {
	"@tanstack/ai": "1",
	ai: "7",
	"better-auth": "1.7",
	express: "5",
	fastify: "5",
	hono: "5",
	pg: "8",
	react: "19",
	zod: "4",
} as const satisfies Readonly<Record<string, string>>;
type External = keyof typeof externalPins;

export interface Stack {
	readonly id: string;
	readonly label: string;
	/** Every Rolebook import of the starter code. Each one needs its own release. */
	readonly entryPoints: readonly string[];
	/** Rolebook packages that the starter code does not import. */
	readonly packages?: readonly string[];
	readonly externals?: readonly External[];
	readonly guide: string;
	readonly code: string;
}
export interface Task {
	readonly id: string;
	readonly label: string;
	readonly choice: string;
	readonly stacks: readonly Stack[];
}

const middleware = (id: "express" | "fastify" | "hono", label: string): Stack => ({
	id,
	label,
	entryPoints: ["@rolebook/core", `@rolebook/core/middleware/${id}`],
	externals: [id],
	guide: id,
	code: `import { definePolicy, trustedResource } from "@rolebook/core";
import { createRolebookMiddleware } from "@rolebook/core/middleware/${id}";`,
});

const storages = {
	postgres: {
		label: "PostgreSQL",
		packages: ["@rolebook/sharing-postgres"],
		externals: ["pg"],
		code: `import { createPgExecutor, createPostgresSharingAdapter } from "@rolebook/sharing-postgres";`,
	},
	sqlite: {
		label: "SQLite",
		packages: ["@rolebook/sharing-sqlite"],
		externals: [],
		code: `import { createSqliteSharingAdapter } from "@rolebook/sharing-sqlite";`,
	},
} as const;
const servers = [
	{ id: "fetch", label: "Fetch handler", entry: "", factory: "createSharingHandler" },
	{ id: "hono", label: "Hono", entry: "/hono", factory: "createSharingHonoHandler" },
	{ id: "next", label: "Next.js", entry: "/next", factory: "createSharingRouteHandlers" },
	{
		id: "tanstack-start",
		label: "TanStack Start",
		entry: "/tanstack-start",
		factory: "createSharingRouteHandlers",
	},
] as const;

const sharingApi: readonly Stack[] = servers.flatMap(({ id, label, entry, factory }) =>
	Object.values(storages).map((storage): Stack => ({
		id: `${id}-${storage.label.toLowerCase()}`,
		label: `${label} with ${storage.label}`,
		entryPoints: [
			"@rolebook/core",
			"@rolebook/sharing",
			...storage.packages,
			`@rolebook/server${entry}`,
		],
		externals: [...storage.externals, ...(id === "hono" ? (["hono"] as const) : [])],
		guide: id === "tanstack-start" ? "tanstack-start" : "adding-sharing",
		code: `import { definePolicy, trustedResource } from "@rolebook/core";
import { ${factory} } from "@rolebook/server${entry}";
import { createSharing, defineSharing } from "@rolebook/sharing";
${storage.code}`,
	})),
);

/** A complete program. A test runs it. */
const coreExample = `import { createAuthorizer, definePolicy, trustedResource } from "@rolebook/core";

const policy = definePolicy({
  resources: { document: { actions: ["read"] } },
  roles: {
    viewer: {
      scope: "document",
      rules: [{ effect: "allow", permission: "document:read" }],
    },
  },
});

// Load these on your server, for the signed-in user and their tenant.
const maya = { type: "user", id: "maya" };
const atlas = { type: "document", id: "atlas" };

const decision = createAuthorizer(policy)
  .bind({
    subject: maya,
    assignments: [
      { subject: maya, role: "viewer", scope: { resource: atlas, appliesTo: "self" } },
    ],
  })
  .check({ permission: "document:read", resource: trustedResource(atlas) });

console.log(decision.code); // ALLOWED`;

export const tasks: readonly Task[] = [
	{
		id: "checks",
		label: "Check permissions",
		choice: "Framework",
		stacks: [
			{
				id: "any",
				label: "Any server",
				entryPoints: ["@rolebook/core"],
				guide: "getting-started",
				code: coreExample,
			},
			{
				id: "next",
				label: "Next.js",
				entryPoints: ["@rolebook/core"],
				guide: "nextjs",
				code: `import { createAuthorizer, definePolicy, trustedResource } from "@rolebook/core";`,
			},
			middleware("hono", "Hono"),
			middleware("express", "Express"),
			middleware("fastify", "Fastify"),
			{
				id: "better-auth",
				label: "Better Auth sessions",
				entryPoints: ["@rolebook/core", "@rolebook/better-auth/core"],
				externals: ["better-auth"],
				guide: "better-auth",
				code: `import { createBetterAuthCoreBinding } from "@rolebook/better-auth/core";
import { createAuthorizer, definePolicy, trustedResource } from "@rolebook/core";`,
			},
		],
	},
	{ id: "sharing", label: "Share resources", choice: "Server and storage", stacks: sharingApi },
	{
		id: "ui",
		label: "Build a sharing UI",
		choice: "Framework",
		stacks: [
			{
				id: "react",
				label: "React",
				entryPoints: ["@rolebook/client", "@rolebook/react"],
				externals: ["react"],
				guide: "react",
				code: `import { createSharingClient } from "@rolebook/client";
import { InviteMember, MembersList, SharingProvider } from "@rolebook/react";

const client = createSharingClient({ baseUrl: "/api/sharing" });`,
			},
		],
	},
	{
		id: "ai",
		label: "Guard AI tools",
		choice: "Where the tools run",
		stacks: [
			{
				id: "vercel",
				label: "Vercel AI SDK",
				entryPoints: ["@rolebook/ai", "@rolebook/core", "@rolebook/vercel-ai-sdk"],
				externals: ["ai", "zod"],
				guide: "ai-tools",
				code: `import { createToolSession } from "@rolebook/ai";
import { createAuthorizer, definePolicy, trustedResource } from "@rolebook/core";
import { guardedToolApproval, guardTools } from "@rolebook/vercel-ai-sdk";`,
			},
			{
				id: "tanstack",
				label: "TanStack AI",
				entryPoints: ["@rolebook/ai", "@rolebook/core", "@rolebook/tanstack-ai"],
				externals: ["@tanstack/ai", "zod"],
				guide: "ai-tools",
				code: `import { createToolSession } from "@rolebook/ai";
import { createAuthorizer, definePolicy, trustedResource } from "@rolebook/core";
import { guardTanStackTools } from "@rolebook/tanstack-ai";`,
			},
			{
				id: "mcp",
				label: "Your own MCP server",
				entryPoints: ["@rolebook/ai", "@rolebook/core", "@rolebook/mcp"],
				guide: "ai-tools",
				code: `import { createToolSession } from "@rolebook/ai";
import { createAuthorizer, definePolicy, trustedResource } from "@rolebook/core";
import { guardMcpHandlers } from "@rolebook/mcp";`,
			},
			{
				id: "adapter",
				label: "Your own adapter",
				entryPoints: ["@rolebook/ai", "@rolebook/ai/adapter", "@rolebook/core"],
				guide: "ai-tools",
				code: `import { createToolSession } from "@rolebook/ai";
import { createToolEngine } from "@rolebook/ai/adapter";
import { createAuthorizer, definePolicy, trustedResource } from "@rolebook/core";`,
			},
		],
	},
	{
		id: "approvals",
		label: "Require approvals",
		choice: "Store",
		stacks: [
			{
				id: "memory",
				label: "In memory, to try it",
				entryPoints: ["@rolebook/core", "@rolebook/guardrails"],
				guide: "guardrails",
				code: `import { createAuthorizer, definePolicy, trustedResource } from "@rolebook/core";
import {
  createApprovals,
  createGuardrails,
  createMemoryApprovalStore,
} from "@rolebook/guardrails";`,
			},
		],
	},
	{
		id: "lists",
		label: "List what a user can see",
		choice: "Database",
		stacks: [
			{
				id: "postgres",
				label: "PostgreSQL",
				entryPoints: ["@rolebook/core", "@rolebook/query-postgres"],
				guide: "authorized-lists",
				code: `import { definePolicy } from "@rolebook/core";
import { registerQuerySource } from "@rolebook/query-postgres";
import { Pool } from "pg";`,
			},
		],
	},
	{
		id: "migrate",
		label: "Move existing roles",
		choice: "Coming from",
		stacks: [
			{
				id: "tables",
				label: "Role tables",
				entryPoints: ["@rolebook/core", "@rolebook/migrate"],
				guide: "migrate",
				code: `import { createAuthorizer, definePolicy } from "@rolebook/core";
import { planRoleTableImport } from "@rolebook/migrate";`,
			},
			{
				id: "casbin",
				label: "Casbin",
				entryPoints: ["@rolebook/core", "@rolebook/migrate", "@rolebook/migrate/casbin"],
				guide: "migrating-from-casbin",
				code: `import { diffImportPlans } from "@rolebook/migrate";
import { analyzeCasbin, planCasbinImport } from "@rolebook/migrate/casbin";`,
			},
		],
	},
];

/** The guides that the picker always links to. */
export const siteGuides = { installation: "installation", starters: "starter-apps" } as const;
/** Every guide that the picker can link to, as a path under docs/site. The docs checks read this. */
export const linkedGuides: readonly string[] = [
	...new Set([
		...Object.values(siteGuides),
		...tasks.flatMap(({ stacks }) => stacks.map(({ guide }) => guide)),
	]),
];

export const managers = [
	{ id: "npm", label: "npm", command: "npm install" },
	{ id: "bun", label: "Bun", command: "bun add" },
	{ id: "pnpm", label: "pnpm", command: "pnpm add" },
] as const;
export type ManagerId = (typeof managers)[number]["id"];

export const SOURCE_COMMAND = `git clone https://github.com/rolebook-authz/rolebook.git
cd rolebook
bun ci
bun run build && bun run build:packages`;

export interface Blocker {
	readonly specifier: string;
	readonly reason: string;
}
export interface InstallPlan {
	/** `npm`: everything can be installed. `source`: at least one import is not on npm yet. */
	readonly from: "npm" | "source";
	readonly command: string;
	readonly packages: readonly Release[];
	readonly externals: readonly Peer[];
	readonly blockers: readonly Blocker[];
}

/** Compares released versions, which are always three plain numbers. */
export function isAtLeast(version: string, minimum: string): boolean {
	const parse = (value: string) => {
		if (!/^\d+\.\d+\.\d+$/.test(value)) throw new Error(`${value} is not a released version`);
		return value.split(".").map(Number);
	};
	const [left, right] = [parse(version), parse(minimum)];
	for (const [index, part] of left.entries()) {
		const other = right[index] ?? 0;
		if (part !== other) return part > other;
	}
	return true;
}

const packageOf = (specifier: string) => specifier.split("/").slice(0, 2).join("/");
const pinOf = (name: string): string => {
	if (!Object.hasOwn(externalPins, name)) throw new Error(`No version line is chosen for ${name}`);
	return externalPins[name as External];
};

/**
 * Plans one stack: every Rolebook package it imports, the peers those require, and whether npm has
 * all of it. One missing entry point is enough to need a build from source.
 */
export function planInstall(
	{ releases }: ReleaseData,
	stack: Stack,
	manager: ManagerId,
): InstallPlan {
	const releaseOf = (name: string): Release => {
		const found = releases.find((release) => release.name === name);
		if (!found) throw new Error(`${name} is not in the release inventory`);
		return found;
	};
	const packages: Release[] = [];
	const add = (name: string) => {
		if (packages.some((release) => release.name === name)) return;
		const release = releaseOf(name);
		packages.push(release);
		for (const peer of release.rolebookPeers) add(peer.name);
	};
	for (const specifier of stack.entryPoints) add(packageOf(specifier));
	for (const name of stack.packages ?? []) add(name);

	const blockers: Blocker[] = [];
	for (const { name, published, rolebookPeers } of packages) {
		if (published === null) blockers.push({ specifier: name, reason: "Not on npm yet" });
		for (const peer of rolebookPeers) {
			const available = releaseOf(peer.name).published;
			if (published !== null && available !== null && !peer.satisfied)
				blockers.push({
					specifier: name,
					reason: `Needs ${peer.name} ${peer.range}. npm has ${available}`,
				});
		}
	}
	for (const specifier of stack.entryPoints) {
		const { published, entryPoints } = releaseOf(packageOf(specifier));
		const entry = entryPoints.find((item) => item.specifier === specifier);
		if (!entry) throw new Error(`${specifier} is not in the installation guide`);
		if (published !== null && entry.since !== undefined && !isAtLeast(published, entry.since))
			blockers.push({ specifier, reason: `Starts in ${entry.since}. npm has ${published}` });
	}

	const names = new Set<string>(stack.externals ?? []);
	for (const { externalPeers } of packages) for (const { name } of externalPeers) names.add(name);
	const externals = [...names].sort().map((name) => ({ name, range: pinOf(name) }));
	const prefix = managers.find(({ id }) => id === manager)?.command ?? managers[0].command;
	const pins = [
		...packages.map(({ name, published }) => `${name}@${published?.split(".")[0]}`),
		...externals.map(({ name, range }) => `${name}@${range}`),
	];
	return {
		from: blockers.length > 0 ? "source" : "npm",
		command: blockers.length > 0 ? SOURCE_COMMAND : [prefix, ...pins].join(" "),
		packages,
		externals,
		blockers,
	};
}
