import { valid } from "semver";

// Treat a dotted export such as /openapi.json as one subpath. Version pins
// include both install commands and versions printed next to package names.
export function* readmePackages(text: string) {
	for (const match of text.matchAll(/(@rolebook\/[\w-]+)(\/[\w/-]+(?:\.[\w/-]+)*)?/g)) {
		const [specifier, name, entry] = match;
		if (!name) continue;
		const suffix = text.slice(match.index + specifier.length);
		let pin = /^`\s+(\d+\.\d+\.\d+)/.exec(suffix)?.[1];
		if (suffix.startsWith("@")) {
			// Only a quoted argument can include spaces. npm-package-arg uses
			// loose semver for exact versions, including repeated = prefixes.
			const quote = text[match.index - 1];
			const raw = suffix.slice(1);
			const end = quote === '"' || quote === "'" ? raw.indexOf(quote) : -1;
			// Outside quotes, consume only version characters. Shell operators
			// and Markdown delimiters can follow the pin without a space.
			const value = end >= 0 ? raw.slice(0, end) : /^[=v]*[0-9][0-9a-zA-Z.+-]*/.exec(raw)?.[0];
			if (value) pin = valid(value.trim().replace(/\.$/, ""), true) ?? undefined;
		}
		yield { name, entry, pin };
	}
}

export function readmePinProblems(text: string, versions: ReadonlyMap<string, string>): string[] {
	const errors: string[] = [];
	for (const { name, pin } of readmePackages(text)) {
		const expected = versions.get(name);
		if (pin && expected && pin !== expected)
			errors.push(`${name} pins ${pin}, expected ${expected}`);
	}
	return errors;
}
