import { describe, expect, test } from "bun:test";
import { createCipheriv, createDecipheriv, createHmac, hkdfSync } from "node:crypto";
import { definePolicy, type ResourceRef, trustedResource } from "@rolebook/core";
import { createConsistentPageRunner, type PageBackend } from "../src/consistent-page.js";
import {
	createCursorSealers,
	createGrantCursorSealer,
	createOwnerCursorSealer,
} from "../src/cursors.js";
import {
	AccessibleListingError,
	AccessListingUnavailableError,
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	InvalidCursorError,
	type MemorySharingAdapter,
	type SharingAdapter,
	type TenantPrincipal,
} from "../src/index.js";
import {
	MEMBERSHIP_BRIDGE_CAPABILITIES,
	MEMBERSHIP_BRIDGE_PROTOCOL,
	MEMBERSHIP_CURSOR_DOMAIN,
	MembershipBridgeError,
	type MembershipFence,
	type MembershipInvocation,
	type MembershipScope,
	membershipBridgeV1 as bridge,
} from "../src/internal/transaction-runtime.js";
import { listAccessScope } from "../src/listing.js";
import { cursorBinding } from "../src/membership-bridge.js";
import { getStaticTransactionRuntime } from "../src/sharing.js";
import { listSubjectAccess, type SubjectAccessReads } from "../src/subject-access.js";
import { MAX_AUDIT_CURSOR_LENGTH, MAX_OPAQUE_ID_LENGTH } from "../src/types.js";
import { staticPageIdentity } from "./page-hooks.js";

/*
 * Membership-bound cursors (protocol rolebook/sharing/membership-bridge/1). Organization associated
 * data is byte-for-byte the format it always was; a bound cursor appends the verified evidence
 * (deployment, restore epoch, tenant counter, actor generation, then the target generation or the
 * resource incarnation) and never opens without exactly that evidence, with no legacy fallback.
 */

const tenantId = "t1";
const owner = Object.freeze({ type: "user", id: "owner" });
const alice = Object.freeze({ type: "user", id: "alice" });
const bob = Object.freeze({ type: "user", id: "bob" });
const carol = Object.freeze({ type: "user", id: "carol" });
const doc1 = Object.freeze({ type: "document", id: "doc-1" });

/** The pre-bridge golden key: bytes 1..32. */
const goldenKey = new Uint8Array(32).map((_, index) => index + 1);
const otherKey = new Uint8Array(32).map((_, index) => 200 - index);

/** Sealed by the code before the bridge existed, under `goldenKey`. */
const GOLDEN = Object.freeze({
	accessible:
		"AUx4Xq0PVuhYULAt8_cgrva1GgpNEYNthAeLjdfU3KpATdVz5x3oc1asMUJv0i9s46iBuaKZx9rRxAK7XeBM5QC1wOqW4M5QA3efi8b5IBs_-GxfimE2Tmu0gXd1s3SSqq8SPn2nqARr_TfljlDJu2t3BzPBRrZsWAF4rur-AsfvSyFGQt-A53wP44PerPmpEa6L0QlVq9gIGwzE-Oj5SInA0ucR2NBwu3yt8uHhqlk-0MCEqURHwEIDCe5FO28zriSXhkT4TFZYhVnC5D4dN-VwKfARfyfPO9S-nAid3NCDvgCoNS_fnOgIcArQxRgnLQMk7KuGH4f_GfjcvvuHfal2VPOSzV2MEgv7-xjq-NnTbwzD82lbLcWgUF58v63lDjZOlyn8BhfDqg",
	access:
		"ASSjILSE-JOKznGyYFhec40zDQwZ3zfOhihQE8MpaF8RnvYdBqaSPnPhhUTn886tfrdQ2ByqXPFAmtTIejrYNpz6DG8MtbnYsA4nyklDL_CFXln2SSSfI8hYoYxOPrBQJx0PJzCW8nptPEkGohpGawUL7fmW8SeFmpZHFICkc_NAJgv3aPmG4yp_mqa3DKejY-uE3sBxQi0PSaEh66m35nRd4sB1v7rQJBiR2zljmhIrEQzf20JlqIHum3-adytJMjnVm_iLEA4fc3lvSATpu5_TRFY5K9tFBtxmxdkpefzuB_cCZj-q1WcRg18ksA0Xc8pfrOJmxwiVmGQfRVqyZUL-Pgy3Vmk4vR8KM1SKDx15Ee8LnXD0ke-jklGm_tJ8J8Rs4l3grr4hdg",
	subjectAccess:
		"AWi3D1QyDIUSIB8d4IYdZoAMOPONCA3ikk1MLK1nXqmGG7VawlbSB4ZwZrCuCJU4nlURzK8bBZvmTXykQEnVA7H114P31x0hk49yt_RprOA9hgHsL_feekYEVreWW3AV3WZ6C8uJxbVMDOqTcKuTdw7jlyTL2ViC0lLx2jf2TffoXhAvTglgS0JTkiRmxCVL5r5gKkgZ5-H7NOcdMtL4nBmIZantj6uIER5F7lsNmYIqLLjEctkx20Ml0F9sTQSCb_cjrM4zTZVwrowJALjc2LWykAhGMPSVth-we7PTpzIfjGDOm3N1xgStqe1Igj5-0ZlCEO0f5yRsXEpYYe_ADTSlneSkpQi3kZ3vSlbFWXirpYDtuPp07C-ohg7nSK8Lv5FG_Jn25PO2Kg",
	audit:
		"AelTO46iJ0e5T_rkt4KWytKDeXOYoblEmM8KKVLA8eFPlZYb9yDRGvbiHdL2pS41SQwPFzEjd6jT5_GvUBM40DkoPb9yWxWCoRIH5U9kI-EdcX70QGYuHLxufcBUyLFAfcn0Zl6TPQN9xMYU3Jxj8fd5GXgksVwJXcfgeFUeSrxsFaJnZnfBV8JtCC8c8SsCU_mG4iOtNAnimhYyh6wviaNwhwqJqPzCPxHJb5G_RedPbTzuISJqLkBShR_rg2-d_FO7nkbJZ5hekBbltBQNneBodw2qXCWkgbHVrS1ob9_uth8fHUsmKSYYNaMzlqj1g1L3iAwX9apCIaGxFSKoFrrAAKqeJ_eJEd5DMsimJyd4Q6h8Gm3FiLaY4YTvlPzHLnchiUZfRtlCophihL-Pfg8NeXzQGRvQ1ESeJoCzCbb9RPb4LQGaYS-BH4SJiQyyKmkQ-FzfnxdnV8s6WBt9rPj3sO5uOvRzqd95G_VA3-1ln-9hRgZTA4pWCYXZ3d242KtVP7uSTJvRby4P3p6Bwz_gfEuHYl11Uyly-_z-Zih8NCsnzl-pbmwnMYiz-TMP1SxKOIISi4HzudzNZwPl5Ut8RS2wTpoO9vkbTU7TD8qzGHcTNxoh8_O-71hTTKhA_uwBgRB7XkEiou-WCfMBFmwndgz4F7GaNMSd97ijJAygduUbbV72npbJcm3EtfOhaho45bpWxfvR4Z1bKYFYQHFXGpqg-ZcT8ToVkBV3idDnFry6IJjE6SSSqG0DLHykkK7XzBRLqN8Q8ZXAiUzdWi8qTWesPBNEEAFX-s1ILwjHSXn7BiUqf0txZvlId9umGSdAB6oCGEz22WCsFCwADz5DoRde-57HmuM43YDg4RaifWMVHg1upcuAxu09JzkRyKWYMpOxqiCaEcUb2m3L3VNJKmH5Z0-ImxgUFcD4j6782Uhg4iqbr66YzUq9kjtrkhAD4TUN2NNOvrqmboYaf1RL1cg6MSSd5oWW9Kdk3XxDEwKxdQs0zO_iblj74j6-IzGUOnG91gWwYDxGEp36NuVn7700qptAHMYFT_biUexqTNCOaR4lKNS8YrItQG1bUcJg9itzXNyWnAW5iJPHJJ8vXDPHOF-rVss6t8SZf-PNPi_t4_k53SyhQFpokZeCA5o3xOOouCWDsGaYYtAX-hC5brGrAOV6BHmweMDLzFcuMnywPFaN9024z8FVb6GJ1lxNCSPIeI0tC1asDARLVlDTMviO8QrsfoyhCdaEFZ70RtQLIplpSuW-YjfdrPnLOVS6ldizhxjj5M3XEQpqV8zHL5BjVsFSsyrSp3abr07BZEv2BBoN6JdmaMkSwRkyqZtGa-ciXqiOIXxTSkYKTVMTv5lmjdJrJ36FZXT9pZEr5Hl0jJa3dk2Ancrht7fr_6zcF_z88DKP9KU",
});

/** Each kind's label, plaintext geometry and pre-bridge scope. */
const KINDS = Object.freeze({
	accessible: {
		label: "rolebook/sharing/listing-cursor/v1",
		lengthBytes: 1,
		units: MAX_OPAQUE_ID_LENGTH,
		legacy: ["t1", "user", "alice", "document", "read", "document.read"],
		position: "doc-17",
	},
	access: {
		label: "rolebook/sharing/access-cursor/v1",
		lengthBytes: 1,
		units: MAX_OPAQUE_ID_LENGTH,
		legacy: ["t1", "user", "alice", "document", "listAccess"],
		position: "doc-17",
	},
	subjectAccess: {
		label: "rolebook/sharing/subject-access-cursor/v1",
		lengthBytes: 1,
		units: MAX_OPAQUE_ID_LENGTH,
		legacy: ["t1", "user", "alice", "user", "bob", "document", "listSubjectAccess"],
		position: "doc-17",
	},
	audit: {
		label: "rolebook/sharing/audit-cursor/v1",
		lengthBytes: 2,
		units: MAX_AUDIT_CURSOR_LENGTH,
		legacy: ["t1", "user", "alice", "document", "doc-1", "audit"],
		position: "evt-0042",
	},
});
type Kind = keyof typeof KINDS;

const scopes = Object.freeze({
	accessible: {
		tenantId,
		subject: alice,
		type: "document",
		action: "read",
		permission: "document.read",
	},
	access: { tenantId, subject: alice, type: "document" },
	subjectAccess: { tenantId, actor: alice, subject: bob, type: "document" },
	audit: { tenantId, subject: alice, resource: doc1 },
});

/** `UTF8(JSON.stringify([L, 1, ...S, ...tail]))`, built independently of the sealer. */
function aad(kind: Kind, tail: readonly string[] = []): string {
	return JSON.stringify([KINDS[kind].label, 1, ...KINDS[kind].legacy, ...tail]);
}

function cursorKey(secret: Uint8Array, label: string): Buffer {
	return Buffer.from(hkdfSync("sha256", secret, "rolebook/sharing", label, 32));
}

/** A reference opener: HKDF, the HMAC nonce subkey, AES-256-GCM under exactly `associated`. */
function referenceOpen(
	cursor: string,
	kind: Kind,
	associated: string,
	secret: Uint8Array = goldenKey,
): string | undefined {
	const { label, lengthBytes } = KINDS[kind];
	const sealed = Buffer.from(cursor, "base64url");
	const nonce = sealed.subarray(1, 25);
	try {
		const subkey = createHmac("sha256", cursorKey(secret, label))
			.update(nonce.subarray(0, 12))
			.digest();
		const decipher = createDecipheriv("aes-256-gcm", subkey, nonce.subarray(12), {
			authTagLength: 16,
		});
		decipher.setAAD(Buffer.from(associated, "utf8"));
		decipher.setAuthTag(sealed.subarray(sealed.byteLength - 16));
		const plaintext = Buffer.concat([
			decipher.update(sealed.subarray(25, sealed.byteLength - 16)),
			decipher.final(),
		]);
		const length = plaintext.readUIntBE(0, lengthBytes);
		return plaintext.toString("utf16le", lengthBytes, lengthBytes + length * 2);
	} catch {
		return undefined;
	}
}

/** A reference sealer with a fixed nonce: a deterministic bound vector. */
function referenceSeal(position: string, kind: Kind, associated: string): string {
	const { label, lengthBytes, units } = KINDS[kind];
	const nonce = Buffer.alloc(24).map((_, index) => index * 7 + 3);
	const plaintext = Buffer.alloc(lengthBytes + units * 2);
	plaintext.writeUIntBE(position.length, 0, lengthBytes);
	plaintext.write(position, lengthBytes, "utf16le");
	const subkey = createHmac("sha256", cursorKey(goldenKey, label))
		.update(nonce.subarray(0, 12))
		.digest();
	const cipher = createCipheriv("aes-256-gcm", subkey, nonce.subarray(12), { authTagLength: 16 });
	cipher.setAAD(Buffer.from(associated, "utf8"));
	const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
	return Buffer.concat([Buffer.of(1), nonce, ciphertext, cipher.getAuthTag()]).toString(
		"base64url",
	);
}

const policy = definePolicy({
	resources: { document: { actions: ["read", "inspect", "manage"] } },
	roles: {
		document_owner: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:*" }],
		},
		document_viewer: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
	},
});

interface Evidence {
	deploymentId: string;
	restoreEpoch: string;
	tenantCounter: string;
	readonly generations: Map<string, string>;
	readonly ineligible: Set<string>;
	release: (() => unknown) | undefined;
	mintActor: boolean;
	mintPage: boolean;
	/** Bind the page scope of this subject instead of the page's own. */
	pageSubject: ResourceRef | undefined;
	onBegin: ((invocation: MembershipInvocation) => unknown) | undefined;
	pages: number;
	/** The actor of the latest invocation, whose scope an audit page is read under. */
	actor: ResourceRef | undefined;
	/** Bind the audit page's scope and incarnation as a backend would; on by default. */
	bindAudit: boolean;
	/** Override the incarnation the audit page is bound to. */
	auditIncarnation: string | undefined;
	releaseCalls: number;
}

type Mint = (subject: ResourceRef) => MembershipScope;

/**
 * A static Sharing instance over a memory adapter, registered and attached as a membership kit
 * would: the dispatch mints the actor's verified scope, and every strict page binds the verified
 * scope of its subject (or the runner override's).
 */
function boundSharing(
	options: {
		readonly key?: Uint8Array | readonly Uint8Array[];
		readonly attach?: boolean;
		readonly runner?: (
			memory: MemorySharingAdapter,
			mint: Mint,
			evidence: Evidence,
		) => NonNullable<SharingAdapter["runConsistentPage"]>;
	} = {},
) {
	const memory = createMemorySharingAdapter();
	for (const id of ["doc-1", "doc-2", "doc-3"])
		memory.seed({
			tenantId,
			resourceId: id,
			resource: trustedResource({ type: "document", id }),
			owner,
			memberships: [
				{ subject: alice, role: "viewer" },
				{ subject: bob, role: "viewer" },
			],
		});
	const evidence: Evidence = {
		deploymentId: "dep-1",
		restoreEpoch: "1",
		tenantCounter: "7",
		generations: new Map(),
		ineligible: new Set(),
		release: undefined,
		mintActor: true,
		mintPage: options.attach !== false,
		pageSubject: undefined,
		onBegin: undefined,
		pages: 0,
		actor: undefined,
		bindAudit: true,
		auditIncarnation: undefined,
		releaseCalls: 0,
	};
	const kitToken = bridge.createKitToken();
	const mint: Mint = (subject) =>
		bridge.verifiedScope(kitToken, {
			tenantId,
			subject: { type: subject.type, id: subject.id },
			deploymentId: evidence.deploymentId,
			restoreEpoch: evidence.restoreEpoch,
			tenantCounter: evidence.tenantCounter,
			generation: evidence.generations.get(subject.id) ?? "1",
			// Mandatory: the test's own veto when set, else one that counts and agrees.
			releaseCheck:
				(evidence.release as (() => boolean) | undefined) ??
				(() => {
					evidence.releaseCalls += 1;
					return true;
				}),
		});
	const run: NonNullable<SharingAdapter["runConsistentPage"]> = options.runner
		? options.runner(memory, mint, evidence)
		: (input, operation) => {
				evidence.pages += 1;
				return (memory.runConsistentPage as NonNullable<SharingAdapter["runConsistentPage"]>)(
					input,
					async (page) => {
						if (evidence.mintPage)
							bridge.bindPageScope(page, mint(evidence.pageSubject ?? input.subject));
						return operation(page);
					},
				);
			};
	const adapter: SharingAdapter = {
		...memory,
		runConsistentPage: run,
		async listAuditEvents(input) {
			const listed = await memory.listAuditEvents(input);
			// As a backend would: the page is bound to the actor's verified scope and incarnation.
			if (listed !== undefined && evidence.bindAudit && evidence.actor && options.attach !== false)
				bridge.bindAuditScope(
					listed,
					mint(evidence.actor),
					evidence.auditIncarnation ?? (input.incarnationId as string),
				);
			return listed;
		},
	};
	const executor = Object.freeze({});
	const backendContext = Object.freeze({});
	const pageIdentity = Object.freeze({});
	const eligibility: MembershipFence = async () => undefined;
	if (options.attach !== false) {
		const handle = bridge.registerAdapter(adapter, {
			protocol: MEMBERSHIP_BRIDGE_PROTOCOL,
			dialect: "sqlite",
			executor,
			context: backendContext,
			pageIdentity,
			capabilities: [...MEMBERSHIP_BRIDGE_CAPABILITIES],
			eligibility,
		});
		adapter.applyMutation = async (input) => {
			await handle.verify({}, "write");
			return memory.applyMutation(input);
		};
	}
	const identity = staticPageIdentity({
		async resolvePrincipal(input: {
			readonly tenantId: string;
			readonly subject: ResourceRef;
		}): Promise<TenantPrincipal> {
			return Object.freeze({
				eligible: !evidence.ineligible.has(input.subject.id),
				subject: Object.freeze({ type: input.subject.type, id: input.subject.id }),
				tenantScope: Object.freeze({ type: "tenant", id: input.tenantId }),
				assignments: Object.freeze([]),
			});
		},
		async matchesInvitationRecipient() {
			return false;
		},
	});
	const definition = defineSharing({
		policy,
		resources: {
			document: {
				memberRoles: { viewer: "document_viewer" },
				ownershipRole: "document_owner",
				actions: { read: "document:read" },
				management: {
					members: "document:manage",
					invitations: "document:manage",
					ownership: "document:manage",
					inspect: "document:inspect",
				},
				adapter,
			},
		},
	});
	const sharing = createSharing({
		definition,
		identity,
		invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		listingCursorKey: (options.key ?? goldenKey) as Uint8Array,
	});
	if (options.attach !== false) {
		bridge.attachAdapter(adapter, {
			protocol: MEMBERSHIP_BRIDGE_PROTOCOL,
			dialect: "sqlite",
			executor,
			context: backendContext,
			pageIdentity,
			identity,
			fence: eligibility,
			kitToken,
			dispatch: {
				async begin(invocation, request) {
					evidence.actor = request.actor;
					if (evidence.mintActor) mint(request.actor);
					await evidence.onBegin?.(invocation);
				},
			},
		});
		bridge.attachSharingRuntime(sharing, { kitToken, identity });
	}
	const tenant = (actor: ResourceRef) => sharing.forTenant({ tenantId, actor });
	/** Run `fn` inside one live bound invocation of `actor`; its result or failure is returned. */
	async function probe<T>(fn: (invocation: MembershipInvocation) => T, actor: ResourceRef = alice) {
		let out: { value: Awaited<T> } | undefined;
		evidence.onBegin = async (invocation) => {
			out = { value: await fn(invocation) };
		};
		try {
			await tenant(actor).permissions({ resource: doc1 });
		} finally {
			evidence.onBegin = undefined;
		}
		return (out as { value: Awaited<T> }).value;
	}
	return { memory, adapter, sharing, evidence, kitToken, mint, tenant, probe };
}

async function rejectsInvalidCursor(promise: Promise<unknown>): Promise<void> {
	await expect(promise).rejects.toBeInstanceOf(InvalidCursorError);
}

async function unavailable(promise: Promise<unknown>, reason: string): Promise<void> {
	await expect(promise).rejects.toBeInstanceOf(AccessListingUnavailableError);
	await expect(promise).rejects.toMatchObject({ reason });
}

function code(error: unknown): string | undefined {
	return error instanceof MembershipBridgeError ? error.code : undefined;
}

function thrown(fn: () => unknown): unknown {
	try {
		fn();
	} catch (error) {
		return error;
	}
	return undefined;
}

const readListing = { type: "document", action: "read" } as const;
/** Alice's listing scope through the API, whose permission is the configured `document:read`. */
const apiListingAad = JSON.stringify([
	"rolebook/sharing/listing-cursor/v1",
	1,
	"t1",
	"user",
	"alice",
	"document",
	"read",
	"document:read",
]);

describe("organization cursors keep their exact associated data", () => {
	test("golden cursors sealed before the bridge open under [L,1,...S] and only under it", () => {
		const sealers = createCursorSealers(goldenKey);
		const sealerOf = {
			accessible: sealers.listing,
			access: sealers.access,
			subjectAccess: sealers.subjectAccess,
			audit: sealers.audit,
		};
		for (const kind of Object.keys(KINDS) as Kind[]) {
			const token = GOLDEN[kind];
			expect(referenceOpen(token, kind, aad(kind))).toBe(KINDS[kind].position);
			expect(referenceOpen(token, kind, aad(kind, [MEMBERSHIP_CURSOR_DOMAIN]))).toBeUndefined();
			expect(sealerOf[kind].unseal(token, scopes[kind] as never)).toBe(KINDS[kind].position);
			sealerOf[kind].precheck(token);
			// A fresh organization seal still uses exactly the legacy bytes.
			const fresh = sealerOf[kind].seal(KINDS[kind].position, scopes[kind] as never);
			expect(fresh.length).toBe(token.length);
			expect(referenceOpen(fresh, kind, aad(kind))).toBe(KINDS[kind].position);
		}
	});

	test("an unattached Sharing instance opens a golden cursor through the public API", async () => {
		const { tenant, evidence } = boundSharing({ attach: false });
		const page = await tenant(alice).listAccessible({
			...readListing,
			limit: 1,
			cursor: referenceSeal("doc-1", "accessible", apiListingAad),
		});
		expect(page.resources.map((resource) => resource.resource.id)).toEqual(["doc-2"]);
		expect(evidence.pages).toBe(1);
	});
});

describe("bound associated data appends the exact verified tail", () => {
	const tails = {
		accessible: [MEMBERSHIP_CURSOR_DOMAIN, "dep-1", "1", "7", "3"],
		access: [MEMBERSHIP_CURSOR_DOMAIN, "dep-1", "1", "7", "3"],
		subjectAccess: [MEMBERSHIP_CURSOR_DOMAIN, "dep-1", "1", "7", "3", "5"],
		audit: [MEMBERSHIP_CURSOR_DOMAIN, "dep-1", "1", "7", "3", "inc-1"],
	} as const;

	test("golden bound vectors: the literal AAD of every kind", () => {
		expect(aad("accessible", tails.accessible)).toBe(
			'["rolebook/sharing/listing-cursor/v1",1,"t1","user","alice","document","read","document.read","rolebook/sharing/membership-cursor/v1","dep-1","1","7","3"]',
		);
		expect(aad("access", tails.access)).toBe(
			'["rolebook/sharing/access-cursor/v1",1,"t1","user","alice","document","listAccess","rolebook/sharing/membership-cursor/v1","dep-1","1","7","3"]',
		);
		expect(aad("subjectAccess", tails.subjectAccess)).toBe(
			'["rolebook/sharing/subject-access-cursor/v1",1,"t1","user","alice","user","bob","document","listSubjectAccess","rolebook/sharing/membership-cursor/v1","dep-1","1","7","3","5"]',
		);
		expect(aad("audit", tails.audit)).toBe(
			'["rolebook/sharing/audit-cursor/v1",1,"t1","user","alice","document","doc-1","audit","rolebook/sharing/membership-cursor/v1","dep-1","1","7","3","inc-1"]',
		);
	});

	test("every kind seals and opens under exactly that AAD, in both directions", async () => {
		const fixture = boundSharing();
		fixture.evidence.generations.set("alice", "3").set("bob", "5");
		const sealers = createCursorSealers(goldenKey);
		const bindings = (a: MembershipScope, q: MembershipScope) => ({
			accessible: cursorBinding("accessible", a),
			access: cursorBinding("access", a),
			subjectAccess: cursorBinding("subject-access", a, { target: q }),
			audit: cursorBinding("audit", a, { incarnationId: "inc-1" }),
		});
		const sealerOf = {
			accessible: sealers.listing,
			access: sealers.access,
			subjectAccess: sealers.subjectAccess,
			audit: sealers.audit,
		};
		const sealed = await fixture.probe(() => {
			const bound = bindings(fixture.mint(alice), fixture.mint(bob));
			const out: Record<string, string> = {};
			for (const kind of Object.keys(KINDS) as Kind[])
				out[kind] = sealerOf[kind].seal(KINDS[kind].position, scopes[kind] as never, bound[kind]);
			return out;
		});
		for (const kind of Object.keys(KINDS) as Kind[]) {
			const token = sealed[kind] as string;
			expect(token.length).toBe(GOLDEN[kind].length);
			expect(referenceOpen(token, kind, aad(kind, tails[kind]))).toBe(KINDS[kind].position);
			expect(referenceOpen(token, kind, aad(kind))).toBeUndefined();
			// Organization code paths never open a bound cursor.
			expect(() => sealerOf[kind].unseal(token, scopes[kind] as never)).toThrow(InvalidCursorError);
		}
		// A deterministic vector sealed by the reference opens in a later invocation's binding.
		const opened = await fixture.probe(() => {
			const bound = bindings(fixture.mint(alice), fixture.mint(bob));
			const out: Record<string, string> = {};
			for (const kind of Object.keys(KINDS) as Kind[])
				out[kind] = sealerOf[kind].unseal(
					referenceSeal(KINDS[kind].position, kind, aad(kind, tails[kind])),
					scopes[kind] as never,
					bound[kind],
				);
			return out;
		});
		for (const kind of Object.keys(KINDS) as Kind[])
			expect(opened[kind]).toBe(KINDS[kind].position);
	});

	test("generations beyond 2^53 and the int8 maximum are exact decimal text", async () => {
		const fixture = boundSharing();
		const above = "9007199254740993";
		const max = "9223372036854775807";
		fixture.evidence.generations.set("alice", above).set("bob", max);
		fixture.evidence.tenantCounter = max;
		const token = await fixture.probe(() =>
			createCursorSealers(goldenKey).subjectAccess.seal(
				"doc-17",
				scopes.subjectAccess,
				cursorBinding("subject-access", fixture.mint(alice), { target: fixture.mint(bob) }),
			),
		);
		const tail = [MEMBERSHIP_CURSOR_DOMAIN, "dep-1", "1", max];
		expect(referenceOpen(token, "subjectAccess", aad("subjectAccess", [...tail, above, max]))).toBe(
			"doc-17",
		);
		// The float neighbour of 2^53 + 1 is a different generation.
		expect(
			referenceOpen(
				token,
				"subjectAccess",
				aad("subjectAccess", [...tail, "9007199254740992", max]),
			),
		).toBeUndefined();
	});

	test("non-canonical, out-of-range or non-string counters and generations are refused", async () => {
		const fixture = boundSharing();
		const input = (overrides: Record<string, unknown>) => ({
			tenantId,
			subject: { type: "user", id: "zed" },
			deploymentId: "dep-1",
			restoreEpoch: "1",
			tenantCounter: "7",
			generation: "1",
			releaseCheck: () => true,
			...overrides,
		});
		const failures = await fixture.probe(() => {
			const out: unknown[] = [];
			for (const generation of [
				"0",
				"-1",
				"01",
				"+1",
				"1.0",
				"1e3",
				" 1",
				"1 ",
				"",
				"9223372036854775808",
				"99999999999999999999",
				1,
				1n,
				null,
			])
				out.push(
					thrown(() => bridge.verifiedScope(fixture.kitToken, input({ generation }) as never)),
				);
			for (const tenantCounter of ["00", "-0", "01", "9223372036854775808", 7, "seven"])
				out.push(
					thrown(() => bridge.verifiedScope(fixture.kitToken, input({ tenantCounter }) as never)),
				);
			for (const malformed of [
				input({ tenantId: "t2" }),
				input({ deploymentId: "" }),
				input({ restoreEpoch: 1 }),
				input({ subject: { type: "user" } }),
				input({ subject: { type: "user", id: "zed", extra: 1 } }),
				input({ extra: true }),
				input({ releaseCheck: "yes" }),
				// The release check is mandatory.
				input({ releaseCheck: undefined }),
				(() => {
					const { releaseCheck: _omitted, ...rest } = input({});
					return rest;
				})(),
				new Proxy(input({}), {}),
				null,
			])
				out.push(thrown(() => bridge.verifiedScope(fixture.kitToken, malformed as never)));
			return out;
		});
		expect(failures.map(code)).toEqual(failures.map(() => "EVIDENCE_MISSING"));
	});

	test("a zero tenant counter and generation 1 are canonical", async () => {
		const fixture = boundSharing();
		fixture.evidence.tenantCounter = "0";
		const token = await fixture.probe(() =>
			createCursorSealers(goldenKey).access.seal(
				"doc-17",
				scopes.access,
				cursorBinding("access", fixture.mint(alice)),
			),
		);
		expect(
			referenceOpen(
				token,
				"access",
				aad("access", [MEMBERSHIP_CURSOR_DOMAIN, "dep-1", "1", "0", "1"]),
			),
		).toBe("doc-17");
	});
});

describe("bound cursors fail closed", () => {
	test("inside a bound invocation, no binding neither seals nor opens; no legacy fallback", async () => {
		const fixture = boundSharing();
		const sealers = createCursorSealers(goldenKey);
		const outcome = await fixture.probe(() => ({
			seal: thrown(() => sealers.listing.seal("doc-17", scopes.accessible)),
			open: thrown(() => sealers.listing.unseal(GOLDEN.accessible, scopes.accessible)),
			// Unbindable formats never accept bound evidence.
			grant: thrown(() =>
				createGrantCursorSealer(goldenKey).seal(
					"doc-17",
					{ tenantId, subject: alice, includeInactive: false, audience: "a" } as never,
					cursorBinding("accessible", fixture.mint(alice)),
				),
			),
			ownerInventory: thrown(() =>
				createOwnerCursorSealer(goldenKey).seal(
					"doc-17",
					scopes.access,
					cursorBinding("access", fixture.mint(alice)),
				),
			),
			readmission: thrown(() => sealers.readmission.seal("x", "binding")),
			// Another kind's, another actor's or a forged binding is not evidence.
			wrongKind: thrown(() =>
				sealers.listing.seal(
					"doc-17",
					scopes.accessible,
					cursorBinding("access", fixture.mint(alice)),
				),
			),
			wrongActor: thrown(() =>
				sealers.access.seal(
					"doc-17",
					{ ...scopes.access, subject: bob },
					cursorBinding("access", fixture.mint(alice)),
				),
			),
			wrongTarget: thrown(() =>
				sealers.subjectAccess.seal(
					"doc-17",
					{ ...scopes.subjectAccess, subject: carol },
					cursorBinding("subject-access", fixture.mint(alice), { target: fixture.mint(bob) }),
				),
			),
			forged: thrown(() =>
				sealers.access.seal("doc-17", scopes.access, Object.freeze(Object.create(null)) as never),
			),
			forgedOpen: thrown(() =>
				sealers.access.unseal(GOLDEN.access, scopes.access, Object.freeze({}) as never),
			),
		}));
		expect(code(outcome.seal)).toBe("EVIDENCE_MISSING");
		expect(outcome.open).toBeInstanceOf(InvalidCursorError);
		for (const failure of [
			outcome.grant,
			outcome.ownerInventory,
			outcome.readmission,
			outcome.wrongKind,
			outcome.wrongActor,
			outcome.wrongTarget,
			outcome.forged,
		])
			expect(code(failure)).toBe("EVIDENCE_MISSING");
		expect(outcome.forgedOpen).toBeInstanceOf(InvalidCursorError);
	});

	test("a binding needs exactly its kind's evidence", async () => {
		const fixture = boundSharing();
		const failures = await fixture.probe(() => {
			const a = fixture.mint(alice);
			const q = fixture.mint(bob);
			return [
				thrown(() => cursorBinding("subject-access", a)),
				thrown(() => cursorBinding("accessible", a, { target: q })),
				thrown(() => cursorBinding("audit", a)),
				thrown(() => cursorBinding("audit", a, { incarnationId: "" })),
				thrown(() => cursorBinding("access", a, { incarnationId: "inc-1" })),
				thrown(() => cursorBinding("access", Object.freeze({}) as never)),
			];
		});
		expect(failures.map(code)).toEqual(failures.map(() => "EVIDENCE_MISSING"));
		// A scope outlives its invocation only as dead evidence.
		const stale = await fixture.probe(() => fixture.mint(alice));
		expect(code(thrown(() => cursorBinding("access", stale)))).toBe("EVIDENCE_MISSING");
	});

	test("an audit cursor is bound to the live resource incarnation", async () => {
		const fixture = boundSharing();
		const sealers = createCursorSealers(goldenKey);
		const outcome = await fixture.probe(() => {
			const a = fixture.mint(alice);
			const token = sealers.audit.seal(
				"evt-1",
				scopes.audit,
				cursorBinding("audit", a, { incarnationId: "inc-1" }),
			);
			return {
				same: sealers.audit.unseal(
					token,
					scopes.audit,
					cursorBinding("audit", a, { incarnationId: "inc-1" }),
				),
				other: thrown(() =>
					sealers.audit.unseal(
						token,
						scopes.audit,
						cursorBinding("audit", a, { incarnationId: "inc-2" }),
					),
				),
			};
		});
		expect(outcome.same).toBe("evt-1");
		expect(outcome.other).toBeInstanceOf(InvalidCursorError);
	});

	test("malformed cursors are refused structurally before any page or evidence read", async () => {
		const fixture = boundSharing();
		const first = await fixture.tenant(alice).listAccessible({ ...readListing, limit: 1 });
		const valid = first.nextCursor as string;
		const bytes = Buffer.from(valid, "base64url");
		const version = Buffer.from(bytes);
		version[0] = 0;
		// 298 bytes end in one byte over two characters: the last one carries 4 zero padding bits.
		const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
		const padded = alphabet[alphabet.indexOf(valid.at(-1) as string) ^ 1] as string;
		const malformed: unknown[] = [
			123,
			"",
			"!!!",
			"A".repeat(513),
			valid.slice(0, -4),
			`${valid}AAAA`,
			version.toString("base64url"),
			// The same bytes with non-zero padding bits: not the canonical spelling.
			`${valid.slice(0, -1)}${padded}`,
		];
		let begins = 0;
		fixture.evidence.onBegin = () => begins++;
		for (const cursor of malformed) {
			const before = fixture.evidence.pages;
			await rejectsInvalidCursor(
				fixture.tenant(alice).listAccessible({ ...readListing, limit: 1, cursor } as never),
			);
			await rejectsInvalidCursor(
				fixture.tenant(alice).listAccess({ type: "document", limit: 1, cursor } as never),
			);
			await rejectsInvalidCursor(
				fixture.tenant(owner).auditHistory({ resource: doc1, limit: 1, cursor } as never),
			);
			await rejectsInvalidCursor(
				(
					fixture.tenant(owner).listSubjectAccess as NonNullable<
						ReturnType<typeof fixture.tenant>["listSubjectAccess"]
					>
				)({ subject: alice, type: "document", limit: 1, cursor } as never),
			);
			expect(fixture.evidence.pages).toBe(before);
			expect(begins).toBe(0);
		}
	});

	test("a legacy cursor never opens on a bound runtime, nor a bound cursor on an unbound one", async () => {
		const fixture = boundSharing();
		const legacy = referenceSeal("doc-1", "accessible", apiListingAad);
		await rejectsInvalidCursor(
			fixture.tenant(alice).listAccessible({ ...readListing, limit: 1, cursor: legacy }),
		);
		const page = await fixture.tenant(alice).listAccessible({ ...readListing, limit: 1 });
		const unbound = boundSharing({ attach: false });
		await rejectsInvalidCursor(
			unbound
				.tenant(alice)
				.listAccessible({ ...readListing, limit: 1, cursor: page.nextCursor as string }),
		);
	});
});

describe("bound paging under the verified scope", () => {
	test("listAccessible and listAccess page, and any generation or deployment drift refuses", async () => {
		const fixture = boundSharing();
		const { evidence } = fixture;
		evidence.generations.set("alice", "3");
		const list = (cursor?: string) =>
			fixture
				.tenant(alice)
				.listAccessible({ ...readListing, limit: 1, ...(cursor ? { cursor } : {}) });
		const first = await list();
		const second = await list(first.nextCursor);
		expect(
			[...first.resources, ...second.resources].map((resource) => resource.resource.id),
		).toEqual(["doc-1", "doc-2"]);
		const access = await fixture.tenant(alice).listAccess({ type: "document", limit: 1 });
		expect(
			(
				await fixture
					.tenant(alice)
					.listAccess({ type: "document", limit: 1, cursor: access.nextCursor as string })
			).resources.map((entry) => entry.resource.id),
		).toEqual(["doc-2"]);
		const drifts: Array<() => void> = [
			() => evidence.generations.set("alice", "4"),
			() => {
				evidence.deploymentId = "dep-2";
			},
			() => {
				evidence.restoreEpoch = "2";
			},
			() => {
				evidence.tenantCounter = "8";
			},
		];
		for (const drift of drifts) {
			drift();
			await rejectsInvalidCursor(list(first.nextCursor));
			await rejectsInvalidCursor(
				fixture
					.tenant(alice)
					.listAccess({ type: "document", limit: 1, cursor: access.nextCursor as string }),
			);
			evidence.generations.set("alice", "3");
			evidence.deploymentId = "dep-1";
			evidence.restoreEpoch = "1";
			evidence.tenantCounter = "7";
			expect((await list(first.nextCursor)).resources.length).toBe(1);
		}
	});

	test("rotation: a later key list opens a bound cursor while it keeps the sealing key", async () => {
		const sealer = boundSharing({ key: goldenKey });
		const page = await sealer.tenant(alice).listAccessible({ ...readListing, limit: 1 });
		const rotated = boundSharing({ key: [otherKey, goldenKey] });
		expect(
			(
				await rotated
					.tenant(alice)
					.listAccessible({ ...readListing, limit: 1, cursor: page.nextCursor as string })
			).resources.map((resource) => resource.resource.id),
		).toEqual(["doc-2"]);
		const dropped = boundSharing({ key: otherKey });
		await rejectsInvalidCursor(
			dropped
				.tenant(alice)
				.listAccessible({ ...readListing, limit: 1, cursor: page.nextCursor as string }),
		);
	});

	test("listSubjectAccess binds both generations: drift or an A/Q swap refuses", async () => {
		const fixture = boundSharing();
		const { evidence } = fixture;
		evidence.generations.set("owner", "3").set("alice", "5");
		const listSubjectAccess = fixture.tenant(owner).listSubjectAccess as NonNullable<
			ReturnType<typeof fixture.tenant>["listSubjectAccess"]
		>;
		const list = (cursor?: string) =>
			listSubjectAccess({
				subject: alice,
				type: "document",
				limit: 1,
				...(cursor ? { cursor } : {}),
			});
		const first = await list();
		expect(first.subjectEligible).toBe(true);
		const second = await list(first.nextCursor);
		expect([...first.items, ...second.items].map((item) => item.resource.id)).toEqual([
			"doc-1",
			"doc-2",
		]);
		// The outer cursor opens only under [gA, gQ] in that order.
		evidence.generations.set("owner", "5").set("alice", "3");
		await rejectsInvalidCursor(list(first.nextCursor));
		evidence.generations.set("owner", "3").set("alice", "6");
		await rejectsInvalidCursor(list(first.nextCursor));
		evidence.generations.set("owner", "4").set("alice", "5");
		await rejectsInvalidCursor(list(first.nextCursor));
		evidence.generations.set("owner", "3").set("alice", "5");
		expect((await list(first.nextCursor)).items.length).toBe(1);
		// The last page is exhausted and carries no cursor.
		const rest = await listSubjectAccess({ subject: alice, type: "document", limit: 10 });
		expect(rest.items.length).toBe(3);
		expect(rest.exhausted).toBe(true);
		expect(rest.nextCursor).toBeUndefined();
		// An ineligible subject at the continuation preflight: nothing of it is scanned.
		evidence.ineligible.add("alice");
		const before = evidence.pages;
		expect(await list(first.nextCursor)).toEqual({
			subject: alice,
			items: [],
			exhausted: true,
			subjectEligible: false,
		});
		expect(evidence.pages - before).toBe(3);
		// Losing the inspector during the subject probe must hide even the negative answer.
		let releases = 0;
		evidence.release = () => {
			if (++releases === 1) evidence.ineligible.add("owner");
			return true;
		};
		await unavailable(list(first.nextCursor), "changed");
		evidence.ineligible.delete("alice");
		// An ineligible inspector learns nothing, not even the subject's eligibility.
		evidence.ineligible.add("owner");
		expect(await list(first.nextCursor)).toEqual({ subject: alice, items: [], exhausted: true });
	});

	test("the identity-only subject preflight refuses an unknown resource type", () => {
		const fixture = boundSharing();
		const runtime = getStaticTransactionRuntime(fixture.sharing);
		expect(() =>
			listAccessScope(
				(runtime as NonNullable<typeof runtime>).access,
				{ tenantId, actor: alice },
				"folder",
			),
		).toThrow(AccessibleListingError);
	});

	test("listSubjectAccess refuses an eligible inspector without page evidence", async () => {
		const fixture = boundSharing();
		fixture.evidence.pageSubject = carol;
		const listSubjectAccess = fixture.tenant(owner).listSubjectAccess as NonNullable<
			ReturnType<typeof fixture.tenant>["listSubjectAccess"]
		>;
		await unavailable(
			listSubjectAccess({ subject: alice, type: "document", limit: 1 }),
			"identity_evidence_missing",
		);
	});

	test("auditHistory pages under the actor scope and the live incarnation", async () => {
		const fixture = boundSharing();
		fixture.evidence.generations.set("owner", "9");
		// Two more events on doc-1, so the history has pages.
		for (const subject of [carol, { type: "user", id: "dave" }])
			expect(
				await fixture.tenant(owner).execute({
					kind: "grantRole",
					resource: doc1,
					subject,
					role: "viewer",
					idempotencyKey: `grant-${subject.id}`,
				}),
			).toMatchObject({ ok: true });
		const history = (cursor?: string) =>
			fixture
				.tenant(owner)
				.auditHistory({ resource: doc1, limit: 1, ...(cursor ? { cursor } : {}) });
		const first = await history();
		if (!first.ok) throw new Error("the owner inspects");
		const cursor = first.page.nextCursor as string;
		const incarnation = (
			await fixture.memory.readAccess({ tenantId, resourceId: "doc-1" } as never)
		)?.incarnationId as string;
		expect(
			referenceOpen(
				cursor,
				"audit",
				JSON.stringify([
					"rolebook/sharing/audit-cursor/v1",
					1,
					"t1",
					"user",
					"owner",
					"document",
					"doc-1",
					"audit",
					MEMBERSHIP_CURSOR_DOMAIN,
					"dep-1",
					"1",
					"7",
					"9",
					incarnation,
				]),
			),
		).toBeString();
		const second = await history(cursor);
		expect(second.ok).toBe(true);
		fixture.evidence.generations.set("owner", "10");
		await rejectsInvalidCursor(history(cursor));
		// Without the actor's verified scope the bound route fails closed.
		fixture.evidence.mintActor = false;
		const missing = await history().catch((error: unknown) => error);
		expect(code(missing)).toBe("EVIDENCE_MISSING");
		fixture.evidence.mintActor = true;
		// An actor who may not inspect, or an unknown resource, is the uniform denial.
		expect(await fixture.tenant(alice).auditHistory({ resource: doc1, limit: 1 })).toMatchObject({
			ok: false,
		});
		expect(
			await fixture
				.tenant(owner)
				.auditHistory({ resource: { type: "document", id: "missing" }, limit: 1 }),
		).toMatchObject({ ok: false });
	});
});

describe("strict bound pages", () => {
	test("an eligible actor needs its own page scope; an ineligible one gets an empty page", async () => {
		const fixture = boundSharing();
		fixture.evidence.mintPage = false;
		await unavailable(
			fixture.tenant(alice).listAccessible({ ...readListing, limit: 1 }),
			"identity_evidence_missing",
		);
		fixture.evidence.mintPage = true;
		fixture.evidence.pageSubject = bob;
		await unavailable(
			fixture.tenant(alice).listAccessible({ ...readListing, limit: 1 }),
			"identity_evidence_missing",
		);
		fixture.evidence.pageSubject = undefined;
		fixture.evidence.ineligible.add("carol");
		expect(await fixture.tenant(carol).listAccessible({ ...readListing, limit: 1 })).toMatchObject({
			resources: [],
			exhausted: true,
		});
	});

	test("a pin that changes inside one invocation is terminal: changed", async () => {
		const fixture = boundSharing();
		fixture.evidence.generations.set("alice", "3");
		fixture.evidence.onBegin = () => {
			fixture.evidence.generations.set("alice", "4");
		};
		await unavailable(
			fixture.tenant(alice).listAccessible({ ...readListing, limit: 1 }),
			"changed",
		);
	});

	test("the release check is veto-only: it sees nothing, and anything but true discards", async () => {
		const fixture = boundSharing();
		const calls: Array<{ readonly self: unknown; readonly args: number }> = [];
		fixture.evidence.release = async function (this: unknown, ...args: unknown[]) {
			calls.push({ self: this, args: args.length });
			return true;
		};
		const page = await fixture.tenant(alice).listAccessible({ ...readListing, limit: 2 });
		expect(page.resources.length).toBe(2);
		expect(calls).toEqual([{ self: undefined, args: 0 }]);
		for (const veto of [
			() => false,
			() => "true",
			() => 1,
			async () => undefined,
			() => {
				throw new Error("release unavailable");
			},
		]) {
			const before = fixture.evidence.pages;
			fixture.evidence.release = veto;
			await unavailable(
				fixture.tenant(alice).listAccessible({ ...readListing, limit: 2 }),
				"changed",
			);
			expect(fixture.evidence.pages - before).toBe(1);
		}
	});

	test("a backend page runner binds the verified scope its snapshot returned", async () => {
		const runner =
			(scopeSubject: (subject: ResourceRef) => ResourceRef | undefined) =>
			(_memory: MemorySharingAdapter, mint: Mint, evidence: Evidence) => {
				const backend: PageBackend = {
					microsecondInstants: false,
					prepare: () => ({ identityInSnapshot: true }),
					open: (input) => ({
						async begin() {
							evidence.pages += 1;
							const subject = scopeSubject(input.subject);
							return {
								evaluatedAt: new Date().toISOString(),
								identity: {
									kind: "capture" as const,
									snapshot: {
										principal: Object.freeze({
											eligible: !evidence.ineligible.has(input.subject.id),
											subject: input.subject,
											tenantScope: Object.freeze({ type: "tenant", id: tenantId }),
											assignments: Object.freeze([]),
										}),
										expiryDependencies: [],
									},
								},
								...(subject === undefined ? {} : { boundScope: mint(subject) }),
							};
						},
						listCandidates: async () => ({ candidates: [], exhausted: true }),
						hydrate: async () => [],
						seal: async () => "sealed" as const,
						commit: async () => undefined,
						abort: () => undefined,
						settled: Promise.resolve(),
					}),
				};
				return createConsistentPageRunner(backend);
			};
		const own = boundSharing({ runner: runner((subject) => subject) });
		expect(await own.tenant(alice).listAccessible({ ...readListing, limit: 1 })).toMatchObject({
			resources: [],
			exhausted: true,
		});
		const foreign = boundSharing({ runner: runner(() => bob) });
		await unavailable(
			foreign.tenant(alice).listAccessible({ ...readListing, limit: 1 }),
			"identity_evidence_missing",
		);
		const none = boundSharing({ runner: runner(() => undefined) });
		await unavailable(
			none.tenant(alice).listAccessible({ ...readListing, limit: 1 }),
			"identity_evidence_missing",
		);
		// An ineligible actor's scope is never bound.
		none.evidence.ineligible.add("alice");
		expect(await none.tenant(alice).listAccessible({ ...readListing, limit: 1 })).toMatchObject({
			resources: [],
		});
	});
});

describe("page evidence across release and continuations", () => {
	test("audit requires evidence for the exact page and incarnation, including a veto on denial", async () => {
		const f = boundSharing();
		const history = () => f.tenant(owner).auditHistory({ resource: doc1, limit: 1 });
		f.evidence.bindAudit = false;
		await expect(history()).rejects.toMatchObject({ code: "EVIDENCE_MISSING" });
		f.evidence.bindAudit = true;
		f.evidence.auditIncarnation = "other";
		await expect(history()).rejects.toMatchObject({ code: "EVIDENCE_MISSING" });
		f.evidence.auditIncarnation = undefined;
		let calls = 0;
		f.evidence.release = () => {
			calls++;
			return false;
		};
		await unavailable(history(), "changed");
		expect(calls).toBe(1);
		f.adapter.listAuditEvents = async () => undefined;
		await unavailable(history(), "changed");
		expect(calls).toBe(2);
		f.evidence.release = () => true;
		expect(await history()).toEqual({ ok: false, code: "NOT_FOUND_OR_DENIED" });
	});

	test("a stale outer cursor never scans inspector or target candidates", async () => {
		let scans = 0;
		const f = boundSharing({
			runner: (memory, mint) => (input, operation) => {
				const run = memory.runConsistentPage;
				if (!run) throw new Error("expected page runner");
				return run(input, async (page) => {
					const observed: typeof page = {
						...page,
						listCandidates: (query) => {
							scans++;
							return page.listCandidates(query);
						},
					};
					bridge.bindPageScope(observed, mint(input.subject));
					return operation(observed);
				});
			},
		});
		const list = f.tenant(owner).listSubjectAccess;
		if (!list) throw new Error("expected subject listing");
		const request = { subject: alice, type: "document", limit: 1 };
		const first = await list(request);
		if (!first.nextCursor) throw new Error("expected continuation");
		expect(scans).toBeGreaterThan(0);
		scans = 0;
		f.evidence.generations.set(alice.id, "2");
		await rejectsInvalidCursor(list({ ...request, cursor: first.nextCursor }));
		expect(scans).toBe(0);
	});

	test("a later loss of either membership discards earlier inspected items", async () => {
		for (const change of [
			"target pass",
			"target recheck",
			"inspector recheck",
			"inspection",
			"wrong scope",
		]) {
			const f = boundSharing();
			await f.probe(async () => {
				const inspector = f.mint(owner);
				const target = f.mint(alice);
				let passes = 0;
				const reads: SubjectAccessReads = {
					async preflight(context) {
						const self = context.actor.id === owner.id;
						if (passes > 0 && change === (self ? "inspector recheck" : "target recheck"))
							return { eligible: false };
						return { eligible: true, scope: self ? inspector : target };
					},
					async list() {
						passes++;
						if (passes > 1) return { eligible: false, page: { resources: [], exhausted: true } };
						return {
							eligible: true,
							scope: change === "wrong scope" ? inspector : target,
							page: {
								resources: [
									{ resource: doc1, sharingRevision: "1", allowed: { read: true }, decisions: {} },
								],
								nextCursor: "inner",
								exhausted: false,
							},
						};
					},
					async describe() {
						if (change === "inspection") return { ok: false, code: "NOT_TENANT_MEMBER" };
						return {
							ok: true,
							code: "DESCRIBED",
							access: {
								resource: doc1,
								sharingRevision: "1",
								owner: { subject: alice, createdAt: new Date(0), createdBy: owner },
								members: [],
							},
						};
					},
				};
				await unavailable(
					listSubjectAccess(
						reads,
						createCursorSealers(goldenKey),
						{ tenantId, actor: owner },
						{ type: "document", subject: alice, limit: 2 },
					),
					"changed",
				);
				expect(passes).toBe(change === "target pass" ? 2 : 1);
			}, owner);
		}
	});
});
