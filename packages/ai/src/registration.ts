import type { ToolBinding, ToolGuardOptions, ToolOutputRule } from "./types.js";

/** The checked bindings of one set of tools, by tool name. Nothing can change them. */
export type ToolRegistration = Readonly<Record<string, ToolBinding>>;

type Method = (this: unknown, ...args: never[]) => unknown;

/** Calls a method on the object it was read from, so a binding may be an instance of a class. */
const on = <T>(receiver: unknown, method: T): T =>
	((...args: never[]) => (method as Method).apply(receiver, args)) as T;

/**
 * Reads each known field once, by ordinary access. A field that a class or a prototype supplies
 * counts, so an inherited `confirm` is never lost. The caller's object is not changed or frozen.
 */
function read(source: ToolBinding) {
	const { permission, resource, confirm, describe, edit, output } = source as unknown as Readonly<
		Record<"permission" | "resource" | "confirm" | "describe" | "edit" | "output", unknown>
	>;
	return { permission, resource, confirm, describe, edit, output };
}
type Fields = ReturnType<typeof read>;

const optionalFunction = (value: unknown) => value === undefined || typeof value === "function";

/**
 * A frozen copy of an output rule, with its own copy of the field list. An explicit `from:
 * undefined` stays, so an adapter with a default extractor can tell it from a missing one.
 */
function snapshotOutput(name: string, output: unknown): ToolOutputRule | "unrestricted" {
	if (output === "unrestricted") return output;
	const invalid = () =>
		new TypeError(`Binding "${name}" needs an output rule with a permission and a list of fields`);
	if (typeof output !== "object" || output === null) throw invalid();
	const { permission, fields, from, each } = output as Partial<ToolOutputRule>;
	if (typeof permission !== "string" || !Array.isArray(fields)) throw invalid();
	const copied: readonly unknown[] = Array.from(fields);
	if (!copied.every((field): field is string => typeof field === "string")) throw invalid();
	if (!optionalFunction(from) || !optionalFunction(each))
		throw new TypeError(`Binding "${name}" needs functions for the from and each of its output`);
	return Object.freeze({
		permission,
		fields: Object.freeze(copied),
		...("from" in output ? { from } : {}),
		...(each === undefined ? {} : { each: on(output, each) }),
	}) as ToolOutputRule;
}

function snapshotBinding(name: string, source: ToolBinding, fields: Fields): ToolBinding {
	const { permission, resource, confirm, describe, edit, output } = fields;
	const base = {
		permission,
		resource: on(source, resource),
		...(confirm === undefined ? {} : { confirm }),
		...(describe === undefined || describe === null ? {} : { describe: on(source, describe) }),
	};
	if (edit === undefined)
		return Object.freeze({ ...base, output: snapshotOutput(name, output) }) as ToolBinding;
	if (typeof edit !== "function")
		throw new TypeError(`Binding "${name}" needs a function for its edit`);
	return Object.freeze({ ...base, edit: on(source, edit) }) as ToolBinding;
}

/**
 * Rejects a configuration that could leave a tool without a check, and returns a frozen copy of the
 * bindings. It reads the map, and each known field of each binding, exactly once. Later changes to
 * the objects of the caller have no effect.
 *
 * `names` holds every tool that the framework can call. Set `editsAreTools` when an edit binding
 * alone makes a tool, as in `@rolebook/mcp`: its name then does not have to be in `names`.
 */
export function validateBindings(
	names: readonly string[],
	bindings: Readonly<Record<string, ToolBinding>>,
	options: Pick<ToolGuardOptions, "invocations">,
	{ editsAreTools = false }: { readonly editsAreTools?: boolean } = {},
): ToolRegistration {
	// Without a prototype, a tool may have any name, such as "__proto__".
	const sources: Record<string, ToolBinding> = Object.assign(Object.create(null), bindings);
	const { invocations } = options;
	for (const name of names)
		if (!sources[name]) throw new TypeError(`Tool "${name}" has no Rolebook binding`);
	const found: [name: string, source: ToolBinding, fields: Fields][] = [];
	for (const [name, source] of Object.entries(sources)) {
		const fields = source ? read(source) : undefined;
		const named = names.includes(name) || (editsAreTools && fields?.edit !== undefined);
		if (!fields || !named) throw new TypeError(`Binding "${name}" names no tool`);
		if (typeof fields.permission !== "string" || typeof fields.resource !== "function")
			throw new TypeError(`Binding "${name}" needs a permission and a resource`);
		if ((fields.edit === undefined) === (fields.output === undefined))
			throw new TypeError(`Binding "${name}" needs either an output rule or an edit`);
		if (fields.edit && !invocations)
			throw new TypeError(`Binding "${name}" edits a record, so it needs an invocation store`);
		found.push([name, source, fields]);
	}
	// After the checks of every binding, so a malformed rule does not hide an earlier mistake.
	const registration: Record<string, ToolBinding> = Object.create(null);
	for (const [name, source, fields] of found)
		registration[name] = snapshotBinding(name, source, fields);
	return Object.freeze(registration);
}
