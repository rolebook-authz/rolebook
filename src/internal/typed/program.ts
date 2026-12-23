import type { BindInput, TrustedResource } from "../../types.js";
import { splitFact } from "../conditions.js";
import { MAX, plain, policyName } from "../input.js";
import {
	type Declaration,
	type Declarations,
	type Findings,
	type Overlay,
	type Path,
	type Schema,
	type TypedDocument,
	type TypeTag,
	UNREAD,
	UNREAD_TYPE,
} from "./capture.js";

type Resources = TypedDocument["resources"];

/** A resource type and its ancestors, nearest first, up to one that is undeclared or repeated. */
export function lineage(resources: Resources, type: string): ReadonlySet<string> {
	const types = new Set<string>();
	let current: string | undefined = type;
	while (current !== undefined && resources[current] !== undefined && !types.has(current)) {
		types.add(current);
		current = resources[current]?.parent;
	}
	return types;
}

/** The roles one role names to inherit from. An entry that could not be read names none. */
export function inheritedBy(roles: TypedDocument["roles"], role: string): readonly string[] {
	return (roles[role]?.inherits ?? []).filter((inherited) => inherited !== undefined);
}

/** Whether a `type:action` permission is declared. Only a rule may name every action with `*`. */
export function declaredPermission(
	resources: Resources,
	permission: string,
	wildcard = false,
): boolean {
	const [type = "", action = "", ...rest] = permission.split(":");
	const actions = resources[type]?.actions;
	if (actions === undefined || rest.length > 0) return false;
	return actions.includes(action) || (wildcard && action === "*");
}

/**
 * Check that resource parents and inherited roles form no cycle, and that no chain of parents is too
 * long. Parts of the document may be missing: that hides a cycle or a chain, and never makes one.
 */
export function checkReferences({ resources, roles }: TypedDocument, findings: Findings): void {
	for (const [type, entry] of Object.entries(resources ?? {})) {
		const at: Path = ["resources", type, "parent"];
		const ancestors = entry?.parent === undefined ? undefined : lineage(resources, entry.parent);
		if (ancestors?.has(type)) findings.add("CYCLIC_REFERENCE", at);
		else if (ancestors !== undefined && ancestors.size > MAX.ancestry)
			findings.add("LIMIT_EXCEEDED", at);
	}
	for (const name of Object.keys(roles ?? {})) {
		// A set visits what is added while it is iterated.
		const reached = new Set(inheritedBy(roles, name));
		for (const inherited of reached)
			for (const next of inheritedBy(roles, inherited)) reached.add(next);
		if (reached.has(name)) findings.add("CYCLIC_REFERENCE", ["roles", name, "inherits"]);
	}
}

function checkResources({ resources }: TypedDocument, findings: Findings): void {
	for (const [type, { actions, parent }] of Object.entries(resources)) {
		const at: Path = ["resources", type];
		if (!policyName(type)) findings.add("INVALID_NAME", at);
		for (const [index, action] of actions.entries())
			if (!policyName(action)) findings.add("INVALID_NAME", [...at, "actions", index]);
		if (parent !== undefined && resources[parent] === undefined)
			findings.add("INVALID_NAME", [...at, "parent"]);
	}
}

function checkRoles({ resources, roles }: TypedDocument, findings: Findings): void {
	for (const [name, { scope, inherits }] of Object.entries(roles)) {
		const at: Path = ["roles", name];
		if (!policyName(name)) findings.add("INVALID_NAME", at);
		if (resources[scope] === undefined) findings.add("INVALID_NAME", [...at, "scope"]);
		// An inherited role must exist and have the same scope.
		for (const [index, inherited] of inherits.entries())
			if (roles[inherited]?.scope !== scope)
				findings.add("INVALID_NAME", [...at, "inherits", index]);
	}
}

const ROOTS = ["subject", "context", "resource"] as const;
type Root = (typeof ROOTS)[number];

const TEXT: Declaration = Object.freeze({ type: "string", required: true, nullable: false });
/** What a subject and a resource always have. A declaration may not replace it. */
const IDENTITY: Declarations = Object.freeze(
	Object.assign(Object.create(null), { type: TEXT, id: TEXT }),
);

/** What the schema declares under one root for every action, and what one action adds to it. */
function declarationsFor(
	schema: Schema,
	root: Root,
	permission: string,
): readonly [base: Declarations | undefined, added: Declarations | undefined] {
	const { resources, actions } = schema;
	const typed = resources === UNREAD ? UNREAD : resources[permission.split(":")[0] as string];
	return [
		root === "resource" ? typed : schema[root],
		actions === UNREAD ? UNREAD : actions?.[permission]?.[root],
	];
}

function checkSchema({ schema, resources }: TypedDocument, findings: Findings): void {
	const collisions = (
		declarations: Declarations | undefined,
		at: Path,
		taken: readonly (Declarations | undefined)[],
	) => {
		for (const name of Object.keys(declarations ?? {}))
			if (taken.some((others) => others?.[name] !== undefined))
				findings.add("INVALID_SCHEMA", [...at, name]);
	};
	collisions(schema.subject, ["schema", "subject"], [IDENTITY]);
	if (
		schema.resources !== UNREAD &&
		Object.keys(resources).some((type) => schema.resources[type] === undefined)
	)
		findings.add("INVALID_SCHEMA", ["schema", "resources"]);
	for (const [type, declarations] of Object.entries(schema.resources)) {
		const at: Path = ["schema", "resources", type];
		if (resources[type] === undefined) findings.add("INVALID_SCHEMA", at);
		collisions(declarations, at, [IDENTITY]);
	}
	for (const permission of Object.keys(schema.actions ?? {})) {
		const at: Path = ["schema", "actions", permission];
		if (!declaredPermission(resources, permission)) findings.add("INVALID_NAME", at);
		for (const root of ROOTS) {
			const [base, added] = declarationsFor(schema, root, permission);
			collisions(added, [...at, root], [base, root === "context" ? undefined : IDENTITY]);
		}
	}
}

/** Check every name and declaration but those in rules, which `emitProgram` checks. */
export function checkNames(document: TypedDocument, findings: Findings): void {
	checkResources(document, findings);
	checkRoles(document, findings);
	checkSchema(document, findings);
	for (const [name, permissions] of Object.entries(document.permissionSets))
		for (const [index, permission] of permissions.entries())
			if (!declaredPermission(document.resources, permission))
				findings.add("INVALID_NAME", ["permissionSets", name, index]);
}

/** Presence bits of a site: the fact may be absent, or may be `null`. */
const MAY_BE_ABSENT = 1;
const MAY_BE_NULL = 2;

/**
 * The declared type of a fact as a rule for `permission` sees it, or `undefined` when that rule may
 * not read it. The type is `UNREAD_TYPE` when the schema is malformed where the fact may be
 * declared. A rule for every action of a type sees only what is declared for all of them. A field is
 * as optional and as nullable as any record around it.
 */
export function declaredFact(
	schema: Schema,
	permission: string,
	fact: string,
): { readonly type: TypeTag; readonly flags: number } | undefined {
	const { root, segments } = splitFact(fact);
	const [base, added] = declarationsFor(schema, root as Root, permission);
	let scopes: readonly (Declarations | undefined)[] = [
		root === "context" ? undefined : IDENTITY,
		base,
		// The schema can declare nothing for `type:*`, whatever a malformed one says there.
		permission.endsWith(":*") ? undefined : added,
	];
	let type: TypeTag | undefined;
	let flags = 0;
	for (const name of segments) {
		const declaration = scopes.map((scope) => scope?.[name]).find((found) => found !== undefined);
		if (declaration === undefined)
			return scopes.includes(UNREAD) ? { type: UNREAD_TYPE, flags } : undefined;
		if (!declaration.required) flags |= MAY_BE_ABSENT;
		if (declaration.nullable) flags |= MAY_BE_NULL;
		type = declaration.type;
		scopes = typeof type === "object" && "record" in type ? [type.record] : [];
	}
	return type && { type, flags };
}

/** A type without an entry holds no value, so a request that carries one is refused. */
const SCALAR_CHECKS: { readonly [type in TypeTag & string]?: (value: unknown) => boolean } = {
	bool: (value) => typeof value === "boolean",
	int: (value) => Number.isSafeInteger(value),
	string: (value) => typeof value === "string",
};

function matches(type: TypeTag, value: unknown): boolean {
	if (typeof type === "string") return SCALAR_CHECKS[type]?.(value) === true;
	if ("record" in type) return matchesFields(value, [type.record]);
	return Array.isArray(value) && value.every((item) => matches(type.array, item));
}

/** Whether a record has every required field, only values of the declared types, and no others. */
function matchesFields(
	values: unknown,
	scopes: readonly (Declarations | undefined)[],
	ignored?: ReadonlySet<string>,
): boolean {
	if (!plain(values)) return false;
	const declared = new Map(scopes.flatMap((scope) => Object.entries(scope ?? {})));
	for (const [name, { type, required, nullable }] of declared) {
		if (!Object.hasOwn(values, name)) {
			if (required) return false;
		} else if (values[name] === null ? !nullable : !matches(type, values[name])) return false;
	}
	return Object.keys(values).every((name) => declared.has(name) || ignored?.has(name));
}

/** What one request supplies. A scope request names no resource. */
interface Candidate {
	readonly input: Readonly<BindInput>;
	readonly resource?: TrustedResource;
	readonly resourceType: string;
	readonly action: string;
}

/**
 * Whether a captured request supplies exactly the facts declared for its action. An input that only
 * another action declares is ignored, so one binding can serve both: for the subject and the
 * context that is any other permission, for a resource another action of its type.
 */
export function factValidator(schema: Schema): (candidate: Candidate) => boolean {
	const elsewhere = new Map<string, Set<string>>();
	const place = (root: Root, permission: string) =>
		root === "resource" ? `resource:${permission.split(":")[0]}` : root;
	for (const [permission, overlay] of Object.entries(schema.actions ?? {}))
		for (const root of ROOTS) {
			const names = elsewhere.get(place(root, permission)) ?? new Set<string>();
			for (const name of Object.keys(overlay[root as keyof Overlay])) names.add(name);
			elsewhere.set(place(root, permission), names);
		}
	return ({ input, resource, resourceType, action }) => {
		const permission = `${resourceType}:${action}`;
		const valid = (root: Root, values: unknown) =>
			matchesFields(
				values,
				declarationsFor(schema, root, permission),
				elsewhere.get(place(root, permission)),
			);
		return (
			valid("subject", input.subject.attributes ?? {}) &&
			valid("context", input.context ?? {}) &&
			(resource === undefined || valid("resource", resource.attributes))
		);
	};
}
