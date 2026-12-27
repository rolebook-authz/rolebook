import { describe, expect, test } from "bun:test";
import { bundleFromJSON } from "@sigstore/bundle";
import { ASN1Obj } from "@sigstore/core";
import { TrustedRoot } from "@sigstore/protobuf-specs";
import { toSignedEntity, toTrustMaterial, Verifier } from "@sigstore/verify";
import type { ChildResult } from "../scripts/release/published/container/process";
import {
	createStatementVerifier,
	OIDC_ISSUER,
	readAudit,
	type SignedStatement,
	SLSA_PROVENANCE,
	SOURCE_REPOSITORY,
	verifyProvenance,
	WORKFLOW_IDENTITY,
} from "../scripts/release/published/container/provenance";
import type { Target } from "../scripts/release/published/container/task";
import { REASONS, type Reason } from "../scripts/release/published/reasons";
import core from "./published-consumers/core-attestations.json";
import other from "./published-consumers/other-attestations.json";
import trustedRoot from "./published-consumers/trusted-root.json";

// Public attestations of @rolebook/core 1.3.0 and of an unrelated package, and Sigstore's public
// trusted root. The signatures are real, so these tests use the same verifier as a live run.
const verify = createStatementVerifier(
	{ ASN1Obj, bundleFromJSON, toSignedEntity, toTrustMaterial, Verifier },
	TrustedRoot.fromJSON(trustedRoot),
);
const REGISTRY = "https://registry.npmjs.org/";
const name = "@rolebook/core";
const [publish, provenance] = core.attestations as [any, any];
const statement = JSON.parse(
	Buffer.from(provenance.bundle.dsseEnvelope.payload, "base64").toString("utf8"),
);
const integrity = `sha512-${Buffer.from(statement.subject[0].digest.sha512, "hex").toString("base64")}`;
const target: Target = { name, version: core.version, integrity };
const commit = "1937473a35defc14e1a8a075ddb18349f8b31146";

type Change = { target?: Target; entry?: Record<string, unknown>; lock?: Record<string, unknown> };
function check(
	attestationBundles: unknown,
	verifier: (bundle: unknown) => SignedStatement = verify,
	change: Change = {},
) {
	const wanted = change.target ?? target;
	const location = `node_modules/${wanted.name}`;
	return verifyProvenance(
		[wanted],
		{
			verified: [
				{
					name: wanted.name,
					version: wanted.version,
					location,
					registry: REGISTRY,
					attestationBundles,
					...change.entry,
				},
			],
		},
		{
			packages: {
				[location]: { version: wanted.version, integrity: wanted.integrity, ...change.lock },
			},
		},
		verifier,
	);
}
function refuses(reason: Reason, run: () => unknown) {
	expect(run).toThrow(reason);
	expect(REASONS[reason]).toBe(1);
}
const signed = (change: Partial<SignedStatement> = {}): SignedStatement => ({
	...verify(provenance.bundle),
	...change,
});
const payload = (edit: (copy: any) => void) => {
	const copy = structuredClone(statement);
	edit(copy);
	return () => signed({ payload: Buffer.from(JSON.stringify(copy)) });
};

describe("published provenance", () => {
	test("accepts the release workflow's signature and reports its commit", () => {
		expect(check([publish, provenance])).toEqual([{ ...target, sourceCommit: commit }]);
	});

	test("reads the leaf from a certificate chain as well as a single certificate", () => {
		const chain = structuredClone(provenance.bundle);
		chain.mediaType = "application/vnd.dev.sigstore.bundle+json;version=0.2";
		chain.verificationMaterial.x509CertificateChain = {
			certificates: [chain.verificationMaterial.certificate],
		};
		delete chain.verificationMaterial.certificate;
		expect(verify(chain).identity).toBe(WORKFLOW_IDENTITY);
		expect(check([{ predicateType: SLSA_PROVENANCE, bundle: chain }])).toHaveLength(1);
	});

	test("refuses a valid signature by another project's workflow", () => {
		const [, unrelated] = other.attestations as [any, any];
		expect(verify(unrelated.bundle).issuer).toBe(OIDC_ISSUER);
		refuses("PROVENANCE_IDENTITY_MISMATCH", () => check([unrelated]));
	});

	test("compares the identity, the issuer and the repository exactly", () => {
		for (const change of [
			{ identity: `${WORKFLOW_IDENTITY}-next` },
			{ identity: `https://example.com/?${WORKFLOW_IDENTITY}` },
			{ identity: WORKFLOW_IDENTITY.replace("github.com", "githubXcom") },
			{ identity: undefined },
			{ issuer: undefined },
			{ issuer: "sigstore-intermediate" },
			{ repository: undefined },
			{ repository: `${SOURCE_REPOSITORY}-fork` },
		])
			refuses("PROVENANCE_IDENTITY_MISMATCH", () => check([provenance], () => signed(change)));
		refuses("PROVENANCE_IDENTITY_MISMATCH", () =>
			check([provenance], () => {
				throw Object.assign(new Error("issuer"), { code: "UNTRUSTED_SIGNER_ERROR" });
			}),
		);
	});

	test("requires exactly one provenance bundle in the entry of the installed package", () => {
		for (const bundles of [[], [publish], [provenance, provenance], [null], undefined, {}])
			refuses("PROVENANCE_MISSING", () => check(bundles));
		for (const entry of [
			{ name: "@rolebook/other" },
			{ version: "1.2.9" },
			{ location: "node_modules/other/node_modules/@rolebook/core" },
			{ registry: "https://registry.example.com/" },
		])
			refuses("PROVENANCE_MISSING", () => check([provenance], verify, { entry }));
		refuses("PROVENANCE_MISSING", () =>
			verifyProvenance(
				[target],
				{ verified: [] },
				{ packages: { [`node_modules/${name}`]: target } },
				verify,
			),
		);
	});

	test("refuses a changed payload, a relabelled publish attestation and a broken bundle", () => {
		const changed = structuredClone(provenance);
		changed.bundle.dsseEnvelope.payload = Buffer.from(
			JSON.stringify({ ...statement, extra: true }),
		).toString("base64");
		for (const bundle of [
			changed,
			{ ...publish, predicateType: SLSA_PROVENANCE },
			{ predicateType: SLSA_PROVENANCE, bundle: {} },
			{ predicateType: SLSA_PROVENANCE },
		])
			refuses("PROVENANCE_INVALID", () => check([bundle]));
	});

	test("requires the signed statement itself to be SLSA provenance", () => {
		refuses("PROVENANCE_INVALID", () =>
			check(
				[provenance],
				payload((copy) => {
					copy.predicateType = "https://slsa.dev/provenance/v0.2";
				}),
			),
		);
		for (const change of [{ payloadType: "text/plain" }, { payload: Buffer.from("{") }])
			refuses("PROVENANCE_INVALID", () => check([provenance], () => signed(change)));
	});

	test("binds the statement to the package, the version and the installed bytes", () => {
		const bytes = `sha512-${Buffer.alloc(64, 7).toString("base64")}`;
		for (const changed of [
			{ ...target, version: "1.3.1" },
			{ ...target, name: "@rolebook/sharing" },
			{ ...target, integrity: bytes },
		])
			refuses("PROVENANCE_SUBJECT_MISMATCH", () =>
				check([provenance], verify, { target: changed }),
			);
		refuses("PROVENANCE_SUBJECT_MISMATCH", () =>
			check(
				[provenance],
				payload((copy) => copy.subject.push(copy.subject[0])),
			),
		);
		for (const lock of [{ integrity: bytes }, { version: "1.2.9" }])
			refuses("INTEGRITY_MISMATCH", () => check([provenance], verify, { lock }));
	});

	test("requires the statement's source to match the certificate", () => {
		const build = (edit: (definition: any) => void) =>
			payload((copy) => edit(copy.predicate.buildDefinition));
		for (const verifier of [
			() => signed({ commit: "0".repeat(40) }),
			() => signed({ commit: undefined }),
			build((definition) => {
				definition.externalParameters.workflow.path = ".github/workflows/ci.yml";
			}),
			build((definition) => {
				definition.externalParameters.workflow.repository = `${SOURCE_REPOSITORY}-fork`;
			}),
			build((definition) => {
				definition.resolvedDependencies[0].uri = `git+${SOURCE_REPOSITORY}@refs/heads/next`;
			}),
			build((definition) => {
				definition.resolvedDependencies = [];
			}),
			build((definition) => {
				delete definition.externalParameters;
			}),
		])
			refuses("PROVENANCE_SOURCE_MISMATCH", () => check([provenance], verifier));
	});

	test("lets each package come from its own commit", () => {
		const second = { ...target, name: "@rolebook/sharing", version: "2.1.0" };
		const next = "a".repeat(40);
		const targets = [target, second];
		const packages = verifyProvenance(
			targets,
			{
				verified: targets.map((entry) => ({
					name: entry.name,
					version: entry.version,
					location: `node_modules/${entry.name}`,
					registry: REGISTRY,
					attestationBundles: [{ predicateType: SLSA_PROVENANCE, bundle: entry.name }],
				})),
			},
			{
				packages: Object.fromEntries(targets.map((entry) => [`node_modules/${entry.name}`, entry])),
			},
			(bundle) =>
				bundle === name
					? signed()
					: {
							...payload((copy) => {
								copy.subject[0].name = "pkg:npm/%40rolebook/sharing@2.1.0";
								copy.predicate.buildDefinition.resolvedDependencies[0].digest.gitCommit = next;
							})(),
							commit: next,
						},
		);
		expect(packages.map(({ sourceCommit }) => sourceCommit)).toEqual([commit, next]);
	});
});

describe("npm audit signatures output", () => {
	const result = (output: unknown, change: Partial<ChildResult> = {}): ChildResult => ({
		status: 0,
		signal: null,
		stdout: typeof output === "string" ? output : JSON.stringify(output),
		stderr: "",
		timedOut: false,
		truncated: false,
		...change,
	});
	const clean = { invalid: [], missing: [], verified: [] };

	test("accepts only a complete, clean result", () => {
		expect(readAudit(result(clean))).toEqual({ verified: [] });
		for (const output of ["", "null", "{}", { invalid: [], missing: [] }, { ...clean, invalid: 0 }])
			refuses("SIGNATURE_CHECK_FAILED", () => readAudit(result(output)));
		refuses("SIGNATURE_CHECK_FAILED", () => readAudit(result(clean, { status: 1 })));
		refuses("SIGNATURE_CHECK_FAILED", () => readAudit(result(clean, { truncated: true })));
		refuses("SIGNATURE_INVALID", () =>
			readAudit(result({ ...clean, invalid: [{ name, code: "EATTESTATIONVERIFY" }] })),
		);
		refuses("SIGNATURE_MISSING", () => readAudit(result({ ...clean, missing: [{ name }] })));
	});

	test("fails on errors that npm throws, and is inconclusive only for network and trust data", () => {
		const thrown = (code: string) => () => readAudit(result({ error: { code } }, { status: 1 }));
		for (const code of [
			"EATTESTATIONSUBJECT",
			"EMISSINGSIGNATUREKEY",
			"EEXPIREDSIGNATUREKEY",
			"EINTEGRITY",
			"E404",
		])
			refuses("SIGNATURE_CHECK_FAILED", thrown(code));
		for (const [code, reason] of [
			["E503", "REGISTRY_UNAVAILABLE"],
			["ECONNRESET", "REGISTRY_UNAVAILABLE"],
			["TUF_REFRESH_METADATA_ERROR", "TRUST_ROOT_UNAVAILABLE"],
		] as const) {
			expect(thrown(code)).toThrow(reason);
			expect(REASONS[reason]).toBe(2);
		}
		expect(() => readAudit(result("", { timedOut: true }))).toThrow("STAGE_TIMEOUT");
	});
});
