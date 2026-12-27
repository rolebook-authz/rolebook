import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

const ROOT = join(import.meta.dir, "..");
const SRC = join(ROOT, "src");

function sources(directory = SRC): [string, string][] {
	return readdirSync(directory, { recursive: true, encoding: "utf8" })
		.filter((file) => file.endsWith(".ts"))
		.sort()
		.map((file) => [file, readFileSync(join(directory, file), "utf8")]);
}

const COMMENT = /\/\*[\s\S]*?\*\/|\/\/.*/y;
const STRING = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/y;
const REGEX = /\/(?:[^/\\[\n]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[a-z]*/y;
/** Template text, from a backtick or the end of a substitution up to the next of either. */
const TEMPLATE = /[`}](?:[^`\\$]|\\[\s\S]|\$(?!\{))*(?:`|\$\{)/y;
/** The code before a slash that starts a regular expression and does not divide. */
const BEFORE_REGEX = /(?:^|[(,=:[!&|?{};>]|\breturn)\s*$/;

/**
 * The code of a module, without its comments and the contents of its strings, templates and regular
 * expressions. Code inside a template substitution stays.
 */
function codeOf(text: string): string {
	let code = "";
	let index = 0;
	/** The open braces inside each template substitution being read, the innermost last. */
	const substitutions: number[] = [];
	const skip = (pattern: RegExp) => {
		pattern.lastIndex = index;
		const found = pattern.test(text);
		if (found) index = pattern.lastIndex;
		return found;
	};
	while (index < text.length) {
		const character = text[index] as string;
		const open = substitutions.at(-1);
		if (character === "`" || (character === "}" && open === 0)) {
			if (character === "}") substitutions.pop();
			if (!skip(TEMPLATE)) throw new Error("A template is not closed");
			if (text[index - 1] === "{") substitutions.push(0);
			code += " `` ";
		} else if (skip(COMMENT)) code += " ";
		else if (skip(STRING)) code += '""';
		else if (character === "/" && BEFORE_REGEX.test(code) && skip(REGEX)) code += "/x/";
		else {
			if (open !== undefined && character === "{")
				substitutions.push((substitutions.pop() ?? 0) + 1);
			if (open !== undefined && character === "}")
				substitutions.push((substitutions.pop() ?? 0) - 1);
			code += character;
			index += 1;
		}
	}
	return code;
}

describe("A12: package hygiene", () => {
	test("no runtime or development dependency beyond the @rolebook/core peer", () => {
		const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as Record<
			string,
			unknown
		>;
		expect(manifest.dependencies).toBeUndefined();
		expect(manifest.optionalDependencies).toBeUndefined();
		expect(manifest.peerDependencies).toEqual({ "@rolebook/core": "^1.0.0" });
		expect(manifest.devDependencies).toBeUndefined();
	});

	test("test modules import only local files, Rolebook and the built-in test utilities", () => {
		for (const [, text] of sources(join(ROOT, "tests"))) {
			for (const match of text.matchAll(/(?:from|import)\s*\(?\s*["']([^"'\r\n]+)["']/g)) {
				const specifier = match[1] as string;
				if (specifier.startsWith("./") || specifier.startsWith("../")) continue;
				expect(["@rolebook/core", "bun:test", "node:crypto", "node:fs", "node:path"]).toContain(
					specifier,
				);
			}
			expect(text).not.toMatch(/\brequire\s*\(/);
		}
	});

	test("the checks below cover nested source files", () => {
		const files = sources().map(([file]) => file);
		expect(files).toContain("index.ts");
		expect(files).toContain(join("casbin", "index.ts"));
	});

	test("src never evaluates dynamic code", () => {
		for (const [, text] of sources()) {
			expect(text).not.toMatch(/new Function|\beval\s*\(/);
		}
	});

	test("src imports only @rolebook/core, node:crypto and its own files", () => {
		for (const [file, text] of sources()) {
			const specifiers = [...text.matchAll(/(?:from|import)\s*\(?\s*["']([^"'\r\n]+)["']/g)].map(
				(match) => match[1],
			);
			for (const specifier of specifiers) {
				if (/^\.\.?\//.test(specifier ?? "")) {
					// A relative import stays inside src.
					const target = relative(SRC, join(SRC, dirname(file), specifier as string));
					expect({ file, outside: target.startsWith("..") }).toEqual({ file, outside: false });
					continue;
				}
				expect([`${file}: @rolebook/core`, `${file}: node:crypto`]).toContain(
					`${file}: ${specifier}`,
				);
			}
			expect(text).not.toMatch(/\brequire\s*\(/);
		}
	});

	test("src uses no file-system, network, process or timer API", () => {
		const forbidden =
			/\b(?:process|Bun|Deno|fetch|XMLHttpRequest|WebSocket|setTimeout|setInterval|setImmediate|queueMicrotask|performance|Date|Math\.random|crypto\.getRandomValues|eval|Function)\b/;
		for (const [file, text] of sources()) {
			const match = forbidden.exec(codeOf(text))?.[0];
			expect({ file, match }).toEqual({ file, match: undefined });
			// Code added at the end of any file is seen, whatever quotes the file has before it.
			expect({ file, match: forbidden.exec(codeOf(`${text}\nfetch("");`))?.[0] }).toEqual({
				file,
				match: "fetch",
			});
		}
	});

	test("the scan reads code around quotes, comments and templates, and nothing inside them", () => {
		for (const source of [
			'const a = /["]/; fetch();',
			"const a = /['\"`]/.test(b) || fetch();",
			'const a = [/\\//, /[/]"/y]; fetch();',
			"const a = 1 / 2; fetch(); const b = 3 / 4;",
			"const a = 'it\\'s \"'; fetch();",
			'const a = "//"; fetch();',
			`const a = \`\${fetch()}\`;`,
			`const a = \`"\${{ b: \`\${{}}\` }}\${fetch()}\`;`,
		])
			expect({ source, seen: /\bfetch\b/.test(codeOf(source)) }).toEqual({ source, seen: true });
		for (const source of [
			"// fetch",
			'/* " fetch */ a;',
			"const a = \"fetch\" + 'fetch';",
			"const a = /fetch[/]fetch/u;",
			`const a = \`fetch \${b} fetch\`;`,
		])
			expect({ source, seen: /\bfetch\b/.test(codeOf(source)) }).toEqual({ source, seen: false });
	});

	test("src never writes an em dash", () => {
		for (const [, text] of sources()) expect(text.includes("\u2014")).toBe(false);
	});
});
