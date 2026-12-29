// Reads what npm has from the two files that a release updates together: the release inventory and
// the table in docs/site/installation.mdx. It throws when they disagree or when a row cannot be read
// with certainty, so the picker never shows a guess.
import type { EntryPoint, Peer, Release, ReleaseData } from "../src/packages";
import { normalizeLines } from "./text";

interface Inventory {
	readonly checkedOn: string;
	readonly packages: readonly { readonly name: string; readonly latestPublished: string | null }[];
}

const SCOPE = "@rolebook/";

/** The cells of one table row. A pipe inside a cell is written as `\|`. */
const cellsOf = (row: string): string[] =>
	row
		.split(/(?<!\\)\|/)
		.slice(1, -1)
		.map((cell) => cell.trim().replaceAll("\\|", "|"));

function entryPointsOf(name: string, cell: string): EntryPoint[] {
	const found = [...cell.matchAll(/`([^`]+)`(?:\s*\(([^)]*)\))?/g)].map(([, value = "", note]) => {
		const since = /\bfrom (\d+\.\d+\.\d+)\b/.exec(note ?? "")?.[1];
		return {
			specifier: value.startsWith("/") ? `${name}${value}` : value,
			...(since === undefined ? {} : { since }),
		};
	});
	if (found[0]?.specifier !== name)
		throw new Error(`${name}: the first entry point must be itself`);
	return found;
}

const peersOf = (text: string): Peer[] =>
	[...text.matchAll(/`((?:@[\w-]+\/)?[\w-]+)`\s+`([^`]+)`/g)].map(([, name = "", range = ""]) => ({
		name,
		range,
	}));

/** The guide lists required peers first and starts the optional ones after a semicolon. */
function splitPeers(name: string, cell: string): { required: Peer[]; optional: Peer[] } {
	if (cell === "None") return { required: [], optional: [] };
	const end = /^All optional\b/.test(cell) ? 0 : cell.indexOf(";");
	const first = end === -1 ? cell : cell.slice(0, end);
	if (/\boptional\b/.test(first)) throw new Error(`${name}: cannot tell its required peers apart`);
	const required = peersOf(first);
	if (first !== "" && required.length === 0) throw new Error(`${name}: cannot read its peers`);
	return { required, optional: peersOf(cell.slice(first.length)) };
}

export function readReleases(inventory: Inventory, installation: string): ReleaseData {
	const versions = new Map(
		inventory.packages.map(({ name, latestPublished }) => [name, latestPublished]),
	);
	const section = normalizeLines(installation)
		.split("\n## Packages and entry points\n")[1]
		?.split("\n## ")[0];
	const rows = (section ?? "")
		.split("\n")
		.filter((line) => line.startsWith(`| \`${SCOPE}`))
		.map(cellsOf)
		// The table of what you supply also starts with package names, and has two columns.
		.filter((cells) => cells.length === 4);
	const releases = rows.map(([label = "", version = "", entries = "", peers = ""]): Release => {
		const name = label.replaceAll("`", "");
		const published = versions.get(name);
		if (published === undefined) throw new Error(`${name} is not in the release inventory`);
		if (version !== (published ?? "unpublished"))
			throw new Error(`${name}: the guide says ${version}, the inventory says ${published}`);
		const { required, optional } = splitPeers(name, peers);
		return {
			name,
			published,
			entryPoints: entryPointsOf(name, entries),
			rolebookPeers: required
				.filter((peer) => peer.name.startsWith(SCOPE))
				.map((peer) => {
					const available = versions.get(peer.name);
					if (available === undefined)
						throw new Error(`${name}: ${peer.name} is not in the release inventory`);
					const satisfied = available !== null && Bun.semver.satisfies(available, peer.range);
					return { ...peer, satisfied };
				}),
			externalPeers: required.filter((peer) => !peer.name.startsWith(SCOPE)),
			optionalPeers: optional,
		};
	});
	const listed = releases.map(({ name }) => name);
	const missing = [...versions.keys()].filter((name) => !listed.includes(name));
	if (missing.length > 0) throw new Error(`The guide has no row for ${missing.join(", ")}`);
	if (new Set(listed).size !== listed.length) throw new Error("The guide lists a package twice");
	return { checkedOn: inventory.checkedOn, releases };
}
