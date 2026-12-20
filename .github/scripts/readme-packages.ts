import { valid } from "semver";

// Treat a dotted export such as /openapi.json as one subpath. Version pins
// include both install commands and versions printed next to package names.
const specifierPattern = /(@rolebook\/[\w-]+)(\/[\w/-]+(?:\.[\w/-]+)*)?/g;
const standaloneSpecifier = new RegExp(`^${specifierPattern.source}$`);

export function* readmePackages(markdown: string) {
	// Strip emphasis and link delimiters without stripping characters from
	// npm tags inside code. Keep block boundaries and inline version labels.
	// Soft wraps may separate a label from its package. Separate cells,
	// blocks and intervening code spans must end the current scan.
	const boundary = "\0";
	const line = (body: string) => boundary + body + boundary;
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
			return boundary;
		},
		codespan(body) {
			// A package or export may have a version label immediately after the span.
			if (standaloneSpecifier.test(body)) return `\`${body}\``;
			commands.push(body);
			return boundary;
		},
	});
	for (const part of prose.split(boundary)) yield* scan(part, true);
	for (const block of commands) yield* scan(block, false);
}

function* scan(text: string, prose: boolean) {
	for (const match of text.matchAll(specifierPattern)) {
		const [specifier, name, entry] = match;
		if (!name) continue;
		const suffix = text.slice(match.index + specifier.length);
		// Stop at sentence punctuation and closing quotes, keeping the whole
		// version token (including prereleases and extra numeric components).
		const label = /^`\s+(\d[^\s`<>()\]};:,!?"'…。，！？：；\p{Pf}]+)/u.exec(suffix)?.[1];
		let pin = label ? (valid(label.replace(/\.+$/, ""), true) ?? undefined) : undefined;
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
