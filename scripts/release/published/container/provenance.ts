import type { bundleFromJSON } from "@sigstore/bundle";
import type { ASN1Obj } from "@sigstore/core";
import type { TrustedRoot } from "@sigstore/protobuf-specs";
import type { Signer, toSignedEntity, toTrustMaterial, Verifier } from "@sigstore/verify";
import { isNetworkCode, REGISTRY } from "./npm.ts";
import type { ChildResult } from "./process.ts";
import { type Acquired, CheckError, type Target } from "./task.ts";

export const SLSA_PROVENANCE = "https://slsa.dev/provenance/v1";
export const SOURCE_REPOSITORY = "https://github.com/rolebook-authz/rolebook";
export const WORKFLOW_PATH = ".github/workflows/npm-publish.yml";
export const SOURCE_REF = "refs/heads/main";
export const WORKFLOW_IDENTITY = `${SOURCE_REPOSITORY}/${WORKFLOW_PATH}@${SOURCE_REF}`;
export const OIDC_ISSUER = "https://token.actions.githubusercontent.com";
// Fulcio certificate extensions: https://github.com/sigstore/fulcio/blob/main/docs/oid-info.md
const SOURCE_REPOSITORY_URI_OID = "1.3.6.1.4.1.57264.1.12";
const SOURCE_REPOSITORY_DIGEST_OID = "1.3.6.1.4.1.57264.1.13";

type Attestation = { predicateType?: unknown; bundle?: unknown };
type VerifiedEntry = {
	name?: unknown;
	version?: unknown;
	location?: unknown;
	registry?: unknown;
	attestationBundles?: unknown;
};
export type Audit = { verified: VerifiedEntry[] };
export type SignedStatement = {
	identity: string | undefined;
	issuer: string | undefined;
	repository: string | undefined;
	commit: string | undefined;
	payloadType: string;
	payload: Buffer;
};
export type VerifiedPackage = Acquired["packages"][number];

export type SigstoreLibraries = {
	ASN1Obj: typeof ASN1Obj;
	bundleFromJSON: typeof bundleFromJSON;
	toSignedEntity: typeof toSignedEntity;
	toTrustMaterial: typeof toTrustMaterial;
	Verifier: typeof Verifier;
};

/**
 * Verifies a bundle with Sigstore's own library and returns what the signature proves. The library
 * matches a certificate identity as a regular expression, so callers compare these values exactly.
 */
export function createStatementVerifier(
	libraries: SigstoreLibraries,
	trustedRoot: TrustedRoot,
): (bundle: unknown) => SignedStatement {
	const verifier = new libraries.Verifier(libraries.toTrustMaterial(trustedRoot));
	const extension = (signer: Signer, id: string) => {
		const found = signer.identity?.oids?.filter((entry) => entry.oid?.id.join(".") === id) ?? [];
		const [entry] = found;
		if (!entry || found.length !== 1) return undefined;
		return libraries.ASN1Obj.parseBuffer(Buffer.from(entry.value)).value.toString("utf8");
	};
	return (json) => {
		const bundle = libraries.bundleFromJSON(json);
		if (bundle.content.$case !== "dsseEnvelope") throw new Error("Expected a signed statement");
		const signer = verifier.verify(libraries.toSignedEntity(bundle), {
			extensions: { issuer: OIDC_ISSUER },
		});
		return {
			identity: signer.identity?.subjectAlternativeName,
			issuer: signer.identity?.extensions?.issuer,
			repository: extension(signer, SOURCE_REPOSITORY_URI_OID),
			commit: extension(signer, SOURCE_REPOSITORY_DIGEST_OID),
			payloadType: bundle.content.dsseEnvelope.payloadType,
			payload: bundle.content.dsseEnvelope.payload,
		};
	};
}

/** Reads `npm audit signatures --json --include-attestations`, and accepts only a clean result. */
export function readAudit(result: ChildResult): Audit {
	if (result.timedOut) throw new CheckError("STAGE_TIMEOUT");
	let audit: {
		error?: { code?: unknown };
		invalid?: { name?: string }[];
		missing?: { name?: string }[];
		verified?: VerifiedEntry[];
	} | null;
	try {
		audit = JSON.parse(result.stdout);
	} catch {
		throw new CheckError("SIGNATURE_CHECK_FAILED");
	}
	const code = audit?.error?.code;
	if (typeof code === "string") {
		if (isNetworkCode(code)) throw new CheckError("REGISTRY_UNAVAILABLE");
		if (code.startsWith("TUF_")) throw new CheckError("TRUST_ROOT_UNAVAILABLE");
		throw new CheckError("SIGNATURE_CHECK_FAILED");
	}
	if (
		!audit ||
		!Array.isArray(audit.invalid) ||
		!Array.isArray(audit.missing) ||
		!Array.isArray(audit.verified)
	)
		throw new CheckError("SIGNATURE_CHECK_FAILED");
	if (audit.invalid.length > 0) throw new CheckError("SIGNATURE_INVALID", audit.invalid[0]?.name);
	if (audit.missing.length > 0) throw new CheckError("SIGNATURE_MISSING", audit.missing[0]?.name);
	if (result.status !== 0 || result.truncated) throw new CheckError("SIGNATURE_CHECK_FAILED");
	return { verified: audit.verified };
}

export function integrityToHex(integrity: string): string {
	return Buffer.from(integrity.replace(/^sha512-/, ""), "base64").toString("hex");
}

function same(actual: unknown, expected: Record<string, string>): boolean {
	const record = actual as Record<string, unknown> | null | undefined;
	return Object.entries(expected).every(([key, value]) => record?.[key] === value);
}

function verifyTarget(
	target: Target,
	audit: Audit,
	lock: { packages?: Record<string, { version?: unknown; integrity?: unknown }> },
	verify: (bundle: unknown) => SignedStatement,
): VerifiedPackage {
	const { name, version, integrity } = target;
	const location = `node_modules/${name}`;
	if (!same(lock.packages?.[location], { version, integrity }))
		throw new CheckError("INTEGRITY_MISMATCH", name);

	const entries = audit.verified.filter((entry) => entry.name === name);
	const [entry] = entries;
	if (
		!entry ||
		entries.length !== 1 ||
		!same(entry, { version, location, registry: REGISTRY }) ||
		!Array.isArray(entry.attestationBundles)
	)
		throw new CheckError("PROVENANCE_MISSING", name);
	const proofs = (entry.attestationBundles as (Attestation | null)[]).filter(
		(proof) => proof?.predicateType === SLSA_PROVENANCE,
	);
	const [proof] = proofs;
	if (!proof || proofs.length !== 1) throw new CheckError("PROVENANCE_MISSING", name);

	let signed: SignedStatement;
	try {
		signed = verify(proof.bundle);
	} catch (error) {
		// The library reports a wrong issuer, and only that, as an untrusted signer.
		const untrusted = (error as { code?: unknown } | null)?.code === "UNTRUSTED_SIGNER_ERROR";
		throw new CheckError(untrusted ? "PROVENANCE_IDENTITY_MISMATCH" : "PROVENANCE_INVALID", name);
	}
	if (
		signed.identity !== WORKFLOW_IDENTITY ||
		signed.issuer !== OIDC_ISSUER ||
		signed.repository !== SOURCE_REPOSITORY
	)
		throw new CheckError("PROVENANCE_IDENTITY_MISMATCH", name);

	let statement: {
		predicateType?: unknown;
		subject?: { name?: unknown; digest?: unknown }[];
		predicate?: {
			buildDefinition?: {
				externalParameters?: { workflow?: unknown };
				resolvedDependencies?: { uri?: unknown; digest?: { gitCommit?: unknown } }[];
			};
		};
	} | null;
	try {
		statement = JSON.parse(signed.payload.toString("utf8"));
	} catch {
		throw new CheckError("PROVENANCE_INVALID", name);
	}
	if (
		signed.payloadType !== "application/vnd.in-toto+json" ||
		statement?.predicateType !== SLSA_PROVENANCE
	)
		throw new CheckError("PROVENANCE_INVALID", name);
	const subject = Array.isArray(statement.subject) ? statement.subject : [];
	if (
		subject.length !== 1 ||
		subject[0]?.name !== `pkg:npm/${name.replaceAll("@", "%40")}@${version}` ||
		!same(subject[0]?.digest, { sha512: integrityToHex(integrity) })
	)
		throw new CheckError("PROVENANCE_SUBJECT_MISMATCH", name);

	const build = statement.predicate?.buildDefinition;
	const sources = Array.isArray(build?.resolvedDependencies) ? build.resolvedDependencies : [];
	const commit = sources[0]?.digest?.gitCommit;
	if (
		!same(build?.externalParameters?.workflow, {
			repository: SOURCE_REPOSITORY,
			path: WORKFLOW_PATH,
			ref: SOURCE_REF,
		}) ||
		sources.length !== 1 ||
		sources[0]?.uri !== `git+${SOURCE_REPOSITORY}@${SOURCE_REF}` ||
		typeof commit !== "string" ||
		!/^[0-9a-f]{40}$/.test(commit) ||
		commit !== signed.commit
	)
		throw new CheckError("PROVENANCE_SOURCE_MISMATCH", name);
	return { ...target, sourceCommit: commit };
}

/**
 * Requires provenance for every target. A successful npm audit does not: it stays silent about a
 * package without attestations and does not check who signed.
 */
export function verifyProvenance(
	targets: readonly Target[],
	audit: Audit,
	lock: Parameters<typeof verifyTarget>[2],
	verify: (bundle: unknown) => SignedStatement,
): VerifiedPackage[] {
	return targets.map((target) => verifyTarget(target, audit, lock, verify));
}
