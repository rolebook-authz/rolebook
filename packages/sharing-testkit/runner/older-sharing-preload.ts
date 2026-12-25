/** Takes `unsupportedAuditStore` out of the built transaction runtime. See `older-sharing.ts`. */
import { readFileSync } from "node:fs";
import { plugin } from "bun";

plugin({
	name: "an older @rolebook/sharing",
	setup(build) {
		build.onLoad({ filter: /[\\/]dist[\\/]internal[\\/]transaction-runtime\.js$/ }, ({ path }) => {
			const built = readFileSync(path, "utf8");
			const contents = built.replace(/\bunsupportedAuditStore\b\s*,?/, "");
			if (contents === built) throw new Error("The built Sharing does not export the mark");
			return { contents, loader: "js" };
		});
	},
});
