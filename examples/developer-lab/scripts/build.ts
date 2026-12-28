// Writes dist/rolebook-developer-lab.html: one file with the real Core and AI guards inside, which
// opens from disk and needs no server or network.
import { createHash } from "node:crypto";
import { join, relative } from "node:path";
import { html } from "../src/html";
import { readReleases } from "./releases";
import { normalizeLines, type ReadText, readText } from "./text";

const example = join(import.meta.dir, "..");
const repository = join(example, "../..");

export const outputFile = join(example, "dist/rolebook-developer-lab.html");

export const loadReleases = async (read: ReadText = readText) =>
	readReleases(
		JSON.parse(await read(join(repository, ".github/ci/release-inventory.json"))),
		await read(join(repository, "docs/site/installation.mdx")),
	);

/**
 * An element with its text inside, and the hash that lets the page's content security policy allow
 * exactly that text.
 */
export function inline(name: "script" | "style", source: string, attributes = "") {
	const text = normalizeLines(source);
	// Any of these would end or change the element that holds it.
	if (new RegExp(name === "script" ? "</script|<!--" : "</style", "i").test(text))
		throw new Error(`The ${name} cannot be put inside a page`);
	return {
		element: `<${name}${attributes}>${text}</${name}>`,
		hash: `'sha256-${createHash("sha256").update(text).digest("base64")}'`,
	};
}

export async function buildPage(readSource: ReadText = readText): Promise<string> {
	const read: ReadText = async (path) => normalizeLines(await readSource(path));
	const bundle = await Bun.build({
		entrypoints: [join(example, "src/app.ts")],
		target: "browser",
		format: "esm",
		minify: true,
	});
	const [output, ...others] = bundle.outputs;
	if (!output || others.length > 0) throw new Error("The page needs exactly one script");
	const script = inline("script", await output.text(), ' type="module"');
	const style = inline("style", await read(join(example, "src/styles.css")));

	const values: Readonly<Record<string, string>> = {
		policy: `default-src 'none'; script-src ${script.hash}; style-src ${style.hash}; base-uri 'none'; form-action 'none'`,
		// The hashes cover the exact text of an element, so the page's own layout cannot be part of it.
		styles: style.element,
		script: script.element,
		logo: await read(join(repository, "docs/assets/rolebook-mark-on-light.svg")),
		releases: JSON.stringify(await loadReleases(read)).replaceAll("<", "\\u003c"),
		license:
			html`<pre>${await read(join(repository, "NOTICE"))}\n${await read(join(repository, "LICENSE"))}</pre>`
				.text,
	};
	const page = await read(join(example, "src/page.html"));
	return page.replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
		const value = values[name];
		if (value === undefined) throw new Error(`The page has no value for ${name}`);
		return value;
	});
}

if (import.meta.main) {
	const page = await buildPage();
	await Bun.write(outputFile, page);
	console.log(
		`Built ${relative(process.cwd(), outputFile)} (${Math.round(page.length / 1024)} KB)`,
	);
}
