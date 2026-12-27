import { randomUUID } from "node:crypto";
import { createIdempotencyKey } from "@rolebook/client";
import type { RolebookPolicy } from "@rolebook/core";
import {
	type AccessChange,
	applyChange,
	canonicalChange,
	type ChangeArgs,
	type ChangePreview,
	changeArgs,
	previewChange,
} from "../changes.js";
import type { ServerConfig } from "../config.js";
import { CliError } from "../io.js";
import { plain } from "../output.js";
import { loadPolicy } from "../policy-file.js";
import { parseExpiry, type Ref } from "../refs.js";
import { call, type Client, client, type Fetch } from "../remote.js";
import { safeJson, safeText } from "../safe.js";
import {
	checkedDecision,
	checkedDescription,
	checkedExplanation,
	checkedHistory,
	checkedPage,
	checkedPermissions,
} from "../verify.js";
import { agentReaders, buildWhatIf, guardrailSources, offlineSources } from "../what-if.js";
import { type Schema, validate } from "./schema.js";

export interface ToolResult {
	readonly content: readonly { readonly type: "text"; readonly text: string }[];
	readonly structuredContent: Readonly<Record<string, unknown>>;
	readonly isError: boolean;
}

export interface ToolDefinition {
	readonly name: string;
	readonly title: string;
	readonly description: string;
	readonly inputSchema: Schema;
	readonly annotations: {
		readonly readOnlyHint: boolean;
		readonly destructiveHint: boolean;
		readonly idempotentHint: boolean;
		readonly openWorldHint: false;
	};
}

interface Tool extends ToolDefinition {
	readonly run: (args: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

export interface ToolContext {
	readonly readOnly?: boolean;
	readonly config: ServerConfig;
	/** A local policy file for get_policy and list_roles, from ROLEBOOK_POLICY. */
	readonly policyPath?: string;
	readonly cwd: string;
	readonly fetch?: Fetch;
	readonly now?: () => number;
}

const id = { type: "string", minLength: 1, maxLength: 128 } as const;
const ref = (description: string): Schema => ({
	type: "object",
	description,
	properties: { type: id, id },
	required: ["type", "id"],
	additionalProperties: false,
});
const objectSchema = (properties: Record<string, Schema>, required: string[]): Schema => ({
	type: "object",
	properties,
	required,
	additionalProperties: false,
});
const limit: Schema = {
	type: "integer",
	minimum: 1,
	maximum: 100,
	description: "Page size, 1 to 100. Default 50",
};
const cursor: Schema = {
	type: "string",
	minLength: 1,
	maxLength: 4096,
	description: "From the previous page's nextCursor",
};
const expiry: Schema = {
	type: "string",
	minLength: 10,
	maxLength: 40,
	description: "A date (2027-03-31, meaning 00:00 UTC) or an RFC 3339 time",
};

const jsonPath = (description: string): Schema => ({
	type: "string",
	minLength: 6,
	maxLength: 1024,
	pattern: "\\.json$",
	description: `${description}. A .json file, relative to the server's working directory`,
});
const windowTime: Schema = {
	type: "string",
	minLength: 10,
	maxLength: 40,
	description: "A date (2026-11-01, meaning 00:00 UTC) or an RFC 3339 time",
};

const READ = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: false,
} as const;
const PREVIEW = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: false,
} as const;

/** How long a preview can be applied. Only the newest preview is ever pending. */
const PLAN_TTL_MS = 10 * 60 * 1000;

interface Plan {
	readonly confirmation: string;
	readonly change: ChangeArgs;
	readonly preview: ChangePreview;
	readonly idempotencyKey: string;
	readonly createdAt: number;
	/** The last attempt had no clear answer: the change may have been applied. Retries reuse the key. */
	outcomeUnknown: boolean;
}

const WRITE_NOTE =
	"This only previews: nothing changes. Show the preview to the user. Only after the user agrees, call apply_change with the confirmation and the same change (kind, resource, subject, role, expiresAt, permanent) restated, so the user approves the change itself. A newer preview replaces this one.";

function refArg(value: unknown): Ref {
	const input = value as { type: string; id: string };
	return { type: input.type, id: input.id };
}

function expiryArg(value: unknown, name: string): Date {
	try {
		return parseExpiry(value as string, name);
	} catch (error) {
		throw new CliError("INVALID_ARGUMENTS", (error as Error).message.replace(`--${name}`, name));
	}
}

function summarise(policy: RolebookPolicy): Record<string, unknown> {
	return {
		version: policy.version ?? null,
		resources: Object.entries(policy.resources).map(([name, definition]) => ({
			name,
			actions: [...definition.actions],
			...(definition.parent === undefined ? {} : { parent: definition.parent }),
		})),
	};
}

export function createTools(context: ToolContext): {
	readonly definitions: () => readonly ToolDefinition[];
	readonly call: (name: string, args: unknown) => Promise<ToolResult>;
} {
	const sharing: Client = client(context.config, context.fetch);
	const now = context.now ?? Date.now;
	let pending: Plan | undefined;

	async function preview(change: AccessChange): Promise<Record<string, unknown>> {
		const result = await previewChange(sharing, change);
		const plan: Plan = {
			confirmation: randomUUID(),
			change: changeArgs(change),
			preview: result,
			idempotencyKey: createIdempotencyKey(),
			createdAt: now(),
			outcomeUnknown: false,
		};
		// One live preview: an older one can no longer be applied.
		pending = plan;
		return {
			applied: false,
			confirmation: plan.confirmation,
			change: plan.change,
			expiresInSeconds: PLAN_TTL_MS / 1000,
			preview: plain(result),
			note: WRITE_NOTE,
		};
	}

	async function apply(args: Record<string, unknown>): Promise<Record<string, unknown>> {
		if (pending !== undefined && now() - pending.createdAt > PLAN_TTL_MS) pending = undefined;
		const plan = pending;
		if (plan === undefined || plan.confirmation !== args.confirmation) {
			throw new CliError(
				"NO_PREVIEW",
				"No pending preview has that confirmation. It was applied, replaced by a newer preview, expired, or never existed; preview the change again",
			);
		}
		const restated: ChangeArgs = {
			kind: args.kind as AccessChange["kind"],
			resource: refArg(args.resource),
			subject: refArg(args.subject),
			...(args.role === undefined ? {} : { role: args.role as string }),
			...(args.expiresAt === undefined
				? {}
				: { expiresAt: expiryArg(args.expiresAt, "expiresAt").toISOString() }),
			...(args.permanent === true ? { permanent: true as const } : {}),
		};
		if (canonicalChange(restated) !== canonicalChange(plan.change)) {
			pending = undefined;
			throw new CliError(
				"CHANGE_MISMATCH",
				"The restated change is not the previewed one. Nothing was changed, and the preview was discarded; preview the change again",
			);
		}
		try {
			const outcome = await applyChange(
				sharing,
				plan.preview,
				plan.idempotencyKey,
				plan.outcomeUnknown,
			);
			pending = undefined;
			return { ...outcome, summary: plan.preview.summary };
		} catch (error) {
			if (error instanceof CliError && error.code === "OUTCOME_UNKNOWN") {
				// Keep the plan: a retry sends the same idempotency key and the same expected revision, so
				// the server replays a committed first attempt it still has a record of, and refuses the
				// retry if anything else moved the revision. That refusal does not settle the first attempt.
				plan.outcomeUnknown = true;
				throw new CliError(
					"OUTCOME_UNKNOWN",
					"No clear answer came back, so the change may or may not have been applied. Call apply_change again with the same arguments to retry with the same idempotency key, or describe_access to check",
				);
			}
			// A failure before anything was sent keeps the preview good for a retry.
			if (error instanceof CliError && error.notSent) throw error;
			pending = undefined;
			throw error;
		}
	}

	const tools: Tool[] = [
		{
			name: "describe_access",
			title: "Who can reach an item",
			description:
				"Lists the owner, the direct members with their role and expiry, and pending invitations of one item on your Rolebook server. Access through a parent item or a team is not listed; use explain_access for one person. Answers NOT_FOUND_OR_DENIED when the item does not exist or the configured identity cannot read its access.",
			inputSchema: objectSchema(
				{ resource: ref("The item, for example {type: project, id: q3-report}") },
				["resource"],
			),
			annotations: READ,
			run: async (args) =>
				plain(
					checkedDescription(
						await call(() => sharing.describeAccess({ resource: refArg(args.resource) })),
						refArg(args.resource),
					),
				) as Record<string, unknown>,
		},
		{
			name: "check_access",
			title: "Check the configured identity's access",
			description:
				"What the configured identity may do on one item. With an action, answers allowed or not; without, lists every action. It checks the identity this server runs as, not another person: use explain_access for someone else.",
			inputSchema: objectSchema(
				{
					resource: ref("The item"),
					action: { ...id, description: "One action, for example delete" },
				},
				["resource"],
			),
			annotations: READ,
			run: async (args) => {
				const resource = refArg(args.resource);
				if (typeof args.action === "string") {
					const action = args.action;
					return { ...checkedDecision(await call(() => sharing.authorize({ resource, action }))) };
				}
				return plain(
					checkedPermissions(await call(() => sharing.permissions({ resource })), resource),
				) as Record<string, unknown>;
			},
		},
		{
			name: "explain_access",
			title: "Explain a decision",
			description:
				"Why a subject can or cannot do an action on an item right now: the deciding rule and the rules considered. The subject defaults to the configured identity. The server must have inspection enabled, and the configured identity must be allowed to inspect.",
			inputSchema: objectSchema(
				{
					resource: ref("The item"),
					action: { ...id, description: "The action, for example delete" },
					subject: ref("Whose access to explain, for example {type: user, id: ada}"),
					field: { ...id, description: "One field of the item" },
				},
				["resource", "action"],
			),
			annotations: READ,
			run: async (args) => {
				const input = {
					resource: refArg(args.resource),
					action: args.action as string,
					...(args.subject === undefined ? {} : { subject: refArg(args.subject) }),
					...(args.field === undefined ? {} : { field: args.field as string }),
				};
				return plain(checkedExplanation(await call(() => sharing.explain(input)), input)) as Record<
					string,
					unknown
				>;
			},
		},
		{
			name: "list_accessible",
			title: "Items the configured identity can reach",
			description:
				"Lists the items of one type the configured identity can do an action on, one page at a time.",
			inputSchema: objectSchema(
				{
					type: { ...id, description: "The resource type, for example project" },
					action: { ...id, description: "The action" },
					limit,
					cursor,
				},
				["type", "action"],
			),
			annotations: READ,
			run: async (args) => {
				const input = {
					type: args.type as string,
					action: args.action as string,
					limit: (args.limit as number | undefined) ?? 50,
					...(args.cursor === undefined ? {} : { cursor: args.cursor as string }),
				};
				return { ...checkedPage(await call(() => sharing.listAccessible(input)), input.type) };
			},
		},
		{
			name: "audit_history",
			title: "Access history of an item",
			description: "Who changed access to one item, and when, newest first, one page at a time.",
			inputSchema: objectSchema({ resource: ref("The item"), limit, cursor }, ["resource"]),
			annotations: READ,
			run: async (args) => {
				const input = {
					resource: refArg(args.resource),
					limit: (args.limit as number | undefined) ?? 50,
					...(args.cursor === undefined ? {} : { cursor: args.cursor as string }),
				};
				return plain(
					checkedHistory(await call(() => sharing.auditHistory(input)), input.resource),
				) as Record<string, unknown>;
			},
		},
	];
	const changeTools: Tool[] = [
		{
			name: "grant_role",
			title: "Preview giving someone a role",
			description: `Previews giving a subject a role on an item, optionally until a date. ${WRITE_NOTE}`,
			inputSchema: objectSchema(
				{
					resource: ref("The item"),
					subject: ref("Who gets access, for example {type: team, id: design}"),
					role: { ...id, description: "The member role, for example editor" },
					expiresAt: expiry,
				},
				["resource", "subject", "role"],
			),
			annotations: PREVIEW,
			run: async (args) =>
				preview({
					kind: "grantRole",
					resource: refArg(args.resource),
					subject: refArg(args.subject),
					role: args.role as string,
					...(args.expiresAt === undefined
						? {}
						: { expiresAt: expiryArg(args.expiresAt, "expiresAt") }),
				}),
		},
		{
			name: "change_role",
			title: "Preview changing someone's role",
			description: `Previews changing a member's role on an item. Without expiresAt or permanent, the current expiry stays. ${WRITE_NOTE}`,
			inputSchema: objectSchema(
				{
					resource: ref("The item"),
					subject: ref("The member"),
					role: { ...id, description: "The new member role" },
					expiresAt: expiry,
					permanent: { type: "boolean", description: "true removes the expiry" },
				},
				["resource", "subject", "role"],
			),
			annotations: PREVIEW,
			run: async (args) => {
				if (args.permanent === true && args.expiresAt !== undefined) {
					throw new CliError("INVALID_ARGUMENTS", "Give expiresAt or permanent, not both");
				}
				return preview({
					kind: "changeRole",
					resource: refArg(args.resource),
					subject: refArg(args.subject),
					role: args.role as string,
					...(args.permanent === true
						? { expiresAt: null }
						: args.expiresAt === undefined
							? {}
							: { expiresAt: expiryArg(args.expiresAt, "expiresAt") }),
				});
			},
		},
		{
			name: "revoke_member",
			title: "Preview removing someone's access",
			description: `Previews removing a member from an item. ${WRITE_NOTE}`,
			inputSchema: objectSchema({ resource: ref("The item"), subject: ref("The member") }, [
				"resource",
				"subject",
			]),
			annotations: PREVIEW,
			run: async (args) =>
				preview({
					kind: "revokeMember",
					resource: refArg(args.resource),
					subject: refArg(args.subject),
				}),
		},
		{
			name: "apply_change",
			title: "Apply a previewed change",
			description:
				"Applies the change last previewed by grant_role, change_role or revoke_member, after the user has seen the preview and agreed. Restate the change exactly as the preview returned it, with its confirmation; anything else is refused. Only the newest preview can be applied, once, within 10 minutes. If access to the item changed since the preview, nothing is applied and the change must be previewed again.",
			inputSchema: objectSchema(
				{
					confirmation: {
						type: "string",
						minLength: 36,
						maxLength: 36,
						description: "The confirmation from the preview",
					},
					kind: {
						type: "string",
						enum: ["grantRole", "changeRole", "revokeMember"],
						description: "The previewed change's kind, restated",
					},
					resource: ref("The previewed item, restated"),
					subject: ref("The previewed subject, restated"),
					role: { ...id, description: "The previewed role, restated (not for revokeMember)" },
					expiresAt: expiry,
					permanent: { type: "boolean", description: "Restate true when the preview had it" },
				},
				["confirmation", "kind", "resource", "subject"],
			),
			annotations: {
				readOnlyHint: false,
				destructiveHint: true,
				idempotentHint: false,
				openWorldHint: false,
			},
			run: apply,
		},
	];
	if (!context.readOnly) tools.push(...changeTools);

	const policyPath = context.policyPath;
	if (policyPath !== undefined) {
		const policy = (): Promise<RolebookPolicy> => loadPolicy(policyPath, context.cwd);
		tools.push(
			{
				name: "get_policy",
				title: "Read the policy",
				description: "Reads your local policy file: its version, resource types and their actions.",
				inputSchema: objectSchema({}, []),
				annotations: READ,
				run: async () => summarise(await policy()),
			},
			{
				name: "list_roles",
				title: "List the roles",
				description:
					"Lists the roles in your local policy file, with each role's scope, inherited roles and rules.",
				inputSchema: objectSchema({}, []),
				annotations: READ,
				run: async () => ({ roles: plain((await policy()).roles) }),
			},
		);
	}

	tools.push({
		name: "what_if_report",
		title: "What a policy change would do",
		description:
			"Reports, without changing anything, what replacing the baseline policy with a candidate would do: the sample checks it decides differently (baseline, candidate and checks go together), a saved server impact preview (impact), optionally what a guardrail policy would have done to recorded decisions (guardrail, decisions, since and until go together), and optionally how the candidate compares with a legacy system's decisions (shadow, which needs the candidate). Give the checks, an impact preview, or both. Every path is a .json file relative to this server's working directory. With candidate and checks, the baseline defaults to ROLEBOOK_POLICY.",
		inputSchema: objectSchema(
			{
				baseline: jsonPath("The policy in force. Default: ROLEBOOK_POLICY"),
				candidate: jsonPath("The policy you would ship"),
				checks: jsonPath('Sample checks: {"checks": [{"name"?, "request"}]}'),
				guardrail: jsonPath("A guardrail policy to replay over the decisions"),
				decisions: jsonPath("Recorded decisions to replay the guardrail over"),
				since: { ...windowTime, description: "Start of the window, inclusive" },
				until: { ...windowTime, description: "End of the window, exclusive" },
				shadow: jsonPath('Shadow samples: {"runId", "samples", ...}'),
				impact: jsonPath("A saved policies.previewImpact result from your server"),
			},
			[],
		),
		annotations: READ,
		run: async (args) => {
			const given = args.baseline as string | undefined;
			const wantsOffline = args.candidate !== undefined || args.checks !== undefined;
			// ROLEBOOK_POLICY stands in only for a baseline the offline comparison needs.
			const defaulted = given === undefined && wantsOffline ? context.policyPath : undefined;
			if (wantsOffline && given === undefined && defaulted === undefined) {
				throw new CliError(
					"INVALID_ARGUMENTS",
					"Give baseline, or configure ROLEBOOK_POLICY for this server",
				);
			}
			const offline = offlineSources(
				{
					baseline: given ?? defaulted,
					candidate: args.candidate as string | undefined,
					checks: args.checks as string | undefined,
				},
				(name) => name,
			);
			const guardrail = guardrailSources(
				{
					guardrail: args.guardrail as string | undefined,
					decisions: args.decisions as string | undefined,
					since: args.since as string | undefined,
					until: args.until as string | undefined,
				},
				(name) => name,
			);
			const report = await buildWhatIf(
				{
					...(offline === undefined ? {} : { offline }),
					...(args.impact === undefined ? {} : { impact: args.impact as string }),
					...(guardrail === undefined ? {} : { guardrail }),
					...(args.shadow === undefined ? {} : { shadow: args.shadow as string }),
				},
				agentReaders(context.cwd, defaulted),
			);
			return { ...report };
		},
	});

	const byName = new Map(tools.map((tool) => [tool.name, tool]));

	return {
		definitions: () =>
			tools.map(({ name, title, description, inputSchema, annotations }) => ({
				name,
				title,
				description,
				inputSchema,
				annotations,
			})),
		call: async (name, args) => {
			const tool = byName.get(name);
			if (tool === undefined) return failure("UNKNOWN_TOOL", `There is no tool named ${name}`);
			const problems = validate(tool.inputSchema, args);
			if (problems.length > 0) return failure("INVALID_ARGUMENTS", problems.join("; "));
			try {
				const structured = await tool.run(args as Record<string, unknown>);
				// An answer such as NOT_FOUND_OR_DENIED is a result. Only a change that was not applied is an error.
				const isError = name === "apply_change" && structured.applied === false;
				return {
					content: [{ type: "text", text: safeJson(structured, 2) }],
					structuredContent: structured,
					isError,
				};
			} catch (error) {
				if (error instanceof CliError) return failure(error.code, error.message);
				return failure("INTERNAL", "The tool failed");
			}
		},
	};
}

function failure(code: string, message: string): ToolResult {
	const structured = { ok: false, code, message };
	return {
		content: [{ type: "text", text: safeText(`${code}: ${message}`) }],
		structuredContent: structured,
		isError: true,
	};
}
