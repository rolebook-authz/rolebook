// Treat a dotted export such as /openapi.json as one subpath. Version pins
// include both install commands and versions printed next to package names.
export function* readmePackages(text: string) {
	for (const [, name, entry, version, label] of text.matchAll(
		/(@rolebook\/[\w-]+)(\/[\w/-]+(?:\.[\w/-]+)*)?(?:@[^\S\r\n]*(?:=[^\S\r\n]*)?v?([\w-]+(?:\.[\w-]+)*)|`\s+(\d+\.\d+\.\d+))?/g,
	)) {
		if (name) yield { name, entry, pin: version ?? label };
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
