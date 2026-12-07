import { CliError } from "./io.js";

export interface FlagSpec {
	readonly [name: string]: "string" | "boolean";
}

export interface ParsedArgs {
	readonly flags: Readonly<Record<string, string | boolean>>;
	readonly positionals: readonly string[];
}

/**
 * Strict flag parsing: `--name value`, `--name=value` and boolean `--name`. An unknown flag, a
 * repeated flag, a missing value or a value on a boolean flag is a usage error. `--` ends flags.
 */
export function parseArgs(argv: readonly string[], spec: FlagSpec): ParsedArgs {
	const flags: Record<string, string | boolean> = {};
	const positionals: string[] = [];
	let index = 0;
	while (index < argv.length) {
		const arg = argv[index] as string;
		index += 1;
		if (arg === "--") {
			positionals.push(...argv.slice(index));
			break;
		}
		if (!arg.startsWith("--") || arg === "--") {
			if (arg.startsWith("-") && arg !== "-") throw usage(`Unknown option ${arg}`);
			positionals.push(arg);
			continue;
		}
		const body = arg.slice(2);
		const equals = body.indexOf("=");
		const name = equals === -1 ? body : body.slice(0, equals);
		const kind = Object.hasOwn(spec, name) ? spec[name] : undefined;
		if (kind === undefined) throw usage(`Unknown option --${name}`);
		if (Object.hasOwn(flags, name)) throw usage(`--${name} was given more than once`);
		if (kind === "boolean") {
			if (equals !== -1) throw usage(`--${name} takes no value`);
			flags[name] = true;
			continue;
		}
		let value: string | undefined;
		if (equals !== -1) value = body.slice(equals + 1);
		else {
			value = argv[index];
			index += 1;
		}
		if (value === undefined || value.length === 0 || (equals === -1 && value.startsWith("--"))) {
			throw usage(`--${name} needs a value`);
		}
		flags[name] = value;
	}
	return { flags, positionals };
}

export function usage(message: string): CliError {
	return new CliError("USAGE", message);
}

export function stringFlag(args: ParsedArgs, name: string): string | undefined {
	const value = args.flags[name];
	return typeof value === "string" ? value : undefined;
}

export function requiredFlag(args: ParsedArgs, name: string): string {
	const value = stringFlag(args, name);
	if (value === undefined) throw usage(`--${name} is required`);
	return value;
}

export function booleanFlag(args: ParsedArgs, name: string): boolean {
	return args.flags[name] === true;
}

/** An integer flag within bounds, or the default when absent. */
export function integerFlag(
	args: ParsedArgs,
	name: string,
	fallback: number,
	min: number,
	max: number,
): number {
	const value = stringFlag(args, name);
	if (value === undefined) return fallback;
	if (!/^[0-9]{1,9}$/.test(value)) throw usage(`--${name} must be a whole number`);
	const number = Number(value);
	if (number < min || number > max) throw usage(`--${name} must be from ${min} to ${max}`);
	return number;
}

export function noPositionals(args: ParsedArgs): void {
	if (args.positionals.length > 0) throw usage(`Unexpected argument ${args.positionals[0]}`);
}
