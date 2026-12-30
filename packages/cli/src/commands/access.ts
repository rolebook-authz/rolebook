import type { ClientAuditHistoryResult } from "@rolebook/client";
import {
	booleanFlag,
	integerFlag,
	noPositionals,
	type ParsedArgs,
	parseArgs,
	requiredFlag,
	stringFlag,
	usage,
} from "../args.js";
import {
	type AccessChange,
	applyChange,
	type ChangePreview,
	checkConfirmation,
	confirmationOf,
	previewChange,
} from "../changes.js";
import { resolveServerConfig } from "../config.js";
import { type CliIo, EXIT } from "../io.js";
import { emit, plain } from "../output.js";
import { formatRef, parseExpiry, parseRef } from "../refs.js";
import { call, type Client, client, describeAccess, type DescriptionResult } from "../remote.js";
import { checkedDecision, checkedHistory, checkedPage, checkedPermissions } from "../verify.js";

export const ACCESS_HELP = `Usage: rolebook access <command> [options]

Reads and changes access through your own Rolebook server, as the configured identity.

Read:
  check --resource <type:id> --action <action>   Can the configured identity do this?
  permissions --resource <type:id>               Every action the configured identity has
  describe --resource <type:id>                  Owner, direct and inherited members, invitations
  list --type <type> --action <action>           Items the configured identity can reach
       [--limit 1-100] [--cursor <cursor>]
  history --resource <type:id> [--limit 1-100] [--cursor <cursor>]
                                                 Who changed access, and when

Change a direct membership (preview first, then repeat with --confirm <confirmation> using
the value the preview prints):
  grant --resource <type:id> --subject <type:id> --role <role> [--until <date>]
  change --resource <type:id> --subject <type:id> --role <role> [--until <date> | --permanent]
  revoke --resource <type:id> --subject <type:id>

Common options:
  --url <url>   The Sharing API URL. Default: ROLEBOOK_URL
  --json        Print JSON

Exit status: 0 done or allowed, 1 denied, not found or not applied, 2 error.`;

const COMMON = { url: "string", json: "boolean" } as const;

function connectFrom(args: ParsedArgs, io: CliIo): Client {
	return client(resolveServerConfig(io.env, stringFlag(args, "url")), io.fetch);
}

/**
 * The next-page hint. A cursor is shown as an argument to copy only when it uses plain token
 * characters, and then attached and single-quoted, so a shell passes it unchanged (no `~`
 * expansion) and the parser cannot take a value such as `--next` for a flag. Otherwise it is only
 * in --json.
 */
export function moreLine(cursor: string): string {
	return /^[A-Za-z0-9._~:+/=-]{1,4096}$/.test(cursor)
		? `More: --cursor='${cursor}'`
		: "More results: run with --json to read the next cursor";
}

/**
 * One `access list` page as text lines. The global "none at all" message is earned only by an
 * exhausted first page (no cursor was given): an empty page that can be continued — or any page
 * after the first — says only that this page is empty, and keeps its continuation line.
 */
export function listLines(
	page: {
		readonly resources: readonly { readonly resource: { type: string; id: string } }[];
		readonly nextCursor?: string;
		readonly exhausted: boolean;
	},
	type: string,
	action: string,
	firstPage: boolean,
): string[] {
	return [
		...(page.resources.length === 0
			? [
					firstPage && page.exhausted
						? `No ${type} the configured identity can ${action}.`
						: "No matches on this page.",
				]
			: []),
		...page.resources.map((entry) => formatRef(entry.resource)),
		...(page.nextCursor === undefined ? [] : [moreLine(page.nextCursor)]),
	];
}

function roleLabel(entry: { readonly role: string; readonly roleUnavailable?: true }): string {
	return entry.roleUnavailable ? `${entry.role} (unavailable)` : entry.role;
}

function describeLines(result: DescriptionResult): string[] {
	if (!result.ok)
		return ["NOT_FOUND_OR_DENIED: not found, or the configured identity cannot read its access"];
	const access = result.access;
	const lines = [
		`${formatRef(access.resource)}  (sharing revision ${access.sharingRevision})`,
		`Owner: ${formatRef(access.owner.subject)} since ${access.owner.createdAt.toISOString()}`,
	];
	const heading = access.inherited ? "Direct members:" : "Members:";
	lines.push(access.members.length === 0 ? `${heading} none` : heading);
	for (const member of access.members) {
		const until = member.expiresAt === undefined ? "" : ` until ${member.expiresAt.toISOString()}`;
		lines.push(`  ${formatRef(member.subject)}  ${roleLabel(member)}${until}`);
	}
	if (access.inherited) {
		lines.push("Inherited members:");
		for (const member of access.inherited) {
			const until =
				member.expiresAt === undefined ? "" : ` until ${member.expiresAt.toISOString()}`;
			lines.push(
				`  ${formatRef(member.subject)}  ${roleLabel(member)}${until} from ${formatRef(member.from)} (depth ${member.depth})`,
			);
		}
	}
	if (access.invitations !== undefined && access.invitations.length > 0) {
		lines.push("Pending invitations:");
		for (const invitation of access.invitations) {
			const to =
				invitation.recipient.type === "email"
					? invitation.recipient.email
					: formatRef(invitation.recipient.subject);
			lines.push(
				`  ${invitation.id}  ${to}  ${roleLabel(invitation)}  expires ${invitation.expiresAt.toISOString()}`,
			);
		}
	}
	return lines;
}

function historyLines(result: ClientAuditHistoryResult): string[] {
	if (!result.ok)
		return ["NOT_FOUND_OR_DENIED: not found, or the configured identity cannot read its history"];
	const page = result.page;
	const lines = page.events.length === 0 ? ["No access changes recorded."] : [];
	for (const event of page.events) {
		const subject = event.subject === undefined ? "" : ` ${formatRef(event.subject)}`;
		lines.push(
			`${event.occurredAt.toISOString()}  ${formatRef(event.actor)}  ${event.action}${subject}`,
		);
	}
	if (page.nextCursor !== undefined) lines.push(moreLine(page.nextCursor));
	return lines;
}

export function previewLines(preview: ChangePreview): string[] {
	return [
		preview.summary,
		...preview.warnings.map((warning) => `Warning: ${warning}`),
		`Read at sharing revision ${preview.sharingRevision}`,
	];
}

async function runChange(
	kind: AccessChange["kind"],
	argv: readonly string[],
	io: CliIo,
): Promise<number> {
	const args = parseArgs(argv, {
		...COMMON,
		resource: "string",
		subject: "string",
		role: "string",
		until: "string",
		permanent: "boolean",
		confirm: "string",
	});
	noPositionals(args);
	const resource = parseRef(requiredFlag(args, "resource"), "resource");
	const subject = parseRef(requiredFlag(args, "subject"), "subject");
	const until = stringFlag(args, "until");
	const permanent = booleanFlag(args, "permanent");
	let change: AccessChange;
	if (kind === "revokeMember") {
		if (args.flags.role !== undefined || until !== undefined || permanent) {
			throw usage("revoke takes only --resource and --subject");
		}
		change = { kind, resource, subject };
	} else if (kind === "grantRole") {
		if (permanent) throw usage("--permanent is for change; a grant without --until is permanent");
		const role = requiredFlag(args, "role");
		change = {
			kind,
			resource,
			subject,
			role,
			...(until === undefined ? {} : { expiresAt: parseExpiry(until, "until") }),
		};
	} else {
		if (permanent && until !== undefined) throw usage("Use --until or --permanent, not both");
		const role = requiredFlag(args, "role");
		change = {
			kind,
			resource,
			subject,
			role,
			...(permanent
				? { expiresAt: null }
				: until === undefined
					? {}
					: { expiresAt: parseExpiry(until, "until") }),
		};
	}
	const json = booleanFlag(args, "json");
	const sharing = connectFrom(args, io);
	const preview = await previewChange(sharing, change);
	const confirmed = stringFlag(args, "confirm");
	if (confirmed === undefined) {
		const confirmation = confirmationOf(preview);
		emit(io, json, { applied: false, preview: plain(preview), confirm: confirmation }, () => [
			...previewLines(preview),
			"Nothing was changed. To apply exactly this change, run the same command with",
			`  --confirm ${confirmation}`,
		]);
		return EXIT.ok;
	}
	// The confirmation must be for this change, on the revision the person read.
	checkConfirmation(confirmed, preview);
	const outcome = await applyChange(sharing, preview);
	emit(io, json, { applied: outcome.applied, preview: plain(preview), outcome }, () => [
		...previewLines(preview),
		outcome.applied
			? `${outcome.code === "APPLIED" ? "Applied" : "Already applied"}. New sharing revision ${outcome.sharingRevision}`
			: `Not applied: ${outcome.code}`,
	]);
	return outcome.applied ? EXIT.ok : EXIT.negative;
}

export async function runAccess(argv: readonly string[], io: CliIo): Promise<number> {
	const [command, ...rest] = argv;
	switch (command) {
		case "check": {
			const args = parseArgs(rest, { ...COMMON, resource: "string", action: "string" });
			noPositionals(args);
			const resource = parseRef(requiredFlag(args, "resource"), "resource");
			const action = requiredFlag(args, "action");
			const sharing = connectFrom(args, io);
			const decision = checkedDecision(await call(() => sharing.authorize({ resource, action })));
			emit(io, booleanFlag(args, "json"), decision, () => [
				`${decision.allowed ? "ALLOWED" : "DENIED"}  ${action} on ${formatRef(resource)} (${decision.code})`,
			]);
			return decision.allowed ? EXIT.ok : EXIT.negative;
		}
		case "permissions": {
			const args = parseArgs(rest, { ...COMMON, resource: "string" });
			noPositionals(args);
			const resource = parseRef(requiredFlag(args, "resource"), "resource");
			const sharing = connectFrom(args, io);
			const result = checkedPermissions(
				await call(() => sharing.permissions({ resource })),
				resource,
			);
			emit(io, booleanFlag(args, "json"), result, () =>
				result.ok
					? [
							`${formatRef(resource)}  (sharing revision ${result.permissions.sharingRevision})`,
							...Object.entries(result.permissions.allowed).map(
								([action, allowed]) => `  ${allowed ? "✓" : "✗"} ${action}`,
							),
						]
					: ["NOT_FOUND_OR_DENIED: not found, or the configured identity cannot read it"],
			);
			return result.ok ? EXIT.ok : EXIT.negative;
		}
		case "describe": {
			const args = parseArgs(rest, { ...COMMON, resource: "string" });
			noPositionals(args);
			const resource = parseRef(requiredFlag(args, "resource"), "resource");
			const sharing = connectFrom(args, io);
			const result = await describeAccess(sharing, resource);
			emit(io, booleanFlag(args, "json"), plain(result), () => describeLines(result));
			return result.ok ? EXIT.ok : EXIT.negative;
		}
		case "list": {
			const args = parseArgs(rest, {
				...COMMON,
				type: "string",
				action: "string",
				limit: "string",
				cursor: "string",
			});
			noPositionals(args);
			const type = requiredFlag(args, "type");
			const action = requiredFlag(args, "action");
			const limit = integerFlag(args, "limit", 50, 1, 100);
			const cursor = stringFlag(args, "cursor");
			const sharing = connectFrom(args, io);
			const page = checkedPage(
				await call(() =>
					sharing.listAccessible({
						type,
						action,
						limit,
						...(cursor === undefined ? {} : { cursor }),
					}),
				),
				type,
			);
			emit(io, booleanFlag(args, "json"), page, () =>
				listLines(page, type, action, cursor === undefined),
			);
			return EXIT.ok;
		}
		case "history": {
			const args = parseArgs(rest, {
				...COMMON,
				resource: "string",
				limit: "string",
				cursor: "string",
			});
			noPositionals(args);
			const resource = parseRef(requiredFlag(args, "resource"), "resource");
			const limit = integerFlag(args, "limit", 50, 1, 100);
			const cursor = stringFlag(args, "cursor");
			const sharing = connectFrom(args, io);
			const result = checkedHistory(
				await call(() =>
					sharing.auditHistory({ resource, limit, ...(cursor === undefined ? {} : { cursor }) }),
				),
				resource,
			);
			emit(io, booleanFlag(args, "json"), plain(result), () => historyLines(result));
			return result.ok ? EXIT.ok : EXIT.negative;
		}
		case "grant":
			return runChange("grantRole", rest, io);
		case "change":
			return runChange("changeRole", rest, io);
		case "revoke":
			return runChange("revokeMember", rest, io);
		case undefined:
			throw usage("rolebook access needs a command. Run rolebook access --help");
		default:
			throw usage(`Unknown access command ${command}. Run rolebook access --help`);
	}
}
