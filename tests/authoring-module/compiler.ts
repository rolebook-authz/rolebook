/**
 * Test-only compiler for reusable conditions and permission sets. It expands a module into an
 * ordinary 1.x policy and hands that to the existing schema-aware compiler. It is not part of
 * `@rolebook/core`: nothing under `src/` may import it. The conversion, the diagnostic mapping and
 * the rule for promoting it are specified in docs/conformance/core-authoring-module-v1.md.
 */
import type { Diagnostic, DiagnosticCode, FactSchema } from "../../src/authoring";
import type { PolicyAnalysisOutcome } from "../../src/internal/authoring-analysis";
import type { Plain, SnapshotLimits } from "../../src/internal/input";
import type { RolebookPolicy } from "../../src/types";

/**
 * The Core internals the compiler uses. The caller passes them from one build of Core, source or
 * `dist`, so this file imports only types and the two registries of schema handles never mix.
 */
export interface CoreInternals {
	readonly DIAGNOSTIC_DEFINITIONS: {
		readonly INVALID_SCHEMA: { readonly message: string };
	};
	readonly MAX: {
		readonly conditionNodes: number;
		readonly depth: number;
		readonly rules: number;
		readonly totalRules: number;
	};
	readonly MAX_DIAGNOSTICS: number;
	readonly POLICY_SNAPSHOT: SnapshotLimits;
	readonly analyze: (input: unknown, schema: unknown) => PolicyAnalysisOutcome;
	readonly hasOwn: (value: object, key: string) => boolean;
	readonly isFactSchemaHandle: (value: unknown) => boolean;
	readonly permission: (value: unknown, wildcard: boolean) => boolean;
	readonly plain: (value: unknown) => value is Plain;
	readonly pointer: (segments: readonly (string | number)[]) => string;
	readonly policyName: (value: unknown) => value is string;
	readonly snapshot: (value: unknown, limits: SnapshotLimits) => unknown;
	readonly snapshotErrorPath: (error: unknown) => readonly (string | number)[] | undefined;
}

type ModuleOnlyCode = "MODULE_SHAPE" | "REFERENCE" | "CYCLE" | "UNUSED" | "EXPANSION_LIMIT";
export type ModuleDiagnosticCode = DiagnosticCode | ModuleOnlyCode;

/**
 * One finding, with `pointer` relative to the module envelope. `usePointer` is present only when a
 * compiler finding was translated into a definition: it names the `ref` or `set` that used it.
 */
export interface ModuleDiagnostic {
	readonly severity: Diagnostic["severity"];
	readonly code: ModuleDiagnosticCode;
	readonly pointer: string;
	readonly message: string;
	readonly usePointer?: string;
}

/**
 * Where one part of the expanded policy came from. `expandedPointer` is relative to the expanded
 * policy; `sourcePointer` and `usePointer` are relative to the module envelope.
 */
export interface ModuleOrigin {
	readonly expandedPointer: string;
	readonly sourcePointer: string;
	readonly usePointer: string;
}

export type CompilePolicyModuleResult =
	| {
			readonly ok: true;
			readonly policy: RolebookPolicy;
			readonly diagnostics: readonly ModuleDiagnostic[];
			readonly truncated: boolean;
			readonly origins: readonly ModuleOrigin[];
	  }
	| {
			readonly ok: false;
			readonly diagnostics: readonly ModuleDiagnostic[];
			readonly truncated: boolean;
	  };

/** Depth of a rule's `where` in a policy: policy, roles, role, rules, rule, where. */
const WHERE_SNAPSHOT_DEPTH = 5;

const MODULE_MESSAGES: Readonly<Record<ModuleOnlyCode, string>> = Object.freeze({
	MODULE_SHAPE: "The module shape is invalid.",
	REFERENCE: "The reference is undefined.",
	CYCLE: "The reference graph contains a cycle.",
	UNUSED: "The definition is unused.",
	EXPANSION_LIMIT: "The expanded policy exceeds a limit.",
});

const ENVELOPE_KEYS = ["conditions", "format", "permissionSets", "policy", "version"] as const;

type Failure = Extract<CompilePolicyModuleResult, { readonly ok: false }>;

interface ModuleCollector {
	add(code: ModuleOnlyCode | "INVALID_SCHEMA", at: string): void;
	/** `undefined` when nothing was recorded, so the next phase may run. */
	failure(): Failure | undefined;
}

function failed(diagnostics: readonly ModuleDiagnostic[], truncated: boolean): Failure {
	return Object.freeze({ ok: false, diagnostics: Object.freeze([...diagnostics]), truncated });
}

/** Own keys in UTF-16 code-unit order. */
function sortedKeys(value: object): string[] {
	return Object.keys(value).sort();
}

interface Child {
	readonly segments: readonly (string | number)[];
	readonly value: unknown;
}

interface WrittenRule {
	readonly rule: Plain;
	readonly at: string;
}

interface Module {
	readonly conditions: Plain;
	readonly permissionSets: Readonly<Record<string, readonly string[]>>;
	readonly policy: unknown;
	readonly rules: readonly WrittenRule[];
}

interface Edge {
	readonly name: string;
	readonly at: string;
}

interface Graph {
	/** Condition names with every dependency before its dependents. */
	readonly order: readonly string[];
	readonly definitions: ReadonlyMap<string, readonly Edge[]>;
	readonly ruleReferences: readonly Edge[];
	readonly ruleSets: readonly Edge[];
}

/** Raised at the first limit the expansion would pass. It never leaves this file. */
class ExpansionOverflow extends Error {
	constructor(
		readonly at: string,
		/** Whether only the snapshot overflowed, at something written in place in a condition. */
		readonly inPlace = false,
	) {
		super(MODULE_MESSAGES.EXPANSION_LIMIT);
	}
}

/** Sums and products stop at one past the limit, so no count can grow beyond it. */
function saturate(limit: number, value: number): number {
	return Math.min(limit + 1, value);
}

/** What a condition costs once every reference in it is expanded. */
interface ConditionCost {
	/** Logical levels below the root. An alias adds none. */
	readonly depth: number;
	/** Logical nodes and leaves, as Core counts them. */
	readonly conditionNodes: number;
	/** Every value the policy snapshot would visit. */
	readonly snapshotNodes: number;
	readonly snapshotDepth: number;
	/** The longest chain of references below the root. */
	readonly hops: number;
}

/** What `snapshot` charges for data that contains no reference. */
function dataCost(value: unknown): { readonly nodes: number; readonly depth: number } {
	if (value === null || typeof value !== "object") return { nodes: 1, depth: 0 };
	let nodes = 1;
	let depth = 0;
	for (const child of Object.values(value)) {
		const cost = dataCost(child);
		nodes += cost.nodes;
		depth = Math.max(depth, cost.depth + 1);
	}
	return { nodes, depth };
}

export interface OriginIndex {
	/** Record substitutions at one expanded pointer from the outermost to the innermost. */
	add(expandedPointer: string, sourcePointer: string, usePointer: string): void;
	/** Every origin by expanded pointer, keeping the outermost first where pointers are equal. */
	sorted(): readonly ModuleOrigin[];
	/**
	 * Map a pointer into the expanded policy to the module. The longest matching prefix of whole
	 * tokens wins. `usePointer` is returned only when the source was used from somewhere else.
	 */
	translate(expanded: string): { readonly pointer: string; readonly usePointer?: string };
}

/** Build the compiler on one build of Core. */
export function createModuleCompiler(core: CoreInternals) {
	const {
		DIAGNOSTIC_DEFINITIONS,
		MAX,
		MAX_DIAGNOSTICS,
		POLICY_SNAPSHOT,
		analyze,
		hasOwn,
		isFactSchemaHandle,
		permission,
		plain,
		pointer,
		policyName,
		snapshot,
		snapshotErrorPath,
	} = core;

	/** Bounds on what a module writes and on what it expands to. */
	const MODULE_LIMITS = Object.freeze({
		/** Conditions and permission sets together. */
		definitions: 128,
		/** Condition references as written, before any is expanded. */
		references: 256,
		/** References followed from a rule to the last definition, aliases included. */
		hops: 16,
		setEntries: 64,
		conditionDepth: MAX.depth,
		conditionNodes: MAX.conditionNodes,
		rulesPerRole: MAX.rules,
		totalRules: MAX.totalRules,
		snapshotNodes: POLICY_SNAPSHOT.nodes,
		snapshotDepth: POLICY_SNAPSHOT.depth,
	});

	/**
	 * The policy profile with one more level, for the envelope around the policy, and with room for the
	 * nodes a module writes that its expansion does not contain. Reachability puts everything a
	 * condition definition writes in place into the expansion at least once, so only these are extra:
	 * - the envelope: its root, `format`, `version` and the two definition maps;
	 * - every permission set at its longest: the list and its entries;
	 * - every `ref` object: the object and its name;
	 * - one node per rule for a `set` object, which is two nodes where the expanded permission is one.
	 * A module within `MODULE_LIMITS` is therefore never refused here for its node count. The cost phase
	 * still holds the expanded policy to `MODULE_LIMITS.snapshotNodes`.
	 */
	const MODULE_SNAPSHOT: SnapshotLimits = Object.freeze({
		...POLICY_SNAPSHOT,
		depth: POLICY_SNAPSHOT.depth + 1,
		nodes:
			MODULE_LIMITS.snapshotNodes +
			5 +
			MODULE_LIMITS.definitions * (1 + MODULE_LIMITS.setEntries) +
			MODULE_LIMITS.references * 2 +
			MODULE_LIMITS.totalRules,
	});

	/**
	 * Records module findings in emission order, once per code and pointer. Every code recorded here is
	 * an error, so a finding past the cap still fails the phase.
	 */
	function createModuleCollector(): ModuleCollector {
		const recorded: ModuleDiagnostic[] = [];
		const seen = new Set<string>();
		return {
			add(code, at) {
				const key = `${code} ${at}`;
				if (seen.has(key)) return;
				seen.add(key);
				if (recorded.length >= MAX_DIAGNOSTICS) return;
				const message =
					code === "INVALID_SCHEMA" ? DIAGNOSTIC_DEFINITIONS[code].message : MODULE_MESSAGES[code];
				recorded.push(Object.freeze({ severity: "error", code, pointer: at, message }));
			},
			failure() {
				return seen.size === 0 ? undefined : failed(recorded, seen.size > MAX_DIAGNOSTICS);
			},
		};
	}

	function at(base: string, ...segments: (string | number)[]): string {
		return `${base}${pointer(segments)}`;
	}

	/** Definition names are policy names without a dot. Names inside the policy keep the 1.x rule. */
	function definitionName(value: unknown): value is string {
		return policyName(value) && !value.includes(".");
	}

	/** The name in a `{ref}` or `{set}` object, or `undefined` for any other value. */
	function marked(value: unknown, marker: "ref" | "set"): string | undefined {
		return plain(value) && hasOwn(value, marker) ? (value[marker] as string) : undefined;
	}

	function validMarker(value: Plain, marker: "ref" | "set"): boolean {
		return Object.keys(value).length === 1 && definitionName(value[marker]);
	}

	/**
	 * The condition positions directly below a logical node, by the 1.x grammar, or `undefined` for
	 * anything else. A leaf's operand is never a condition position, so its contents stay data.
	 */
	function logicalChildren(node: unknown): readonly Child[] | undefined {
		if (!plain(node)) return undefined;
		const keys = Object.keys(node);
		const key = keys[0];
		if (keys.length !== 1 || key === undefined) return undefined;
		const value = node[key];
		if (key === "not") return [{ segments: [key], value }];
		if ((key === "all" || key === "any" || key === "none") && Array.isArray(value))
			return value.map((child, index) => ({ segments: [key, index], value: child }));
		return undefined;
	}

	/** Visit every object marked with `ref` in a written condition, in document order. */
	function visitReferences(
		node: unknown,
		base: string,
		visit: (reference: Plain, at: string) => void,
	): void {
		if (plain(node) && hasOwn(node, "ref")) {
			visit(node, base);
			return;
		}
		for (const child of logicalChildren(node) ?? [])
			visitReferences(child.value, at(base, ...child.segments), visit);
	}

	/** Every rule object as written, with roles in code-unit order. Core reports any other shape. */
	function writtenRules(policy: unknown): readonly WrittenRule[] {
		if (!plain(policy) || !plain(policy.roles)) return [];
		const rules: WrittenRule[] = [];
		for (const roleName of sortedKeys(policy.roles)) {
			const role = policy.roles[roleName];
			if (!plain(role) || !Array.isArray(role.rules)) continue;
			for (const [index, rule] of role.rules.entries())
				if (plain(rule))
					rules.push({ rule, at: pointer(["policy", "roles", roleName, "rules", index]) });
		}
		return rules;
	}

	function checkPermissionSet(value: unknown, base: string, collector: ModuleCollector): void {
		if (!Array.isArray(value) || value.length === 0 || value.length > MODULE_LIMITS.setEntries) {
			collector.add("MODULE_SHAPE", base);
			return;
		}
		const seen = new Set<unknown>();
		for (const [index, entry] of value.entries()) {
			if (!permission(entry, false) || seen.has(entry))
				collector.add("MODULE_SHAPE", at(base, index));
			seen.add(entry);
		}
	}

	function checkReferences(node: unknown, base: string, collector: ModuleCollector): void {
		visitReferences(node, base, (reference, where) => {
			if (!validMarker(reference, "ref")) collector.add("MODULE_SHAPE", where);
		});
	}

	function checkDefinitions(
		value: unknown,
		base: string,
		collector: ModuleCollector,
		check: (definition: unknown, base: string, collector: ModuleCollector) => void,
	): void {
		if (!plain(value)) {
			collector.add("MODULE_SHAPE", base);
			return;
		}
		for (const name of sortedKeys(value)) {
			const entry = at(base, name);
			if (!definitionName(name)) collector.add("MODULE_SHAPE", entry);
			check(value[name], entry, collector);
		}
	}

	/** Check everything the module adds to the 1.x grammar. The policy's own faults are left to Core. */
	function checkShape(input: unknown, collector: ModuleCollector): Module | undefined {
		if (!plain(input)) {
			collector.add("MODULE_SHAPE", "");
			return undefined;
		}
		const rules = writtenRules(input.policy);
		for (const key of [...new Set([...Object.keys(input), ...ENVELOPE_KEYS])].sort()) {
			const base = pointer([key]);
			if (!hasOwn(input, key) || !(ENVELOPE_KEYS as readonly string[]).includes(key))
				collector.add("MODULE_SHAPE", base);
			else if (key === "format" && input.format !== "rolebook-module")
				collector.add("MODULE_SHAPE", base);
			else if (key === "version" && input.version !== 1) collector.add("MODULE_SHAPE", base);
			else if (key === "conditions")
				checkDefinitions(input.conditions, base, collector, checkReferences);
			else if (key === "permissionSets")
				checkDefinitions(input.permissionSets, base, collector, checkPermissionSet);
			else if (key === "policy")
				for (const written of rules) {
					const { permission: granted, where } = written.rule;
					if (plain(granted) && hasOwn(granted, "set") && !validMarker(granted, "set"))
						collector.add("MODULE_SHAPE", at(written.at, "permission"));
					checkReferences(where, at(written.at, "where"), collector);
				}
		}
		return {
			conditions: input.conditions as Plain,
			permissionSets: input.permissionSets as Module["permissionSets"],
			policy: input.policy,
			rules,
		};
	}

	function edgesOf(node: unknown, base: string): readonly Edge[] {
		const edges: Edge[] = [];
		visitReferences(node, base, (reference, where) =>
			edges.push({ name: reference.ref as string, at: where }),
		);
		return edges;
	}

	/** Resolve every reference, walking definitions in name order and then the rules. */
	function buildGraph(module: Module, collector: ModuleCollector): Graph {
		const names = sortedKeys(module.conditions);
		const definitions = new Map(
			names.map((name) => [name, edgesOf(module.conditions[name], pointer(["conditions", name]))]),
		);
		const marks = new Map<string, "visiting" | "finished">();
		const order: string[] = [];
		const visit = (name: string): void => {
			marks.set(name, "visiting");
			for (const edge of definitions.get(name) as readonly Edge[]) {
				if (!definitions.has(edge.name)) collector.add("REFERENCE", edge.at);
				else if (marks.get(edge.name) === "visiting") collector.add("CYCLE", edge.at);
				else if (!marks.has(edge.name)) visit(edge.name);
			}
			marks.set(name, "finished");
			order.push(name);
		};
		for (const name of names) if (!marks.has(name)) visit(name);

		const ruleReferences: Edge[] = [];
		const ruleSets: Edge[] = [];
		for (const written of module.rules) {
			const set = marked(written.rule.permission, "set");
			if (set !== undefined) {
				const edge = { name: set, at: at(written.at, "permission") };
				if (hasOwn(module.permissionSets, set)) ruleSets.push(edge);
				else collector.add("REFERENCE", edge.at);
			}
			for (const edge of edgesOf(written.rule.where, at(written.at, "where"))) {
				if (definitions.has(edge.name)) ruleReferences.push(edge);
				else collector.add("REFERENCE", edge.at);
			}
		}
		return { order, definitions, ruleReferences, ruleSets };
	}

	function checkReachability(module: Module, graph: Graph, collector: ModuleCollector): void {
		const reached = new Set<string>();
		const pending = graph.ruleReferences.map((edge) => edge.name);
		for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
			if (reached.has(name)) continue;
			reached.add(name);
			for (const edge of graph.definitions.get(name) as readonly Edge[]) pending.push(edge.name);
		}
		for (const name of graph.definitions.keys())
			if (!reached.has(name)) collector.add("UNUSED", pointer(["conditions", name]));
		const usedSets = new Set(graph.ruleSets.map((edge) => edge.name));
		for (const name of sortedKeys(module.permissionSets))
			if (!usedSets.has(name)) collector.add("UNUSED", pointer(["permissionSets", name]));
	}

	/**
	 * Cost a written condition without expanding it. References are charged at every occurrence from
	 * the costs already known for their definitions. Throws at the first node or reference, in document
	 * order, that would pass a limit; `snapshotBudget` is how much of the policy snapshot is left.
	 */
	function conditionCost(
		root: unknown,
		base: string,
		known: ReadonlyMap<string, ConditionCost>,
		snapshotBudget: number = MODULE_LIMITS.snapshotNodes,
	): ConditionCost {
		const total = { depth: 0, conditionNodes: 0, snapshotNodes: 0, snapshotDepth: 0, hops: 0 };
		const charge = (cost: ConditionCost, where: string, reference: boolean): void => {
			total.depth = Math.max(total.depth, cost.depth);
			total.conditionNodes = saturate(
				MODULE_LIMITS.conditionNodes,
				total.conditionNodes + cost.conditionNodes,
			);
			total.snapshotNodes = saturate(snapshotBudget, total.snapshotNodes + cost.snapshotNodes);
			total.snapshotDepth = Math.max(total.snapshotDepth, cost.snapshotDepth);
			total.hops = Math.max(total.hops, cost.hops);
			if (
				total.depth > MODULE_LIMITS.conditionDepth ||
				total.conditionNodes > MODULE_LIMITS.conditionNodes ||
				WHERE_SNAPSHOT_DEPTH + total.snapshotDepth > MODULE_LIMITS.snapshotDepth ||
				total.hops > MODULE_LIMITS.hops
			)
				throw new ExpansionOverflow(where);
			if (total.snapshotNodes > snapshotBudget) throw new ExpansionOverflow(where, !reference);
		};
		const walk = (node: unknown, where: string, depth: number, snapshotDepth: number): void => {
			const name = marked(node, "ref");
			if (name !== undefined) {
				const cost = known.get(name) as ConditionCost;
				charge(
					{
						...cost,
						depth: depth + cost.depth,
						snapshotDepth: snapshotDepth + cost.snapshotDepth,
						hops: cost.hops + 1,
					},
					where,
					true,
				);
				return;
			}
			const children = logicalChildren(node);
			if (children === undefined) {
				const data = dataCost(node);
				charge(
					{
						depth,
						conditionNodes: 1,
						snapshotNodes: data.nodes,
						snapshotDepth: snapshotDepth + data.depth,
						hops: 0,
					},
					where,
					false,
				);
				return;
			}
			// `not` holds its child directly; the other operators hold an array, one more container.
			const containers = hasOwn(node as Plain, "not") ? 1 : 2;
			charge(
				{ depth, conditionNodes: 1, snapshotNodes: containers, snapshotDepth, hops: 0 },
				where,
				false,
			);
			for (const child of children)
				walk(child.value, at(where, ...child.segments), depth + 1, snapshotDepth + containers);
		};
		walk(root, base, 0, 0);
		return total;
	}

	function checkWrittenLimits(module: Module, graph: Graph): void {
		const conditions = graph.order.length;
		const sets = Object.keys(module.permissionSets).length;
		if (conditions + sets > MODULE_LIMITS.definitions)
			throw new ExpansionOverflow(
				pointer([conditions > MODULE_LIMITS.definitions ? "conditions" : "permissionSets"]),
			);
		const references = [...graph.definitions.values(), graph.ruleReferences].flat();
		const overflowing = references[MODULE_LIMITS.references];
		if (overflowing !== undefined) throw new ExpansionOverflow(overflowing.at);
	}

	/** Charges the expanded policy in the order it would be emitted, without building it. */
	class PolicyCost {
		private snapshotNodes = 0;
		private rules = 0;

		constructor(
			private readonly module: Module,
			private readonly conditions: ReadonlyMap<string, ConditionCost>,
		) {}

		charge(): void {
			const { policy } = this.module;
			if (!plain(policy)) {
				this.add(dataCost(policy).nodes, "/policy");
				return;
			}
			this.add(1, "/policy");
			for (const key of Object.keys(policy)) {
				const base = pointer(["policy", key]);
				const value = policy[key];
				if (key !== "roles" || !plain(value)) {
					this.add(dataCost(value).nodes, base);
					continue;
				}
				this.add(1, base);
				for (const roleName of Object.keys(value)) this.role(value[roleName], at(base, roleName));
			}
		}

		private add(nodes: number, base: string): void {
			this.snapshotNodes = saturate(MODULE_LIMITS.snapshotNodes, this.snapshotNodes + nodes);
			if (this.snapshotNodes > MODULE_LIMITS.snapshotNodes) throw new ExpansionOverflow(base);
		}

		private role(role: unknown, base: string): void {
			if (!plain(role)) {
				this.add(dataCost(role).nodes, base);
				return;
			}
			this.add(1, base);
			for (const key of Object.keys(role)) {
				const value = role[key];
				const keyBase = at(base, key);
				if (key !== "rules" || !Array.isArray(value)) {
					this.add(dataCost(value).nodes, keyBase);
					continue;
				}
				this.add(1, keyBase);
				let emitted = 0;
				for (const [index, rule] of value.entries()) {
					const granted = plain(rule) ? rule.permission : undefined;
					const ruleBase = at(keyBase, index);
					const use = marked(granted, "set") === undefined ? undefined : at(ruleBase, "permission");
					const copies = expandPermission(granted, this.module.permissionSets).length;
					// Copies emitted before the rule count runs out can pass another limit first.
					const fitting = Math.min(
						copies,
						MODULE_LIMITS.rulesPerRole - emitted,
						MODULE_LIMITS.totalRules - this.rules,
					);
					if (fitting > 0) this.rule(rule, ruleBase, use, fitting);
					if (fitting < copies) throw new ExpansionOverflow(use ?? keyBase);
					emitted += copies;
					this.rules += copies;
				}
			}
		}

		private rule(rule: unknown, base: string, use: string | undefined, copies: number): void {
			if (!plain(rule)) {
				this.add(dataCost(rule).nodes, base);
				return;
			}
			const left = MODULE_LIMITS.snapshotNodes - this.snapshotNodes;
			const perCopy = this.copy(rule, base, use, left);
			// Every copy costs the same, so skip the ones that fit and find where the next overflows.
			if (copies * perCopy > left) this.copy(rule, base, use, left % perCopy);
			this.add(copies * perCopy, base);
		}

		/** Snapshot nodes of one emitted copy. Throws at the first part, in key order, over a limit. */
		private copy(rule: Plain, base: string, use: string | undefined, budget: number): number {
			let nodes = 0;
			const spend = (count: number): void => {
				nodes = saturate(budget, nodes + count);
				if (nodes > budget) throw new ExpansionOverflow(use ?? base);
			};
			spend(1);
			for (const key of Object.keys(rule)) {
				if (key === "where") spend(this.where(rule.where, at(base, key), use, budget - nodes));
				// An expanded permission is one string, however it was written.
				else spend(key === "permission" && use ? 1 : dataCost(rule[key]).nodes);
			}
			return nodes;
		}

		/** When a rule that uses a set fills the snapshot, blame a condition reference or else the set. */
		private where(where: unknown, base: string, use: string | undefined, budget: number): number {
			try {
				return conditionCost(where, base, this.conditions, budget).snapshotNodes;
			} catch (error) {
				if (use !== undefined && (error as ExpansionOverflow).inPlace)
					throw new ExpansionOverflow(use);
				throw error;
			}
		}
	}

	function checkCost(module: Module, graph: Graph, collector: ModuleCollector): void {
		try {
			checkWrittenLimits(module, graph);
			const costs = new Map<string, ConditionCost>();
			for (const name of graph.order)
				costs.set(
					name,
					conditionCost(module.conditions[name], pointer(["conditions", name]), costs),
				);
			new PolicyCost(module, costs).charge();
		} catch (error) {
			if (!(error instanceof ExpansionOverflow)) throw error;
			collector.add("EXPANSION_LIMIT", error.at);
		}
	}

	/** Collects origins during expansion and maps compiler pointers back through them. */
	function createOriginIndex(): OriginIndex {
		const recorded: ModuleOrigin[] = [];
		const innermost = new Map<string, ModuleOrigin>();
		return {
			add(expandedPointer, sourcePointer, usePointer) {
				const origin = Object.freeze({ expandedPointer, sourcePointer, usePointer });
				recorded.push(origin);
				innermost.set(expandedPointer, origin);
			},
			sorted() {
				return Object.freeze(
					[...recorded].sort((left, right) => {
						if (left.expandedPointer === right.expandedPointer) return 0;
						return left.expandedPointer < right.expandedPointer ? -1 : 1;
					}),
				);
			},
			translate(expanded) {
				if (expanded === "") return { pointer: "" };
				for (let end = expanded.length; end > 0; end = expanded.lastIndexOf("/", end - 1)) {
					const origin = innermost.get(expanded.slice(0, end));
					if (origin === undefined) continue;
					const translated = `${origin.sourcePointer}${expanded.slice(end)}`;
					return origin.sourcePointer === origin.usePointer
						? { pointer: translated }
						: { pointer: translated, usePointer: origin.usePointer };
				}
				return { pointer: `/policy${expanded}` };
			},
		};
	}

	/**
	 * The permissions one rule expands to, in listed order. `sourcePointer` is the set entry, and is
	 * absent when the rule names its permission directly. A set that `value` names must be an own key of
	 * `sets`; the compiler resolves every reference before it calls this.
	 */
	function expandPermission(
		value: unknown,
		sets: Readonly<Record<string, readonly string[]>>,
	): readonly { readonly permission: unknown; readonly sourcePointer?: string }[] {
		const name = marked(value, "set");
		if (name === undefined) return [{ permission: value }];
		return (sets[name] as readonly string[]).map((entry, index) => ({
			permission: entry,
			sourcePointer: pointer(["permissionSets", name, index]),
		}));
	}

	/** Builds the expanded policy. Call it only after the cost check has bounded the result. */
	class Expander {
		readonly origins = createOriginIndex();
		private readonly conditions = new Map<string, unknown>();

		constructor(
			private readonly module: Module,
			order: readonly string[],
		) {
			for (const name of order) this.conditions.set(name, this.condition(module.conditions[name]));
		}

		policy(): unknown {
			const { policy } = this.module;
			if (!plain(policy) || !plain(policy.roles)) return policy;
			const roles: Plain = {};
			for (const roleName of Object.keys(policy.roles)) {
				const role = policy.roles[roleName];
				roles[roleName] =
					plain(role) && Array.isArray(role.rules)
						? { ...role, rules: this.rules(role.rules, ["roles", roleName, "rules"]) }
						: role;
			}
			return { ...policy, roles };
		}

		private rules(rules: readonly unknown[], path: readonly string[]): readonly unknown[] {
			const expanded: unknown[] = [];
			for (const [index, rule] of rules.entries()) {
				const source = pointer(["policy", ...path, index]);
				if (!plain(rule)) {
					this.origins.add(pointer([...path, expanded.length]), source, source);
					expanded.push(rule);
					continue;
				}
				const conditional = hasOwn(rule, "where") ? { where: this.condition(rule.where) } : {};
				for (const entry of expandPermission(rule.permission, this.module.permissionSets)) {
					const target = pointer([...path, expanded.length]);
					this.origins.add(target, source, source);
					// A permission that names no set stays as written, even when it is missing.
					let granted: Plain = {};
					if (entry.sourcePointer !== undefined) {
						granted = { permission: entry.permission };
						this.origins.add(
							at(target, "permission"),
							entry.sourcePointer,
							at(source, "permission"),
						);
					}
					this.recordConditions(rule.where, at(target, "where"), at(source, "where"));
					// Spreading keeps every other key as written, so Core sees unknown ones and rejects them.
					expanded.push({ ...rule, ...granted, ...conditional });
				}
			}
			return expanded;
		}

		/** Copies share expanded definitions; the compiler snapshots each occurrence on its own. */
		private condition(node: unknown): unknown {
			const name = marked(node, "ref");
			if (name !== undefined) return this.conditions.get(name);
			const children = logicalChildren(node);
			if (children === undefined) return node;
			const key = Object.keys(node as Plain)[0] as string;
			const expanded = children.map((child) => this.condition(child.value));
			return { [key]: key === "not" ? expanded[0] : expanded };
		}

		/** Record each substitution below `node`, outermost first where aliases share a pointer. */
		private recordConditions(node: unknown, expanded: string, source: string): void {
			const name = marked(node, "ref");
			if (name !== undefined) {
				const definition = pointer(["conditions", name]);
				this.origins.add(expanded, definition, source);
				this.recordConditions(this.module.conditions[name], expanded, definition);
				return;
			}
			for (const child of logicalChildren(node) ?? [])
				this.recordConditions(
					child.value,
					at(expanded, ...child.segments),
					at(source, ...child.segments),
				);
		}
	}

	function capture(input: unknown, collector: ModuleCollector): unknown {
		try {
			return snapshot(input, MODULE_SNAPSHOT);
		} catch (error) {
			collector.add("MODULE_SHAPE", pointer(snapshotErrorPath(error) ?? []));
			return undefined;
		}
	}

	/**
	 * Compile a `rolebook-module` envelope into the ordinary 1.x policy it stands for. `ok: true` is the
	 * only result that carries a policy, and that policy is what the schema-aware `compilePolicy`
	 * returns for the expanded input. Reads the input once, through property descriptors, and never
	 * throws. Each phase runs only when the one before it found nothing.
	 */
	function compilePolicyModule(input: unknown, schema: FactSchema): CompilePolicyModuleResult {
		const collector = createModuleCollector();
		if (!isFactSchemaHandle(schema)) collector.add("INVALID_SCHEMA", "");
		let failure = collector.failure();
		if (failure) return failure;

		const captured = capture(input, collector);
		failure = collector.failure();
		if (failure) return failure;
		const module = checkShape(captured, collector);
		failure = collector.failure();
		if (failure || module === undefined) return failure as Failure;

		const graph = buildGraph(module, collector);
		failure = collector.failure();
		if (failure) return failure;
		checkReachability(module, graph, collector);
		failure = collector.failure();
		if (failure) return failure;
		checkCost(module, graph, collector);
		failure = collector.failure();
		if (failure) return failure;

		const expander = new Expander(module, graph.order);
		const { result, policy } = analyze(expander.policy(), schema);
		const diagnostics = result.diagnostics.map((found) =>
			Object.freeze({ ...found, ...expander.origins.translate(found.pointer) }),
		);
		// An error past the cap is not among the diagnostics, so only the compiler's flag decides.
		if (!result.ok || policy === undefined) return failed(diagnostics, result.truncated);
		return Object.freeze({
			ok: true,
			policy,
			diagnostics: Object.freeze(diagnostics),
			truncated: result.truncated,
			origins: expander.origins.sorted(),
		});
	}

	return { compilePolicyModule, MODULE_LIMITS, expandPermission, createOriginIndex };
}
