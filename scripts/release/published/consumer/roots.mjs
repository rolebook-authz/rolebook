// Imports the root of each package named in roots.json and reports what it resolved to.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const roots = JSON.parse(readFileSync(new URL("./roots.json", import.meta.url), "utf8"));
const report = [];
for (const { name, value } of roots) {
	try {
		const module = realpathSync(fileURLToPath(import.meta.resolve(name)));
		const manifest = new URL(`./node_modules/${name}/package.json`, import.meta.url);
		const { version } = JSON.parse(readFileSync(manifest, "utf8"));
		report.push({ name, version, module, type: typeof (await import(name))[value] });
	} catch {
		report.push({ name });
	}
}
console.log(JSON.stringify(report));
