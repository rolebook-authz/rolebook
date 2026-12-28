// Writes dist/rolebook-developer-lab.html: one file with the real Core and AI guards inside, which
// opens from disk and needs no server or network.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { html } from "../src/html";
import { readReleases } from "./releases";

const example = join(import.meta.dir, "..");
const repository = join(example, "../..");
const read = (...path: readonly string[]) => readFile(join(...path), "utf8");

export const outputFile = join(example, "dist/rolebook-developer-lab.html");

export const loadReleases = async () =>
	readReleases(
		JSON.parse(await read(repository, ".github/ci/release-inventory.json")),
		await read(repository, "docs/site/installation.mdx"),
	);

const hashOf = (text: string) => `'sha256-${createHash("sha256").update(text).digest("base64")}'`;

export async function buildPage(): Promise<string> {
	const bundle = await Bun.build({
		entrypoints: [join(example, "src/app.ts")],
		target: "browser",
		format: "esm",
		minify: true,
	});
	const [output, ...others] = bundle.outputs;
	if (!output || others.length > 0) throw new Error("The page needs exactly one script");
	const script = await output.text();
	// Either of these would end or change the script element that holds it.
	if (/<\/script|<!--/i.test(script)) throw new Error("The script cannot be put inside a page");
	const styles = await read(example, "src/styles.css");
	if (/<\/style/i.test(styles)) throw new Error("The styles cannot be put inside a page");

	const values: Readonly<Record<string, string>> = {
		policy: `default-src 'none'; script-src ${hashOf(script)}; style-src ${hashOf(styles)}; base-uri 'none'; form-action 'none'`,
		// The hashes cover the exact text of an element, so the page's own layout cannot be part of it.
		styles: `<style>${styles}</style>`,
		script: `<script type="module">${script}</script>`,
		logo: await read(repository, "docs/assets/rolebook-mark-on-light.svg"),
		releases: JSON.stringify(await loadReleases()).replaceAll("<", "\\u003c"),
		license:
			html`<pre>${await read(repository, "NOTICE")}\n${await read(repository, "LICENSE")}</pre>`
				.text,
	};
	return (await read(example, "src/page.html")).replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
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
