import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fetchText, isFetchRateLimit, system, scan } from "./io";
import { core, inventoryPath, read, skills } from "./policy";

async function allPrioritizingRateLimit<T extends readonly Promise<unknown>[]>(
	promises: T,
): Promise<{ [K in keyof T]: Awaited<T[K]> }> {
	const settled = await Promise.allSettled(promises);
	const rateLimit = settled.find(
		(r): r is PromiseRejectedResult => r.status === "rejected" && isFetchRateLimit(r.reason),
	);
	if (rateLimit) throw rateLimit.reason;
	const first = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
	if (first) throw first.reason;
	return settled.map((r) => (r as PromiseFulfilledResult<unknown>).value) as {
		[K in keyof T]: Awaited<T[K]>;
	};
}

const origin = "https://rolebook.dev";
const raw = "https://raw.githubusercontent.com/";
export const baseline = () => join(system.home(), ".local/state/rolebook-releases/verified.json");
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
export function indexPages(index: string, alias: string) {
	if (index !== alias) throw new Error("LLM index aliases differ");
	const pages = Array.from(
		index.matchAll(/^ *[-] \[.+?\]\((\/docs(?:\/[a-zA-Z0-9_-]+)*)\)/gm),
		(m) => m[1] ?? "",
	);
	if (
		new Set(pages).size !== pages.length ||
		!pages.includes("/docs/installation") ||
		!pages.includes("/docs/agents/skills")
	)
		throw new Error("Incomplete or duplicate LLM index");
	return pages;
}
export function checkOutput(dir: string, record: string) {
	const version = read<{ ref: string }>(join(dir, ".rolebook/version.json"));
	if (version.ref !== record) throw new Error("Site built from another revision");
	const folder = join(dir, ".vercel/output/static");
	const text = (file: string) => readFileSync(join(folder, file), "utf8");
	const pages = indexPages(text("llms.txt"), text("llm.txt"));
	for (const path of pages)
		if (!existsSync(join(folder, `${path}.md`))) throw new Error(`Missing Markdown ${path}`);
	const files = readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((f) =>
		/\.(html|md|txt)$/.test(f),
	);
	const isHomepage = (file: string) => file.replaceAll("\\", "/") === "index.html";
	const homepage = files.filter(isHomepage);
	const surface = files.filter((file) => !isHomepage(file));
	if (homepage.length) scan(dir, homepage.map((f) => `${f}\n${text(f)}`).join("\n"), "homepage");
	scan(dir, surface.map((f) => `${f}\n${text(f)}`).join("\n"), "surface");
	return folder;
}

export function docsDigest(folder: string) {
	const files = readdirSync(folder, { recursive: true, encoding: "utf8" })
		.filter((path) => path.endsWith(".md") || /^llms?(-full)?\.txt$/.test(path))
		.sort();
	return hash(
		JSON.stringify(files.map((file) => [file, hash(readFileSync(join(folder, file), "utf8"))])),
	);
}
export async function audit(folder?: string, deadline?: number) {
	const get = (url: string) => fetchText(url, { errorStyle: "returned", deadline });
	const [index, alias, full, inventory, manifest, plugin, requirements] =
		await allPrioritizingRateLimit([
			get(`${origin}/llms.txt`),
			get(`${origin}/llm.txt`),
			get(`${origin}/llms-full.txt`),
			get(`${raw + core}/main/${inventoryPath}`),
			get(`${raw + core}/main/skills/manifest.json`),
			get(`${raw + skills}/main/.plugin/plugin.json`),
			get(`${raw + skills}/main/REQUIREMENTS.json`),
		] as const);
	const pages = indexPages(index, alias);
	const packages: { name: string; latestPublished: string | null }[] =
		JSON.parse(inventory).packages;
	const spec = JSON.parse(manifest);
	if (
		JSON.parse(plugin).version !== spec.bundle.version ||
		JSON.parse(requirements).bundle !== spec.bundle.version ||
		!full.includes(`\`rolebook\` ${spec.bundle.version})`)
	)
		throw new Error("Published skills bundle differs from guides");
	for (const name of Object.keys(spec.skills)) {
		if (!pages.includes(`/docs/agents/skills/${name}`)) throw new Error(`Missing skill ${name}`);
	}
	const responses = [index, alias, full, plugin, requirements];
	const queue = pages.slice();
	const digests: Record<string, string> = {};
	function compare(path: string, body: string) {
		if (folder && readFileSync(join(folder, path), "utf8") !== body)
			throw new Error(`Production content mismatch ${path}`);
		digests[path] = hash(body);
	}
	compare("/llms.txt", index);
	compare("/llms-full.txt", full);
	let failed = false;
	await allPrioritizingRateLimit(
		Array.from({ length: 4 }, async () => {
			try {
				while (!failed) {
					const path = queue.shift();
					if (!path) break;
					const md = await get(`${origin + path}.md`);
					if (failed) break;
					if (!md.split("\n")[0]?.includes(`(${path})`) || !full.includes(`(${path})`))
						throw new Error(`Missing guide ${path}`);
					compare(`${path}.md`, md);
					const html = await get(origin + path);
					if (!html.includes(`href="${origin}${path}"`) || !html.includes("<h1"))
						throw new Error(`Unexpected guide ${path}`);
					responses.push(md, html);
				}
			} catch (error) {
				failed = true;
				throw error;
			}
		}),
	);
	const home = await get(`${origin}/`);
	responses.push(await get(`${origin}/how-it-works`));
	scan(process.cwd(), home, "homepage");
	scan(process.cwd(), responses.join("\n"), "surface");
	for (const { name, latestPublished } of packages) {
		if (!latestPublished) continue;
		const record = JSON.parse(
			await get(`https://registry.npmjs.org/${encodeURIComponent(name)}/latest`),
		);
		if (
			record.name !== name ||
			record.version !== latestPublished ||
			!full.includes(`| \`${name}\` | ${latestPublished} |`)
		)
			throw new Error(`Public package drift: ${name}`);
	}
	const fingerprint = hash(JSON.stringify(Object.entries(digests).sort()));
	if (
		!folder &&
		existsSync(baseline()) &&
		read<{ fingerprint: string }>(baseline()).fingerprint !== fingerprint
	)
		throw new Error("Live documentation differs from the verified promotion");
	console.log(
		"Verified",
		pages.length,
		"guides,",
		packages.length,
		"package records and",
		Object.keys(spec.skills).length,
		"skills.",
	);
	return fingerprint;
}
if (import.meta.main) console.log(await audit());
