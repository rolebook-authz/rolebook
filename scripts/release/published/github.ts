/** Reads one SDK release through GitHub's public API, without credentials. */
import { createHash } from "node:crypto";
import { CheckError } from "./container/task";
import { type Network, readBody, readWithRetries } from "./registry";

export const REPOSITORY = "rolebook-authz/rolebook";
const API = `https://api.github.com/repos/${REPOSITORY}`;
const FAULTS = { refused: "GITHUB_UNAVAILABLE", unavailable: "GITHUB_UNAVAILABLE" } as const;
const ASSET_HOSTS = new Set([
	"objects.githubusercontent.com",
	"release-assets.githubusercontent.com",
]);
const MAX_ASSET_BYTES = 16 * 1024 * 1024;
const MAX_REDIRECTS = 3;

export type Asset = { id: number; name: string; size: number; digest?: string };
export type Release = { version: string; commit: string; assets: Asset[] };

/** The four tags of one SDK release. The first one names the release. */
export function releaseTags(version: string): [string, ...string[]] {
	return [`sdk/v${version}`, ...["python", "go", "rust"].map((sdk) => `sdks/${sdk}/v${version}`)];
}

export function assetNames(version: string) {
	return {
		wheel: `rolebook-${version}-py3-none-any.whl`,
		sdist: `rolebook-${version}.tar.gz`,
		crate: `rolebook-${version}.crate`,
		manifest: "release.json",
		sums: "SHA256SUMS",
	};
}

function request(network: Network, accept: string, timeoutMs: number): RequestInit {
	return {
		redirect: "manual",
		credentials: "omit",
		headers: {
			accept,
			"user-agent": "rolebook-release-check",
			"x-github-api-version": "2022-11-28",
		},
		signal: AbortSignal.any([network.signal, AbortSignal.timeout(timeoutMs)]),
	};
}

/**
 * Reads one record, or null when GitHub says that it does not exist. Every other answer, including
 * a redirect and a rate limit, leaves the question open.
 */
async function readRecord(path: string, network: Network): Promise<Record<string, unknown> | null> {
	return readWithRetries(network, FAULTS, async () => {
		const response = await network.fetch(
			`${API}${path}`,
			request(network, "application/vnd.github+json", 15_000),
		);
		if (response.status === 200) {
			const body = await readBody(response, 1024 * 1024, "GITHUB_UNAVAILABLE");
			let record: unknown;
			try {
				record = JSON.parse(body.toString("utf8"));
			} catch {
				throw new CheckError("GITHUB_UNAVAILABLE");
			}
			if (typeof record !== "object" || record === null || Array.isArray(record))
				throw new CheckError("GITHUB_UNAVAILABLE");
			return { value: record as Record<string, unknown> };
		}
		await response.body?.cancel();
		if (response.status === 404) return { value: null };
		return { transient: response.status === 429 || response.status >= 500 };
	});
}

/**
 * Waits for the answer about every tag. An unreadable one is returned beside the others, because
 * what GitHub did answer can already contradict the release.
 */
async function readTags(version: string, network: Network) {
	const settled = await Promise.allSettled(
		releaseTags(version).map(async (name) => ({
			name,
			record: await readRecord(`/git/ref/tags/${name}`, network),
		})),
	);
	return {
		answers: settled.flatMap((tag) => (tag.status === "fulfilled" ? [tag.value] : [])),
		unreadable: settled.find((tag) => tag.status === "rejected"),
	};
}

/** Explains why the release is not visible. Only a complete absence means that it is unpublished. */
async function explainAbsence(version: string, network: Network): Promise<never> {
	const repository = await readRecord("", network);
	if (repository?.full_name !== REPOSITORY || repository.private !== false)
		throw new CheckError("GITHUB_UNAVAILABLE");
	const { answers, unreadable } = await readTags(version, network);
	if (answers.some(({ record }) => record !== null)) throw new CheckError("SDK_RELEASE_INCOMPLETE");
	if (unreadable) throw unreadable.reason;
	throw new CheckError("SDK_UNPUBLISHED");
}

function readAssets(version: string, assets: unknown): Asset[] {
	const expected = new Set(Object.values(assetNames(version)));
	const found = Array.isArray(assets) ? assets : [];
	const valid = found.map((asset): Asset => {
		const { id, name, size, digest } = asset ?? {};
		if (
			!Number.isSafeInteger(id) ||
			asset.url !== `${API}/releases/assets/${id}` ||
			asset.state !== "uploaded" ||
			!Number.isSafeInteger(size) ||
			size <= 0 ||
			size > MAX_ASSET_BYTES ||
			// GitHub has no digest for assets from before it recorded them.
			(digest != null && !/^sha256:[0-9a-f]{64}$/.test(digest)) ||
			!expected.delete(name)
		)
			throw new CheckError("SDK_RELEASE_INVALID");
		return { id, name, size, ...(digest == null ? {} : { digest }) };
	});
	if (expected.size > 0) throw new CheckError("SDK_RELEASE_INVALID");
	return valid;
}

/** Requires a published, stable release with exactly its five assets and four tags on one commit. */
export async function readRelease(version: string, network: Network): Promise<Release> {
	const [tag] = releaseTags(version);
	const release = await readRecord(`/releases/tags/${tag}`, network);
	if (release === null) return explainAbsence(version, network);
	if (
		release.tag_name !== tag ||
		release.url !== `${API}/releases/${release.id}` ||
		release.draft !== false ||
		release.prerelease !== false ||
		typeof release.published_at !== "string"
	)
		throw new CheckError("SDK_RELEASE_INVALID");
	const assets = readAssets(version, release.assets);
	const { answers, unreadable } = await readTags(version, network);
	if (answers.some(({ record }) => record === null)) throw new CheckError("SDK_RELEASE_INCOMPLETE");
	const commits = answers.map(({ name, record }) => {
		const { ref, object } = record as { ref?: unknown; object?: Record<string, unknown> };
		// An annotated tag has its own object, so its commit is not in this record.
		if (
			ref !== `refs/tags/${name}` ||
			object?.type !== "commit" ||
			typeof object.sha !== "string" ||
			!/^[0-9a-f]{40}$/.test(object.sha)
		)
			throw new CheckError("SDK_TAG_MISMATCH");
		return object.sha;
	});
	const [commit = ""] = commits;
	if (commits.some((other) => other !== commit)) throw new CheckError("SDK_TAG_MISMATCH");
	// Only now, so that a rate limit on one tag never hides what is wrong with another.
	if (unreadable) throw unreadable.reason;
	return { version, commit, assets };
}

/** The next location of an asset. Only GitHub's own storage hosts may serve its bytes. */
function storageUrl(location: string | null, seen: Set<string>): string {
	const url = URL.parse(location ?? "");
	if (
		url?.protocol !== "https:" ||
		!ASSET_HOSTS.has(url.hostname) ||
		url.port !== "" ||
		url.username !== "" ||
		url.password !== "" ||
		seen.has(url.href) ||
		seen.size > MAX_REDIRECTS
	)
		throw new CheckError("ASSET_REDIRECT_REFUSED");
	seen.add(url.href);
	return url.href;
}

/** Downloads one asset by its ID and checks its size and, when GitHub has it, its digest. */
export async function downloadAsset(asset: Asset, network: Network): Promise<Buffer> {
	const bytes = await readWithRetries(network, FAULTS, async () => {
		let url = `${API}/releases/assets/${asset.id}`;
		const seen = new Set([url]);
		for (;;) {
			const response = await network.fetch(
				url,
				request(network, "application/octet-stream", 60_000),
			);
			if (response.status === 200)
				return { value: await readBody(response, asset.size, "SDK_ASSET_MISMATCH") };
			await response.body?.cancel();
			if (![301, 302, 303, 307, 308].includes(response.status))
				return { transient: response.status === 429 || response.status >= 500 };
			url = storageUrl(response.headers.get("location"), seen);
		}
	});
	const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
	if (bytes.length !== asset.size || (asset.digest !== undefined && asset.digest !== digest))
		throw new CheckError("SDK_ASSET_MISMATCH", asset.name);
	return bytes;
}
