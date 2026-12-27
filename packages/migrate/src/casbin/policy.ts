import type { RecordTypes } from "./model.js";
import {
	CASBIN_LIMITS,
	type CasbinCounts,
	type CasbinFindingCode,
	type Findings,
} from "./report.js";
import type { Steps } from "./text.js";

/** The longest chain of role links the documented profile covers. */
const MAX_ROLE_LINKS = 10;

/** One policy line that is neither blank nor a comment. */
export interface Row {
	readonly text: string;
	readonly line: number;
}

/** The rows of a policy. At most one more than the bound is collected. */
export function collectRows(lines: readonly string[]): Row[] {
	const rows: Row[] = [];
	for (const [index, raw] of lines.entries()) {
		const text = raw.trim();
		if (text !== "" && !text.startsWith("#")) rows.push({ text, line: index + 1 });
		if (rows.length > CASBIN_LIMITS.policyRows) break;
	}
	return rows;
}

/**
 * The fields of one row, or undefined when its quotes are misplaced. A field is either bare, with
 * no quote in it, or wholly quoted with inner quotes doubled.
 */
export function splitRow(text: string, steps: Steps): string[] | undefined {
	const fields: string[] = [];
	let index = 0;
	const skipSpaces = () => {
		while (text[index] === " " || text[index] === "\t") index += 1;
	};
	while (index <= text.length) {
		steps.spend();
		skipSpaces();
		let value = "";
		if (text[index] === '"') {
			for (;;) {
				const close = text.indexOf('"', index + 1);
				if (close === -1) return undefined;
				value += text.slice(index + 1, close);
				index = close + 1;
				if (text[index] !== '"') break;
				value += '"';
			}
			skipSpaces();
			if (index < text.length && text[index] !== ",") return undefined;
		} else {
			const comma = text.indexOf(",", index);
			const end = comma === -1 ? text.length : comma;
			value = text.slice(index, end).trim();
			if (value.includes('"')) return undefined;
			index = end;
		}
		fields.push(value);
		index += 1;
	}
	return fields;
}

/** Whether every closing parenthesis follows its opening one, and none is left open. */
function hasPairedParentheses(value: string): boolean {
	let depth = 0;
	for (const character of value) {
		if (character === "(") depth += 1;
		else if (character === ")") depth -= 1;
		if (depth < 0) return false;
	}
	return depth === 0;
}

/** Whether a value could be split or trimmed in more than one way. */
function isAmbiguous(value: string): boolean {
	return value.includes('"') || value !== value.trim() || !hasPairedParentheses(value);
}

/** Whether an identity is a user or a role, or the finding for one that is not clearly either. */
function classifyIdentity(value: string): "user" | "role" | CasbinFindingCode {
	const [, prefix, name] = /^(user|role):(.*)$/i.exec(value) ?? [];
	if (prefix === undefined || name === undefined) return "UNPREFIXED_IDENTITY";
	if (name === "" || name !== name.trim() || /^(?:user|role):/i.test(name))
		return "AMBIGUOUS_IDENTITY";
	return prefix === "user" || prefix === "role" ? prefix : "AMBIGUOUS_IDENTITY";
}

interface Link {
	readonly to: string;
	readonly line: number;
}

/** The role links of one domain, by the identity they start from. */
type RoleGraph = Map<string, Link[]>;

interface Visit {
	readonly node: string;
	next: number;
	/** The longest chain found from this node, and the line of the link it starts with. */
	depth: number;
	line: number;
}

/**
 * Walks one domain's links depth first, without recursion. Each node and each link takes one step.
 * Returns the line of every link that closes a cycle, and the longest chain with the line of its
 * first link.
 */
function walkRoles(graph: RoleGraph, steps: Steps) {
	const cycles: number[] = [];
	const longest = { depth: 0, line: 0 };
	const finished = new Map<string, number>();
	const active = new Set<string>();
	const stack: Visit[] = [];
	const enter = (node: string) => {
		steps.spend();
		stack.push({ node, next: 0, depth: 0, line: 0 });
		active.add(node);
	};
	for (const start of graph.keys()) {
		if (finished.has(start)) continue;
		enter(start);
		for (let visit = stack.at(-1); visit !== undefined; visit = stack.at(-1)) {
			const link = graph.get(visit.node)?.[visit.next];
			if (link === undefined) {
				finished.set(visit.node, visit.depth);
				active.delete(visit.node);
				stack.pop();
				if (visit.depth > longest.depth) {
					longest.depth = visit.depth;
					longest.line = visit.line;
				}
				continue;
			}
			const known = finished.get(link.to);
			if (known === undefined && !active.has(link.to)) {
				// The link is read again, and takes its step, once the depth of its node is known.
				enter(link.to);
				continue;
			}
			steps.spend();
			visit.next += 1;
			if (known === undefined) cycles.push(link.line);
			else if (known + 1 > visit.depth) {
				visit.depth = known + 1;
				visit.line = link.line;
			}
		}
	}
	return { cycles, longest };
}

/** Checks every row against the model's record types, then the role links of each domain. */
export function analyzePolicy(
	rows: readonly Row[],
	types: RecordTypes | undefined,
	steps: Steps,
	findings: Findings,
): CasbinCounts {
	const totals = { policyRows: 0, roleLinks: 0, allowRows: 0, denyRows: 0, maxRoleDepth: 0 };
	const names = {
		user: new Set<string>(),
		role: new Set<string>(),
		dom: new Set<string>(),
		obj: new Set<string>(),
		act: new Set<string>(),
	};
	const seen = new Set<string>();
	const effects = new Map<string, string>();
	const reported = new Set<string>();
	const graphs = new Map<string, RoleGraph>();
	/** Whether any row is, or could be, a `p` row. */
	let hasPolicyRow = false;

	/** Refuses a row before its record type is certain. */
	const refuseRow = (code: CasbinFindingCode, line: number) => {
		hasPolicyRow = true;
		findings.add(code, "policy", line);
	};
	/** Reports a finding about an identity once, at the first row that has it. */
	const reportIdentity = (code: CasbinFindingCode, value: string, line: number) => {
		const key = `${code}\n${value}`;
		if (!reported.has(key)) findings.add(code, "policy", line);
		reported.add(key);
	};
	/** Records an identity, and reports a user where only a role belongs. */
	const identify = (value: string, line: number, userCode?: CasbinFindingCode) => {
		const kind = classifyIdentity(value);
		if (kind !== "user" && kind !== "role") return reportIdentity(kind, value, line);
		names[kind].add(value);
		if (kind === "user" && userCode !== undefined) reportIdentity(userCode, value, line);
	};

	const readPolicyRow = (
		type: string,
		definition: readonly string[],
		values: readonly string[],
		line: number,
	) => {
		totals.policyRows += 1;
		for (const [index, field] of definition.entries()) {
			const value = values[index] as string;
			if (field === "dom" || field === "obj" || field === "act") names[field].add(value);
			else if (field === "sub" && types?.roles.size) identify(value, line, "DIRECT_USER_GRANT");
		}
		const position = definition.indexOf("eft");
		const effect = position === -1 ? "allow" : (values[position] as string);
		if (effect === "allow") totals.allowRows += 1;
		else if (effect === "deny") totals.denyRows += 1;
		else return findings.add("UNKNOWN_ROW_EFFECT", "policy", line);
		const target = [type, ...values.filter((_, index) => index !== position)].join("\n");
		const earlier = effects.get(target);
		if (earlier === undefined) effects.set(target, effect);
		else if (earlier !== effect) findings.add("CONFLICTING_ROWS", "policy", line);
	};

	const readRoleLink = (type: string, values: readonly string[], line: number) => {
		totals.roleLinks += 1;
		const [member, role, domain] = values as [string, string, string?];
		identify(member, line);
		identify(role, line, "OVERLAPPING_IDENTITY");
		if (domain !== undefined) names.dom.add(domain);
		const key = [type, ...values.slice(2)].join("\n");
		const graph: RoleGraph = graphs.get(key) ?? new Map();
		graphs.set(key, graph);
		const links = graph.get(member) ?? [];
		graph.set(member, links);
		links.push({ to: role, line });
	};

	for (const { text, line } of rows) {
		const [type, ...values] = splitRow(text, steps) ?? [];
		if (type === undefined) {
			refuseRow("MALFORMED_ROW", line);
			continue;
		}
		if ([type, ...values].some(isAmbiguous)) {
			refuseRow("AMBIGUOUS_FIELD", line);
			continue;
		}
		if ([type, ...values].includes("")) {
			refuseRow("EMPTY_FIELD", line);
			continue;
		}
		if (types === undefined) continue;
		const definition = types.policy.get(type);
		const arity = definition?.length ?? types.roles.get(type);
		// A link that takes condition parameters is refused too: skipping it would hide a role.
		if (arity === undefined) {
			findings.add("UNKNOWN_RECORD_TYPE", "policy", line);
			continue;
		}
		if (definition !== undefined) hasPolicyRow = true;
		if (values.length !== arity) {
			findings.add("ROW_ARITY", "policy", line);
			continue;
		}
		const key = [type, ...values].join("\n");
		if (seen.has(key)) {
			findings.add("DUPLICATE_ROW", "policy", line);
			continue;
		}
		seen.add(key);
		if (definition === undefined) readRoleLink(type, values, line);
		else readPolicyRow(type, definition, values, line);
	}

	for (const graph of graphs.values()) {
		const { cycles, longest } = walkRoles(graph, steps);
		for (const line of cycles) findings.add("ROLE_CYCLE", "policy", line);
		if (longest.depth > MAX_ROLE_LINKS) findings.add("ROLE_DEPTH_EXCEEDED", "policy", longest.line);
		totals.maxRoleDepth = Math.max(totals.maxRoleDepth, longest.depth);
	}
	if (types !== undefined && !hasPolicyRow) findings.add("EMPTY_POLICY", "policy");

	return Object.freeze({
		rows: rows.length,
		policyRows: totals.policyRows,
		roleLinks: totals.roleLinks,
		allowRows: totals.allowRows,
		denyRows: totals.denyRows,
		users: names.user.size,
		roles: names.role.size,
		domains: names.dom.size,
		objects: names.obj.size,
		actions: names.act.size,
		maxRoleDepth: totals.maxRoleDepth,
	});
}
