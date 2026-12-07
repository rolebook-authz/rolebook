import {
	installPinnedNode,
	readMatrix,
	selectedPackages,
	verifyRuntimes,
} from "./runtime-check.ts";

function flag(argv: readonly string[], name: string): string | undefined {
	const index = argv.indexOf(name);
	return index === -1 ? undefined : argv[index + 1];
}

const matrix = readMatrix();
if (process.argv[2] === "install") {
	const requested = process.argv[3] ?? "floor";
	if (requested !== "floor" && requested !== "current") {
		throw new Error("runtime check failed: install channel must be floor or current");
	}
	console.log(installPinnedNode(requested === "current" ? matrix.current : matrix.floor));
	process.exit(0);
}
const channelName = flag(process.argv, "--channel") ?? "floor";
if (channelName !== "floor" && channelName !== "current") {
	throw new Error("runtime check failed: --channel must be floor or current");
}
const channel = channelName === "current" ? matrix.current : matrix.floor;
const nodeBin = flag(process.argv, "--node-bin");
if (!nodeBin) throw new Error("runtime check failed: --node-bin is required");
const packages = selectedPackages(flag(process.argv, "--selection-file"), matrix);
console.log(JSON.stringify(await verifyRuntimes({ nodeBin, channel, packages }), null, 2));
