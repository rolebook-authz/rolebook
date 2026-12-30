/**
 * `policies.previewImpact` and `policies.previewCustomRoles` of a versioned instance. A preview
 * decides nothing a caller acts on and writes nothing: it pins one active generation (with the
 * tenant's entry, for an impact preview) and compares it with a stored candidate. It reads the
 * session only through `ImpactPreviewSessionAccess`; the session keeps every pointer, cache and
 * epoch.
 */
import type { ResourceRef, RolebookPolicy } from "@rolebook/core";
import {
	bindPrincipal,
	flatDecisionRefused,
	principalFor,
	qualifySnapshotPrincipal,
	readState,
	enterDecisionRead,
	requestingPrincipals,
	resourceConfiguration,
	type SharingAccess,
} from "./access.js";
import { ownDataRecord, parseRecipientSubject, validOpaqueId } from "./commands.js";
import {
	type CustomRoleStatus,
	type CustomRoleView,
	classifyCustomRoles,
	customRolePermissionChanges,
} from "./custom-roles.js";
import { PolicyUnavailableError } from "./errors.js";
import {
	attachInheritedEvidence,
	hierarchyReadRuntime,
	hierarchyReadEntry,
	inheritedEvidence,
} from "./hierarchy-runtime.js";
import { HierarchyUnavailableError } from "./hierarchy-structure.js";
import {
	type CustomRoleLabel,
	MAX_IMPACT_CANDIDATES_PER_SUBJECT,
	MAX_IMPACT_PAIRS,
	MAX_IMPACT_SUBJECTS,
	POLICY_DIGEST,
	type PolicyStore,
} from "./policy-store.js";
import type { SharingRuntimeView, SharingShared } from "./sharing.js";
import type {
	ResourceKey,
	SharingResourceConfiguration,
	SharingResourceConfigurations,
	TenantPrincipal,
} from "./types.js";
import { buildClassifiedTenantRuntime, type PreparedVersion } from "./versioned-runtime-build.js";
import {
	capturedDigest,
	capturedPage,
	digestOrThrow,
	type Generation,
	type LoadedVersion,
	Lru,
	type PinnedTenant,
	type TenantEntry,
	tenantEnvelope,
} from "./versioned-state.js";

const CANDIDATE_CACHE = 4;

/**
 * A candidate given as a policy document instead of a stored digest. It is validated against the
 * instance's definition exactly as `saveDraft` validates one, and compared in memory: nothing is
 * stored and no audit event is written.
 */
export interface PolicyCandidateDocument {
	readonly policy: RolebookPolicy;
}

/** The outcome of preparing a `PolicyCandidateDocument`. */
export type PreparedCandidate =
	| PreparedVersion
	| { readonly ok: false; readonly code: "POLICY_INVALID" | "DEFINITION_INCOMPATIBLE" };

export type ImpactInput = {
	/** A stored version's digest, or a document compared without being stored. */
	readonly candidate: string | PolicyCandidateDocument;
	readonly tenantId: string;
} & (
	| { readonly pairs: readonly { readonly subject: ResourceRef; readonly resource: ResourceKey }[] }
	| {
			readonly sample: {
				readonly subjects: readonly ResourceRef[];
				readonly resourceType: string;
				readonly perSubjectLimit: number;
			};
	  }
);

export interface ImpactChange {
	readonly subject: ResourceRef;
	readonly resource: ResourceKey;
	readonly label: string;
	readonly permission: string;
	readonly before: { readonly allowed: boolean; readonly code: string };
	readonly after: { readonly allowed: boolean; readonly code: string };
}

export type ImpactResult =
	| {
			readonly ok: true;
			readonly code: "PREVIEWED";
			readonly active: { readonly generation: string; readonly digest: string };
			readonly candidate: { readonly digest: string };
			readonly exhaustive: boolean;
			readonly changes: readonly ImpactChange[];
			readonly unevaluable: readonly {
				readonly subject: ResourceRef;
				readonly resource?: ResourceKey;
				readonly reason: "SUBJECT_INELIGIBLE" | "RESOURCE_NOT_FOUND";
			}[];
			readonly summary: {
				readonly pairsEvaluated: number;
				readonly grantsGained: number;
				readonly grantsLost: number;
				readonly subjectsGaining: number;
				readonly subjectsLosing: number;
			};
			readonly customRolesLosingAvailability: readonly CustomRoleLabel[];
	  }
	| {
			readonly ok: false;
			readonly code:
				| "PREVIEW_TOO_LARGE"
				| "INVALID_PREVIEW_INPUT"
				| "VERSION_NOT_FOUND"
				| "VERSION_CORRUPT"
				| "DEFINITION_INCOMPATIBLE"
				| "POLICY_INVALID";
	  };

export interface CustomRolePreviewInput {
	/** A stored version's digest, or a document compared without being stored. */
	readonly candidate: string | PolicyCandidateDocument;
	readonly limit: number;
	readonly cursor?: string;
}

export type CustomRolePreviewResult =
	| {
			readonly ok: true;
			readonly code: "PREVIEWED";
			readonly tenants: readonly {
				readonly tenantId: string;
				readonly roles: readonly {
					readonly resourceType: string;
					readonly name: CustomRoleLabel;
					readonly activeStatus: CustomRoleStatus;
					readonly candidateStatus: CustomRoleStatus;
					readonly permissionsAboveTemplate?: readonly string[];
					/** What the role's holders gain and lose under the candidate. */
					readonly permissions: {
						readonly gained: readonly string[];
						readonly lost: readonly string[];
					};
				}[];
			}[];
			readonly nextCursor?: string;
	  }
	| {
			readonly ok: false;
			readonly code:
				| "VERSION_NOT_FOUND"
				| "VERSION_CORRUPT"
				| "DEFINITION_INCOMPATIBLE"
				| "POLICY_INVALID";
	  };

/** What previews may read from their `VersionedSession`. Nothing here writes session state. */
export interface ImpactPreviewSessionAccess {
	readonly shared: SharingShared;
	readonly store: PolicyStore;
	/** Refresh the pointer when it is due, as every operation does first. */
	ensureFresh(): Promise<void>;
	/** The generation installed now. Callers take it once and keep it across their awaits. */
	active(): Generation;
	pinTenant(tenantId: string): Promise<PinnedTenant>;
	loadPrepared(digest: string): Promise<LoadedVersion>;
	/** Validate and prepare a candidate document in memory. Never stores it. */
	prepareCandidate(policy: unknown): PreparedCandidate;
}

interface CandidateBuilt {
	readonly runtime: SharingRuntimeView;
	readonly views: readonly CustomRoleView[];
}

type VersionFailure = Exclude<LoadedVersion, { readonly digest: string }>;

export class ImpactPreview {
	private readonly candidates = new Lru<CandidateBuilt>(CANDIDATE_CACHE);

	constructor(private readonly session: ImpactPreviewSessionAccess) {}

	async previewImpact(input: ImpactInput): Promise<ImpactResult> {
		const captured = captureImpact(input, this.session.active().resources);
		if (!captured.ok) return captured;
		const document = candidateDocument(captured.candidate);
		if (document === undefined) digestOrThrow(captured.candidate as string);
		const prepared =
			document === undefined ? undefined : this.session.prepareCandidate(document.policy);
		if (prepared !== undefined && !("digest" in prepared)) return prepared;
		const candidateDigest = prepared?.digest ?? (captured.candidate as string);
		await this.session.ensureFresh();
		// Everything after this await evaluates the pinned generation and tenant entry, even if
		// another generation is installed while the preview reads identity or resources.
		const { active, entry } = await this.session.pinTenant(captured.tenantId);
		const evaluatedActive = evaluatedPolicy(entry);
		const candidate = await this.candidateRuntime(
			candidateDigest,
			captured.tenantId,
			entry,
			prepared,
		);
		if ("ok" in candidate) return candidate;
		const previewNow = this.session.shared.clock.now().getTime();
		if (!Number.isFinite(previewNow)) throw new PolicyUnavailableError("CLOCK_FAULT");
		const context = Object.freeze({
			tenantId: captured.tenantId,
			actor: Object.freeze({ type: "rolebook", id: "preview" }),
		});
		const activeAccess = fixedClock(entry.runtime.access, previewNow);
		const candidateAccess = fixedClock(candidate.runtime.access, previewNow);
		// Each subject is resolved once, before any pair is evaluated.
		const pairs: {
			readonly subject: ResourceRef;
			readonly resource: ResourceKey;
			readonly principal?: TenantPrincipal;
		}[] = [];
		const unevaluable: {
			subject: ResourceRef;
			resource?: ResourceKey;
			reason: "SUBJECT_INELIGIBLE" | "RESOURCE_NOT_FOUND";
		}[] = [];
		const routedTypes = new Map<string, boolean>();
		const useDecisionEntry = async (type: string) => {
			const cached = routedTypes.get(type);
			if (cached !== undefined) return cached;
			const entry = hierarchyReadEntry(resourceConfiguration(active.resources, type)?.adapter);
			const refuseFlat = flatDecisionRefused(activeAccess, type);
			if (!entry && refuseFlat) throw new HierarchyUnavailableError("not_enrolled");
			// A refused flat route needs no preliminary probe: both the candidate scan and
			// the decision entry establish it before returning anything about resources.
			const routed =
				entry !== undefined &&
				(refuseFlat || !entry.previewEnrolled || (await entry.previewEnrolled(captured.tenantId)));
			routedTypes.set(type, routed);
			return routed;
		};
		if (captured.mode === "sample") {
			const configuration = resourceConfiguration(active.resources, captured.resourceType);
			if (!configuration)
				return Object.freeze({ ok: false as const, code: "INVALID_PREVIEW_INPUT" as const });
			const routed = await useDecisionEntry(captured.resourceType);
			const hierarchy = hierarchyReadRuntime(activeAccess);
			for (const subject of captured.subjects) {
				const principal = routed
					? undefined
					: await principalFor(activeAccess, context, subject, "actor");
				if (!routed && !principal) {
					unevaluable.push({ subject, reason: "SUBJECT_INELIGIBLE" });
					continue;
				}
				const page = await configuration.adapter.listCandidates({
					tenantId: captured.tenantId,
					principals: principal ? requestingPrincipals(principal) : [subject],
					...(hierarchyReadEntry(configuration.adapter) && hierarchy
						? { hierarchy, refuseFlat: flatDecisionRefused(activeAccess, captured.resourceType) }
						: {}),
					includeAllTenantResources: true,
					resourceIds: [],
					limit: captured.perSubjectLimit,
				});
				for (const item of page.candidates) {
					pairs.push({
						subject,
						resource: Object.freeze({ type: captured.resourceType, id: item.resourceId }),
						...(principal ? { principal } : {}),
					});
				}
			}
		} else {
			const principals = new Map<string, TenantPrincipal | undefined>();
			for (const pair of captured.pairs) {
				const key = `${pair.subject.type}\u0000${pair.subject.id}`;
				if (await useDecisionEntry(pair.resource.type)) continue;
				if (!principals.has(key)) {
					principals.set(key, await principalFor(activeAccess, context, pair.subject, "actor"));
				}
			}
			for (const pair of captured.pairs) {
				if (routedTypes.get(pair.resource.type)) {
					pairs.push(pair);
					continue;
				}
				const principal = principals.get(`${pair.subject.type}\u0000${pair.subject.id}`);
				if (!principal) {
					unevaluable.push({
						subject: pair.subject,
						resource: pair.resource,
						reason: "SUBJECT_INELIGIBLE",
					});
					continue;
				}
				pairs.push({ subject: pair.subject, resource: pair.resource, principal });
			}
		}
		const changes: ImpactChange[] = [];
		let evaluated = 0;
		const gaining = new Set<string>();
		const losing = new Set<string>();
		const seenState = new Map<
			string,
			{ principal?: TenantPrincipal | undefined; state: Awaited<ReturnType<typeof readState>> }
		>();
		for (const pair of pairs) {
			const principal = pair.principal;
			const configuration = resourceConfiguration(
				entry.runtime.access.resources,
				pair.resource.type,
			);
			const candidateConfiguration = resourceConfiguration(
				candidate.runtime.access.resources,
				pair.resource.type,
			);
			if (!configuration || !candidateConfiguration) continue;
			const stateKey = `${pair.subject.type}\u0000${pair.subject.id}\u0000${pair.resource.type}\u0000${pair.resource.id}`;
			let loaded = seenState.get(stateKey);
			if (!loaded) {
				if (principal) {
					const state = await readState(context, pair.resource, configuration, principal);
					loaded = {
						principal: state ? qualifySnapshotPrincipal(principal, state) : principal,
						state,
					};
				} else {
					const entered = await enterDecisionRead(
						activeAccess,
						{ ...context, actor: pair.subject },
						pair.resource,
						configuration,
					);
					loaded = { principal: entered?.principal, state: entered?.state };
				}
				seenState.set(stateKey, loaded);
			}
			if (!loaded.state || !loaded.principal) {
				unevaluable.push({
					subject: pair.subject,
					resource: pair.resource,
					reason: "RESOURCE_NOT_FOUND",
				});
				continue;
			}
			let candidateState = loaded.state;
			const evidence = inheritedEvidence(loaded.state);
			if (evidence) {
				const runtime = hierarchyReadRuntime(candidateAccess);
				if (!runtime) throw new PolicyUnavailableError("VERSION_INVALID");
				candidateState = attachInheritedEvidence(Object.freeze({ ...loaded.state }), {
					...evidence,
					runtime,
				});
			}
			evaluated += 1;
			for (const check of impactPermissions(configuration)) {
				const before = decisionOf(
					activeAccess,
					configuration,
					loaded.state,
					loaded.principal,
					check.permission,
				);
				const after = decisionOf(
					candidateAccess,
					candidateConfiguration,
					candidateState,
					loaded.principal,
					check.permission,
				);
				if (before.allowed === after.allowed) continue;
				changes.push(
					Object.freeze({
						subject: pair.subject,
						resource: pair.resource,
						label: check.label,
						permission: check.permission,
						before,
						after,
					}),
				);
				const subjectKey = `${pair.subject.type}\u0000${pair.subject.id}`;
				if (after.allowed) gaining.add(subjectKey);
				else losing.add(subjectKey);
			}
		}
		const losingRoles = entry.views
			.filter(
				(role) =>
					role.status === "available" &&
					!candidate.views.some(
						(other) =>
							other.resourceType === role.resourceType &&
							other.name === role.name &&
							other.status === "available",
					),
			)
			.map((role) => role.name)
			.sort();
		return Object.freeze({
			ok: true as const,
			code: "PREVIEWED" as const,
			active: evaluatedActive,
			candidate: Object.freeze({ digest: candidateDigest }),
			exhaustive: captured.mode === "pairs",
			changes: Object.freeze(changes),
			unevaluable: Object.freeze(unevaluable.map((item) => Object.freeze({ ...item }))),
			summary: Object.freeze({
				pairsEvaluated: evaluated,
				grantsGained: changes.filter((change) => change.after.allowed).length,
				grantsLost: changes.filter((change) => !change.after.allowed).length,
				subjectsGaining: gaining.size,
				subjectsLosing: losing.size,
			}),
			customRolesLosingAvailability: Object.freeze(losingRoles),
		});
	}

	/** Every tenant on the page is compared with the one generation installed after the refresh. */
	async previewCustomRoles(input: CustomRolePreviewInput): Promise<CustomRolePreviewResult> {
		const source = ownDataRecord(input);
		const document = candidateDocument(source?.candidate);
		const candidate = document === undefined ? capturedDigest(source?.candidate) : undefined;
		const pageInput = capturedPage(source);
		const inMemory =
			document === undefined ? undefined : this.session.prepareCandidate(document.policy);
		if (inMemory !== undefined && !("digest" in inMemory)) return inMemory;
		await this.session.ensureFresh();
		const active = this.session.active();
		const prepared = inMemory ?? (await this.session.loadPrepared(candidate as string));
		if (!("digest" in prepared)) return prepared;
		const page = await this.session.store.listTenantsWithCustomRoles(pageInput);
		const tenants = [];
		for (const tenantId of page.tenantIds) {
			const roles = await this.session.store.readTenantRoles({ tenantId });
			if (!tenantEnvelope(roles, tenantId))
				throw new PolicyUnavailableError("TENANT_ROLES_INVALID");
			const activeViews = classifyCustomRoles(
				active.policy,
				active.resources,
				roles,
				`${active.generation}:${active.digest};tenant-roles:${roles.revision}`,
			).views;
			const candidateViews = classifyCustomRoles(
				prepared.policy,
				prepared.resources,
				roles,
				`candidate:${prepared.digest};tenant-roles:${roles.revision}`,
			).views;
			const changed = [];
			for (const role of activeViews) {
				const other = candidateViews.find(
					(item) => item.resourceType === role.resourceType && item.name === role.name,
				);
				if (!other || other.status === role.status) continue;
				const permissions = other.permissionsAboveTemplate ?? role.permissionsAboveTemplate;
				changed.push(
					Object.freeze({
						resourceType: role.resourceType,
						name: role.name,
						activeStatus: role.status,
						candidateStatus: other.status,
						...(permissions === undefined ? {} : { permissionsAboveTemplate: permissions }),
						permissions: customRolePermissionChanges(role, other),
					}),
				);
			}
			if (changed.length > 0)
				tenants.push(Object.freeze({ tenantId, roles: Object.freeze(changed) }));
		}
		return Object.freeze({
			ok: true as const,
			code: "PREVIEWED" as const,
			tenants: Object.freeze(tenants),
			...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
		});
	}

	/**
	 * The candidate built over the pinned tenant's roles and fenced at the pinned entry's
	 * generation, cached per digest, tenant, generation and role revision.
	 */
	private async candidateRuntime(
		digest: string,
		tenantId: string,
		entry: TenantEntry,
		inMemory?: PreparedVersion,
	): Promise<CandidateBuilt | VersionFailure> {
		const key = `${digest}\u0000${tenantId}\u0000${entry.generation}\u0000${entry.revision}`;
		const cached = this.candidates.get(key);
		if (cached) return cached;
		const prepared = inMemory ?? (await this.session.loadPrepared(digest));
		if (!("digest" in prepared)) return prepared;
		const version = `candidate:${digest};tenant-roles:${entry.revision}`;
		const classified = classifyCustomRoles(
			prepared.policy,
			prepared.resources,
			entry.roles,
			version,
		);
		// The candidate policy, fenced like the active generation it is previewed against.
		const runtime = buildClassifiedTenantRuntime(
			this.session.shared,
			{
				generation: entry.generation,
				digest: prepared.digest,
				policy: prepared.policy,
				resources: prepared.resources,
			},
			classified,
			entry.revision,
			version,
			`candidate:${digest}`,
		);
		const built = { runtime, views: classified.views };
		// An inline document is not evidence that the digest exists in the version store.
		if (!inMemory) this.candidates.set(key, built);
		return built;
	}
}

/** Generation and digest baked into the runtime a preview is about to evaluate. */
function evaluatedPolicy(entry: TenantEntry): {
	readonly generation: string;
	readonly digest: string;
} {
	const version = entry.runtime.access.policyVersion ?? "";
	const prefix = `${entry.generation}:`;
	const head = version.startsWith(prefix) ? version.slice(prefix.length) : "";
	const digest = head.split(";")[0] ?? "";
	if (!POLICY_DIGEST.test(digest)) throw new PolicyUnavailableError("STORE_UNREACHABLE");
	return Object.freeze({ generation: entry.generation, digest });
}

function fixedClock(access: SharingAccess, now: number): SharingAccess {
	return Object.freeze({ ...access, clock: Object.freeze({ now: () => new Date(now) }) });
}

function decisionOf(
	access: SharingAccess,
	configuration: SharingResourceConfiguration,
	state: NonNullable<Awaited<ReturnType<typeof readState>>>,
	principal: TenantPrincipal,
	permission: string,
): { readonly allowed: boolean; readonly code: string } {
	const binding = bindPrincipal(access, configuration, state, principal);
	if (!binding) return Object.freeze({ allowed: false, code: "BINDING_FAILED" });
	const decision = binding.bound.check({ permission, resource: state.resource });
	return Object.freeze({ allowed: decision.allowed, code: decision.code });
}

function impactPermissions(
	configuration: SharingResourceConfiguration,
): readonly { readonly label: string; readonly permission: string }[] {
	const seen = new Set<string>();
	const checks: { label: string; permission: string }[] = [];
	for (const [label, permission] of Object.entries(configuration.actions)) {
		if (seen.has(permission)) continue;
		seen.add(permission);
		checks.push({ label, permission });
	}
	for (const name of [
		"members",
		"invitations",
		"ownership",
		"inspect",
		"governanceInspect",
	] as const) {
		const permission = configuration.management[name];
		if (typeof permission !== "string" || seen.has(permission)) continue;
		seen.add(permission);
		checks.push({ label: `management.${name}`, permission });
	}
	return checks;
}

/** Own-data copy of a bounded array. `undefined` means the value is not a dense data array. */
function captureDense(value: unknown, max: number): readonly unknown[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const length = Object.getOwnPropertyDescriptor(value, "length")?.value;
	if (typeof length !== "number" || !Number.isInteger(length) || length < 0 || length > max) {
		return undefined;
	}
	const items: unknown[] = [];
	for (let index = 0; index < length; index += 1) {
		const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
		if (!descriptor || !("value" in descriptor)) return undefined;
		items.push(descriptor.value);
	}
	return items;
}

/** The document of a `PolicyCandidateDocument`, or `undefined` for anything else (a digest). */
function candidateDocument(value: unknown): PolicyCandidateDocument | undefined {
	const record = typeof value === "string" ? undefined : ownDataRecord(value);
	return record !== undefined && Object.hasOwn(record, "policy")
		? Object.freeze({ policy: record.policy as RolebookPolicy })
		: undefined;
}

type CapturedImpact =
	| {
			readonly ok: true;
			readonly mode: "pairs";
			readonly candidate: string | PolicyCandidateDocument;
			readonly tenantId: string;
			readonly pairs: readonly { readonly subject: ResourceRef; readonly resource: ResourceKey }[];
	  }
	| {
			readonly ok: true;
			readonly mode: "sample";
			readonly candidate: string | PolicyCandidateDocument;
			readonly tenantId: string;
			readonly subjects: readonly ResourceRef[];
			readonly resourceType: string;
			readonly perSubjectLimit: number;
	  }
	| {
			readonly ok: false;
			readonly code: "PREVIEW_TOO_LARGE" | "INVALID_PREVIEW_INPUT";
	  };

function captureImpact(
	input: ImpactInput,
	resources: SharingResourceConfigurations,
): CapturedImpact {
	const source = ownDataRecord(input);
	if (!source) return Object.freeze({ ok: false, code: "INVALID_PREVIEW_INPUT" });
	const document = candidateDocument(source.candidate);
	const candidate = (document ?? source.candidate) as string | PolicyCandidateDocument;
	const tenantId = source.tenantId;
	if (
		(document === undefined && typeof candidate !== "string") ||
		typeof tenantId !== "string" ||
		!validOpaqueId(tenantId)
	) {
		return Object.freeze({ ok: false, code: "INVALID_PREVIEW_INPUT" });
	}
	const hasPairs = Object.hasOwn(source, "pairs");
	const hasSample = Object.hasOwn(source, "sample");
	if (hasPairs === hasSample) return Object.freeze({ ok: false, code: "INVALID_PREVIEW_INPUT" });
	if (hasPairs) {
		const pairs = captureDense(source.pairs, MAX_IMPACT_PAIRS + 1);
		if (!pairs) return Object.freeze({ ok: false, code: "INVALID_PREVIEW_INPUT" });
		if (pairs.length < 1 || pairs.length > MAX_IMPACT_PAIRS) {
			return Object.freeze({ ok: false, code: "PREVIEW_TOO_LARGE" });
		}
		const copied: { subject: ResourceRef; resource: ResourceKey }[] = [];
		for (const pair of pairs) {
			const record = ownDataRecord(pair);
			const subject = parseRecipientSubject(record?.subject);
			const resource = parseRecipientSubject(record?.resource);
			if (!subject || !resource || !resourceConfiguration(resources, resource.type)) {
				return Object.freeze({ ok: false, code: "INVALID_PREVIEW_INPUT" });
			}
			copied.push({ subject, resource });
		}
		return Object.freeze({
			ok: true,
			mode: "pairs",
			candidate,
			tenantId,
			pairs: Object.freeze(copied),
		});
	}
	const sample = ownDataRecord(source.sample);
	const subjects = captureDense(sample?.subjects, MAX_IMPACT_SUBJECTS + 1);
	const resourceType = sample?.resourceType;
	const perSubjectLimit = sample?.perSubjectLimit;
	if (
		!subjects ||
		typeof resourceType !== "string" ||
		!resourceConfiguration(resources, resourceType)
	) {
		return Object.freeze({ ok: false, code: "INVALID_PREVIEW_INPUT" });
	}
	if (
		subjects.length < 1 ||
		subjects.length > MAX_IMPACT_SUBJECTS ||
		typeof perSubjectLimit !== "number" ||
		!Number.isInteger(perSubjectLimit) ||
		perSubjectLimit < 1 ||
		perSubjectLimit > MAX_IMPACT_CANDIDATES_PER_SUBJECT ||
		subjects.length * perSubjectLimit > MAX_IMPACT_PAIRS
	) {
		return Object.freeze({
			ok: false,
			code:
				typeof perSubjectLimit === "number" &&
				subjects.length >= 1 &&
				subjects.length <= MAX_IMPACT_SUBJECTS
					? "PREVIEW_TOO_LARGE"
					: subjects.length < 1 || subjects.length > MAX_IMPACT_SUBJECTS
						? "PREVIEW_TOO_LARGE"
						: "INVALID_PREVIEW_INPUT",
		});
	}
	const copied: ResourceRef[] = [];
	for (const subject of subjects) {
		const ref = parseRecipientSubject(subject);
		if (!ref) return Object.freeze({ ok: false, code: "INVALID_PREVIEW_INPUT" });
		copied.push(ref);
	}
	return Object.freeze({
		ok: true,
		mode: "sample",
		candidate,
		tenantId,
		subjects: Object.freeze(copied),
		resourceType,
		perSubjectLimit,
	});
}
