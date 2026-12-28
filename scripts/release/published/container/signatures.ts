import { isDeepStrictEqual } from "node:util";
import { isNetworkCode, REGISTRY } from "./npm.ts";
import { CheckError, type Target } from "./task.ts";
import { packageName } from "./tree.ts";

const CONCURRENCY = 8;
const SHA512 = /^sha512-[A-Za-z0-9+/]{86}==$/;
const EXACT_VERSION = /^\d+\.\d+\.\d+[0-9A-Za-z.+-]*$/;

/** npm's signing keys in Sigstore's TUF repository, where `npm audit signatures` finds them too. */
export const REGISTRY_KEYS_TARGET = "registry.npmjs.org/keys.json";

export type RegistryKey = { keyid: string; pemkey: string; expires: string | null };
/** The part of npm's own pacote library that verifies registry signatures. */
export type ReadManifest = (
	spec: string,
	options: Record<string, unknown>,
) => Promise<{
	_id?: unknown;
	name?: unknown;
	version?: unknown;
	_integrity?: unknown;
	_signatures?: unknown;
	dist?: { integrity?: unknown; signatures?: unknown } | undefined;
}>;

/** Reads the keys in the form pacote takes, as npm does. */
export function readRegistryKeys(target: string): RegistryKey[] {
	const { keys } = JSON.parse(target) as {
		keys: {
			keyId: string;
			keyUsage: string;
			publicKey: { rawBytes: string; validFor: { end?: string } };
		}[];
	};
	const signing = keys.filter(({ keyUsage }) => keyUsage === "npm:signatures");
	if (signing.length === 0) throw new CheckError("TRUST_ROOT_UNAVAILABLE");
	return signing.map(({ keyId, publicKey }) => ({
		keyid: keyId,
		pemkey: `-----BEGIN PUBLIC KEY-----\n${publicKey.rawBytes}\n-----END PUBLIC KEY-----`,
		expires: publicKey.validFor.end ?? null,
	}));
}

/**
 * Returns the integrity that the registry signed for every package in a lock, also for those that
 * npm did not install on this platform. `npm audit signatures` verifies the same signatures, but
 * never compares them with the lock and skips packages that are not installed.
 *
 * The lock's own integrity is deliberately not an input: the caller compares it with the result.
 */
export async function readSignedPackages(
	packages: Readonly<Record<string, { version?: unknown }>>,
	keys: readonly RegistryKey[],
	manifest: ReadManifest,
	options: { cache: string; timeoutMs: number; registry?: string },
): Promise<Target[]> {
	const wanted = new Map<string, { name: string; version: string }>();
	for (const [path, { version }] of Object.entries(packages)) {
		if (path === "") continue;
		const name = packageName(path);
		// Anything else could make pacote read a tag, a URL or a Git repository.
		if (typeof version !== "string" || !EXACT_VERSION.test(version))
			throw new CheckError("LOCK_INVALID", name);
		wanted.set(`${name}@${version}`, { name, version });
	}

	const registry = options.registry ?? REGISTRY;
	const deadline = AbortSignal.timeout(options.timeoutMs);
	const failed = new AbortController();
	const signal = AbortSignal.any([deadline, failed.signal]);
	const read = async (spec: string, name: string, version: string): Promise<Target> => {
		let found: Awaited<ReturnType<ReadManifest>>;
		try {
			found = await manifest(spec, {
				registry,
				[`${registry.replace(/^https?:/, "")}:_keys`]: keys,
				verifySignatures: true,
				cache: options.cache,
				preferOffline: true,
				retry: { retries: 2 },
				timeout: 60_000,
				signal,
			});
		} catch (error) {
			if (deadline.aborted) throw new CheckError("STAGE_TIMEOUT");
			const code = (error as { code?: unknown } | null)?.code;
			if (typeof code === "string" && isNetworkCode(code))
				throw new CheckError("REGISTRY_UNAVAILABLE", name);
			throw new CheckError(
				code === "EINTEGRITYSIGNATURE" ? "SIGNATURE_INVALID" : "SIGNATURE_CHECK_FAILED",
				name,
			);
		}
		// pacote verifies only when `dist` has an integrity and signatures. Otherwise it returns the
		// registry's own `_integrity` and `_signatures` fields unverified, so `dist` is the evidence.
		const { integrity, signatures } = found.dist ?? {};
		if (!Array.isArray(signatures) || signatures.length === 0)
			throw new CheckError("SIGNATURE_MISSING", name);
		// After verifying, pacote replaces both fields with these values. A `shasum` that stands in for
		// an absent integrity is refused too.
		if (
			typeof integrity !== "string" ||
			!SHA512.test(integrity) ||
			found._integrity !== integrity ||
			!isDeepStrictEqual(found._signatures, signatures)
		)
			throw new CheckError("SIGNATURE_CHECK_FAILED", name);
		// The signature covers the name and version inside the record, not the ones requested.
		if (found._id !== spec || found.name !== name || found.version !== version)
			throw new CheckError("SIGNATURE_CHECK_FAILED", name);
		return { name, version, integrity };
	};

	const signed: Target[] = [];
	// The workers share one iterator, so each package is read once.
	const queue = wanted.entries();
	const work = async () => {
		for (const [spec, { name, version }] of queue) signed.push(await read(spec, name, version));
	};
	try {
		await Promise.all(Array.from({ length: CONCURRENCY }, work));
	} finally {
		failed.abort();
	}
	return signed;
}
