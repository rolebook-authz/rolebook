import { valid } from "semver";

// Treat a dotted export such as /openapi.json as one subpath. Version pins
// include both install commands and versions printed next to package names.
const specifierPattern = /(@rolebook\/[\w-]+)(\/[\w/-]+(?:\.[\w/-]+)*)?/g;
const standaloneSpecifier = new RegExp(`^${specifierPattern.source}$`);

export function* readmePackages(markdown: string) {
	// Strip emphasis and link delimiters without stripping characters from
	// npm tags inside code. Keep block boundaries and inline version labels.
	const line = (body: string) => `\n${body}\n`;
	const commands: string[] = [];
	const prose = Bun.markdown.render(markdown, {
		paragraph: line,
		heading: line,
		listItem: line,
		td: line,
		th: line,
		code(body, meta) {
			// A backslash-newline in a shell example joins the physical lines
			// before the shell separates arguments. Preserve any indentation.
			const shell = !meta?.language || /^(sh|bash|zsh|shell|console)$/.test(meta.language);
			commands.push(shell ? body.replace(/\\\r?\n/g, "") : body);
			return "\n";
		},
		codespan(body) {
			// A package or export may have a version label immediately after the span.
			if (standaloneSpecifier.test(body)) return `\`${body}\``;
			commands.push(body);
			return " ";
		},
	});
	yield* scan(prose, true);
	for (const block of commands) yield* scan(block, false);
}

function* scan(text: string, prose: boolean) {
	for (const match of text.matchAll(specifierPattern)) {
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
			// Read the entire argument, including dist-tag suffixes such as
			// _compat. A shell operator can follow it without a space.
			const value = end >= 0 ? raw.slice(0, end) : /^[^\s`"'&|;()<>]+/.exec(raw)?.[0];
			if (value) {
				// A literal ! can be part of an npm tag, even in prose.
				const arg =
					prose && end < 0 && quote !== "`" ? value.replace(/[.,:?…。，！？：]+$/u, "") : value;
				pin = valid(arg.trim(), true) ?? undefined;
			}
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
