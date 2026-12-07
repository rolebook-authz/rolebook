/**
 * Test-only model for the bounded secondary scope links counterexample corpus. Nothing here is
 * exported by a package, built, or published, and no source file imports it.
 *
 * Every allow and deny bit comes from the real Core (`createAuthorizer(policy).check` /
 * `.explain` from the built `@rolebook/core` package). The model only decides which flat input Core
 * receives, how the answers of separately evaluated channels combine, which stored facts a
 * decision depends on, and who may change a link. The "naive" functions are the rejected designs
 * the corpus refutes; the "bounded" functions state the obligations a future implementation must
 * meet. Channel composition lives here only as a test oracle: a real implementation puts it in
 * Core, once (section 6 of the record, "no second evaluator").
 */
import {
	type AuthorizationDecision,
	createAuthorizer,
	type DecisionExplanation,
	definePolicy,
	type ResourceRef,
	type RoleAssignment,
	type TrustedResource,
	trustedResource,
} from "@rolebook/core";

// ---------------------------------------------------------------------------------------------
// Policy

/**
 * `space` is recursive and has no parent, so a space may sit anywhere in a space tree and a
 * chain of spaces always reaches the root type. A document's declared parent is `space`. A
 * secondary link always runs from a `document` (the target) to a `space` (the linked scope): the
 * two types are distinct, so no link scope can itself be a link target (section 6 of the record).
 *
 * The reference composition covers exactly this one declared type pair, in which the link scope
 * type is also the target's declared structural parent type. That is why a link channel's
 * one-entry chain `[scope]` is accepted by today's Core; a link scope type outside the target's
 * declared chain is out of the corpus's scope and needs a Core link input (section 3).
 */
export const policy = definePolicy({
	resources: {
		space: { recursive: true, actions: ["read", "link"] },
		document: { parent: "space", actions: ["read", "update", "link", "delete"] },
		project: { actions: ["read"] },
	},
	roles: {
		space_reader: {
			scope: "space",
			rules: [
				{ effect: "allow", permission: "space:read" },
				{ effect: "allow", permission: "document:read" },
			],
		},
		space_editor: {
			scope: "space",
			rules: [
				{ effect: "allow", permission: "space:read" },
				{ effect: "allow", permission: "document:read" },
				{ effect: "allow", permission: "document:update" },
			],
		},
		space_blocked: { scope: "space", rules: [{ effect: "deny", permission: "document:read" }] },
		space_no_delete: {
			scope: "space",
			rules: [{ effect: "deny", permission: "document:delete" }],
		},
		/** Link authority on a space without any reaching document allow. */
		space_linker: {
			scope: "space",
			rules: [
				{ effect: "allow", permission: "space:read" },
				{ effect: "allow", permission: "space:link" },
			],
		},
		space_admin: {
			scope: "space",
			rules: [
				{ effect: "allow", permission: "space:*" },
				{ effect: "allow", permission: "document:*" },
			],
		},
		doc_reader: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
		doc_manager: {
			scope: "document",
			rules: [
				{ effect: "allow", permission: "document:read" },
				{ effect: "allow", permission: "document:update" },
				{ effect: "allow", permission: "document:link" },
			],
		},
		/** The target-typed copy of `space_reader` that overloading `"self"` would have to invent. */
		shadow_space_reader: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
		/** The target-typed copy of `space_blocked`. */
		shadow_space_blocked: {
			scope: "document",
			rules: [{ effect: "deny", permission: "document:read" }],
		},
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
	},
});

export type Role = keyof typeof policy.roles & string;
export type Permission =
	| "document:read"
	| "document:update"
	| "document:link"
	| "document:delete"
	| "space:read"
	| "space:link";
export type DocumentAction = "read" | "update" | "link" | "delete";
export const DOCUMENT_ACTIONS: readonly DocumentAction[] = ["read", "update", "link", "delete"];

export const core = createAuthorizer(policy);

export const ref = (type: string, id: string): ResourceRef => ({ type, id });
export const user = (id: string): ResourceRef => ({ type: "user", id });
export const sameRef = (a: ResourceRef, b: ResourceRef) => a.type === b.type && a.id === b.id;
/** A tenant-local key: `type:id`. Two tenants may hold the same key. */
export const key = (r: ResourceRef) => `${r.type}:${r.id}`;
/** The storage key: resources are addressed by `(tenant, type, id)`. */
export const tkey = (tenant: string, r: ResourceRef) => `${tenant}/${key(r)}`;

/**
 * Rolebook's deterministic string order: UTF-16 code units (`CONTRACT_V1.md` H8), the order
 * PostgreSQL's `"C"` collation and SQLite's `BINARY` give. Never `localeCompare`.
 */
export const codeUnitCompare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// ---------------------------------------------------------------------------------------------
// World

export interface StoredResource {
	readonly ref: ResourceRef;
	readonly tenant: string;
	incarnation: number;
	/** The per-resource sharing revision a decision cache or delivery cursor keys on today. */
	revision: number;
	/** Structural parent; at most one (no multi-parent ancestry). */
	readonly parent?: ResourceRef;
	/** The parent's tenant as stored. Defaults to the resource's own; anything else is corrupt. */
	readonly parentTenant?: string;
}

export interface Membership {
	readonly id: string;
	version: number;
	readonly tenant: string;
	readonly subject: ResourceRef;
	readonly role: Role;
	readonly scope: ResourceRef;
	readonly scopeIncarnation: number;
	readonly appliesTo: "self" | "descendants";
	expiresAt?: number;
}

export interface Link {
	readonly id: string;
	readonly tenant: string;
	readonly target: ResourceRef;
	/** The target's incarnation when the link was attached. Absent in the naive store. */
	readonly targetIncarnation?: number;
	readonly scope: ResourceRef;
	/** The tenant the scope row was found in when stored. Anything but `tenant` is corrupt. */
	readonly scopeTenant: string;
	/** The scope's incarnation when the link was attached. Absent in the naive store. */
	readonly scopeIncarnation?: number;
	/** The document actions the link may carry; denies are never masked. */
	readonly mask: readonly DocumentAction[];
	/** The link stops applying at this instant; absent means permanent. */
	readonly expiresAt?: number;
}

export interface Admission {
	status: "building" | "active";
	/** The policy/configuration generation the tenant was activated on. */
	generation: number;
}

export interface World {
	readonly resources: Map<string, StoredResource>;
	memberships: Membership[];
	links: Link[];
	/** Link-set version per target (`tkey`), bumped by every attach or detach on that target. */
	readonly linkSetVersion: Map<string, number>;
	/** The policy and configuration generation (policy publish, custom-role change). */
	generation: number;
	/** Per-tenant activation admission. */
	readonly admissions: Map<string, Admission>;
}

/**
 * A world whose tenants start active on generation 1 (a fixture convenience: an already
 * admitted tenant). The inventory cases set a tenant back to `building` explicitly.
 */
export function world(
	resources: readonly Omit<StoredResource, "incarnation" | "revision">[],
): World {
	return {
		resources: new Map(
			resources.map((resource) => [
				tkey(resource.tenant, resource.ref),
				{ ...resource, incarnation: 1, revision: 1 },
			]),
		),
		memberships: [],
		links: [],
		linkSetVersion: new Map(),
		generation: 1,
		admissions: new Map(
			[...new Set(resources.map((r) => r.tenant))].map((t) => [
				t,
				{ status: "active", generation: 1 },
			]),
		),
	};
}

export function stored(w: World, tenant: string, r: ResourceRef): StoredResource | undefined {
	return w.resources.get(tkey(tenant, r));
}

/** Fixture convenience: the tenant of the one stored resource with this ref. */
function onlyTenant(w: World, r: ResourceRef): string {
	const tenants = [...w.resources.values()].filter((s) => sameRef(s.ref, r)).map((s) => s.tenant);
	if (tenants.length !== 1) throw new Error(`ambiguous or missing ${key(r)}; pass a tenant`);
	return tenants[0] as string;
}

export function grant(
	w: World,
	id: string,
	subject: ResourceRef,
	role: Role,
	scope: ResourceRef,
	options: { appliesTo?: "self" | "descendants"; expiresAt?: number; tenant?: string } = {},
): Membership {
	const tenant = options.tenant ?? onlyTenant(w, scope);
	const resource = stored(w, tenant, scope);
	if (!resource) throw new Error(`no resource ${tkey(tenant, scope)}`);
	const membership: Membership = {
		id,
		version: 1,
		tenant,
		subject,
		role,
		scope,
		scopeIncarnation: resource.incarnation,
		appliesTo: options.appliesTo ?? (scope.type === "space" ? "descendants" : "self"),
		...(options.expiresAt === undefined ? {} : { expiresAt: options.expiresAt }),
	};
	w.memberships.push(membership);
	resource.revision++;
	return membership;
}

export type ChainResult =
	| { readonly ok: true; readonly ancestors: ResourceRef[] }
	| { readonly ok: false; readonly reason: "missing" | "foreign_parent" | "cycle" };

/**
 * The stored structural chain of a resource, nearest first, validated: every entry exists in the
 * same tenant and no entry repeats. A corrupt chain is refused, never shortened.
 */
export function validatedChain(w: World, tenant: string, r: ResourceRef): ChainResult {
	const self = stored(w, tenant, r);
	if (!self) return { ok: false, reason: "missing" };
	const ancestors: ResourceRef[] = [];
	const seen = new Set([key(r)]);
	let current: StoredResource = self;
	while (current.parent) {
		if ((current.parentTenant ?? current.tenant) !== tenant)
			return { ok: false, reason: "foreign_parent" };
		const parent = stored(w, tenant, current.parent);
		if (!parent) return { ok: false, reason: "missing" };
		if (seen.has(key(parent.ref))) return { ok: false, reason: "cycle" };
		seen.add(key(parent.ref));
		ancestors.push(parent.ref);
		current = parent;
	}
	return { ok: true, ancestors };
}

/** The validated chain, or a throw (fixtures and tests only). */
export function chain(w: World, tenant: string, r: ResourceRef): ResourceRef[] {
	const result = validatedChain(w, tenant, r);
	if (!result.ok) throw new Error(`chain of ${tkey(tenant, r)}: ${result.reason}`);
	return result.ancestors;
}

/**
 * Rejected design: follow each stored parent pointer wherever it leads, with no tenancy check.
 * Fixtures use it to show what an unvalidated chain would bind.
 */
export function naiveChain(w: World, tenant: string, r: ResourceRef): StoredResource[] {
	const out: StoredResource[] = [];
	let current = stored(w, tenant, r);
	while (current?.parent && out.length <= 16) {
		const next = stored(w, current.parentTenant ?? current.tenant, current.parent);
		if (!next) break;
		out.push(next);
		current = next;
	}
	return out;
}

const live = (m: Membership, now: number) => m.expiresAt === undefined || now < m.expiresAt;

/** Every stored row on a scope's current incarnation, expired rows included. */
function storedMemberships(w: World, tenant: string, scope: ResourceRef): Membership[] {
	const resource = stored(w, tenant, scope);
	if (!resource) return [];
	return w.memberships.filter(
		(m) =>
			m.tenant === tenant && sameRef(m.scope, scope) && m.scopeIncarnation === resource.incarnation,
	);
}

const holder = (request: { subject: ResourceRef; principals?: readonly ResourceRef[] }) => {
	const holders = [request.subject, ...(request.principals ?? [])];
	return (m: Membership) => holders.some((h) => sameRef(h, m.subject));
};

/**
 * The live rows the subject and its principals hold on a scope: what a bounded loader passes to
 * Core (Q10: reads are bounded to the subject and its principals).
 */
function subjectRows(
	w: World,
	tenant: string,
	scope: ResourceRef,
	request: { subject: ResourceRef; principals?: readonly ResourceRef[]; now: number },
	options: { tenantBlind?: boolean } = {},
): Membership[] {
	const rows = options.tenantBlind
		? w.memberships.filter((m) => sameRef(m.scope, scope))
		: storedMemberships(w, tenant, scope);
	return rows.filter(holder(request)).filter((m) => live(m, request.now));
}

function assignment(m: Membership): RoleAssignment<Role> {
	return { subject: m.subject, role: m.role, scope: { resource: m.scope, appliesTo: m.appliesTo } };
}

// ---------------------------------------------------------------------------------------------
// Proof obligation 1: provenance

export interface Request {
	/** The authenticated tenant. Every lookup is keyed by it; there is no default. */
	readonly tenant: string;
	readonly subject: ResourceRef;
	readonly principals?: readonly ResourceRef[];
	readonly permission: Permission;
	readonly target: ResourceRef;
	readonly now: number;
}

/** Thrown by the structural channel for a chain it must refuse. */
export class StructureUnavailable extends Error {}

function structuralInput(w: World, request: Request) {
	const ancestors = validatedChain(w, request.tenant, request.target);
	if (!ancestors.ok) throw new StructureUnavailable(ancestors.reason);
	return {
		subject: request.subject,
		...(request.principals ? { principals: request.principals } : {}),
		assignments: [request.target, ...ancestors.ancestors].flatMap((scope) =>
			subjectRows(w, request.tenant, scope, request).map(assignment),
		),
		permission: request.permission,
		resource: trustedResource(request.target, ancestors.ancestors),
	};
}

/** Today's flat decision: the structural chain only. Throws `StructureUnavailable`. */
export function structuralDecision(w: World, request: Request): AuthorizationDecision {
	return core.check(structuralInput(w, request));
}

/** Today's flat explanation: the structural chain only. Throws `StructureUnavailable`. */
export function structuralExplanation(w: World, request: Request): DecisionExplanation {
	return core.explain(structuralInput(w, request));
}

const outboundOf = (w: World, tenant: string, target: ResourceRef) =>
	w.links.filter((link) => link.tenant === tenant && sameRef(link.target, target));

/**
 * Rejected design R1: rewrite every membership held on a linked scope as a `"self"` assignment
 * on the target. Core validates a role's scope type against the assignment's resource, so the
 * rewrite either keeps the role (binding fails closed) or swaps in a target-typed shadow role.
 */
export function selfOverloadInput(
	w: World,
	request: Request,
	options: { shadow?: Partial<Record<Role, Role>> } = {},
): { assignments: RoleAssignment<Role>[]; resource: TrustedResource } {
	const ancestors = chain(w, request.tenant, request.target);
	const structural = [request.target, ...ancestors].flatMap((scope) =>
		subjectRows(w, request.tenant, scope, request).map(assignment),
	);
	const linked = outboundOf(w, request.tenant, request.target)
		.flatMap((link) => subjectRows(w, request.tenant, link.scope, request))
		.map((m): RoleAssignment<Role> => ({
			subject: m.subject,
			role: options.shadow?.[m.role] ?? m.role,
			scope: { resource: request.target, appliesTo: "self" },
		}));
	return {
		assignments: [...structural, ...linked],
		resource: trustedResource(request.target, ancestors),
	};
}

/**
 * Rejected design R2: splice each linked scope into the single-parent `ancestors` array, nearest
 * first, so its `"descendants"` memberships reach the target.
 */
export function ancestorSpliceInput(
	w: World,
	request: Request,
): { assignments: RoleAssignment<Role>[]; resource: TrustedResource } {
	const ancestors = chain(w, request.tenant, request.target);
	const linkedScopes = outboundOf(w, request.tenant, request.target).map((link) => link.scope);
	const spliced = [...linkedScopes, ...ancestors];
	return {
		assignments: [request.target, ...spliced].flatMap((scope) =>
			subjectRows(w, request.tenant, scope, request).map(assignment),
		),
		// A plain value, not `trustedResource()`, so Core itself judges the spliced chain.
		resource: { ref: request.target, ancestors: spliced, attributes: {} },
	};
}

export type Provenance =
	| { readonly kind: "structural" }
	| { readonly kind: "link"; readonly linkId: string; readonly scope: ResourceRef };

export type LinkedDecision =
	| {
			readonly status: "decided";
			readonly decision: AuthorizationDecision;
			/** The channel that decided, or undefined for `NOT_GRANTED`. */
			readonly provenance?: Provenance;
			readonly channels: readonly {
				readonly provenance: Provenance;
				readonly explanation: DecisionExplanation;
			}[];
	  }
	| { readonly status: "unavailable"; readonly reason: UnavailableReason };

/**
 * Operator diagnostics. A subject is never told which one applied: an unavailable decision is a
 * refusal (and, for link mutation, `NOT_FOUND`) to the subject.
 */
export type UnavailableReason =
	| "not_found"
	| "structure_invalid"
	| "cross_tenant_link"
	| "dangling_link"
	| "stale_link"
	| "read_bound_exceeded"
	| "assignment_cap_exceeded"
	| "channel_invalid";

/**
 * Research parameters, not proposed production limits, except `assignments`: Core's
 * `MAX.assignments`, one cap shared by the structural channel and every link channel (Q8).
 */
export const BOUNDS = { outboundLinks: 8, inboundLinks: 32, assignments: 256 } as const;

const actionOf = (permission: Permission) => permission.split(":")[1] as DocumentAction;
const liveLink = (link: Link, now: number) => link.expiresAt === undefined || now < link.expiresAt;

/**
 * The bounded reference composition: the structural channel and one channel per live link, each
 * a separate real Core decision. A link channel binds only the subject's memberships stored on
 * that linked scope with `"descendants"` reach (never its ancestors, never its own links) against
 * the one-entry chain `[scope]`. All channels together stay within one shared assignment cap.
 * Any deny from any channel wins; an allow from a link channel counts only for an action in the
 * link's mask; anything else from any channel, or any unreadable link, makes the whole decision
 * unavailable. Each channel keeps its provenance.
 */
export function boundedDecision(
	w: World,
	request: Request,
	options: { tenantBlind?: boolean; perChannelCap?: boolean } = {},
): LinkedDecision {
	const target = stored(w, request.tenant, request.target);
	if (!target) return { status: "unavailable", reason: "not_found" };
	const ancestors = validatedChain(w, request.tenant, request.target);
	if (!ancestors.ok) return { status: "unavailable", reason: "structure_invalid" };
	const outbound = outboundOf(w, request.tenant, request.target).filter((link) =>
		liveLink(link, request.now),
	);
	if (outbound.length > BOUNDS.outboundLinks)
		return { status: "unavailable", reason: "read_bound_exceeded" };
	for (const link of outbound) {
		if (link.scopeTenant !== request.tenant)
			return { status: "unavailable", reason: "cross_tenant_link" };
		const scope = stored(w, link.scopeTenant, link.scope);
		if (!scope) return { status: "unavailable", reason: "dangling_link" };
		if (
			link.scopeIncarnation !== scope.incarnation ||
			link.targetIncarnation !== target.incarnation
		)
			return { status: "unavailable", reason: "stale_link" };
	}
	const structuralRows = [request.target, ...ancestors.ancestors].map((scope) =>
		subjectRows(w, request.tenant, scope, request, options),
	);
	const linkRows = outbound.map((link) =>
		subjectRows(w, request.tenant, link.scope, request, options).filter(
			(m) => m.appliesTo === "descendants",
		),
	);
	const total = [...structuralRows, ...linkRows].reduce((n, rows) => n + rows.length, 0);
	if (!options.perChannelCap && total > BOUNDS.assignments)
		return { status: "unavailable", reason: "assignment_cap_exceeded" };
	const principals = request.principals ? { principals: request.principals } : {};
	const channels: { provenance: Provenance; explanation: DecisionExplanation }[] = [
		{
			provenance: { kind: "structural" },
			explanation: core.explain({
				subject: request.subject,
				...principals,
				assignments: structuralRows.flat().map(assignment),
				permission: request.permission,
				resource: trustedResource(request.target, ancestors.ancestors),
			}),
		},
		...outbound.map((link, i) => ({
			provenance: { kind: "link", linkId: link.id, scope: link.scope } as const,
			explanation: core.explain({
				subject: request.subject,
				...principals,
				assignments: (linkRows[i] ?? []).map(assignment),
				permission: request.permission,
				resource: trustedResource(request.target, [link.scope]),
			}),
		})),
	];
	if (
		channels.some((c) => !["ALLOWED", "NOT_GRANTED", "EXPLICIT_DENY"].includes(c.explanation.code))
	)
		return { status: "unavailable", reason: "channel_invalid" };
	const deny = channels.find((c) => c.explanation.code === "EXPLICIT_DENY");
	if (deny)
		return {
			status: "decided",
			decision: strip(deny.explanation),
			provenance: deny.provenance,
			channels,
		};
	const allow = channels.find(
		(c) =>
			c.explanation.code === "ALLOWED" &&
			(c.provenance.kind === "structural" ||
				outbound
					.find((link) => c.provenance.kind === "link" && link.id === c.provenance.linkId)
					?.mask.includes(actionOf(request.permission))),
	);
	if (allow)
		return {
			status: "decided",
			decision: strip(allow.explanation),
			provenance: allow.provenance,
			channels,
		};
	const notGranted = channels[0]?.explanation as DecisionExplanation;
	return {
		status: "decided",
		decision: {
			allowed: false,
			code: "NOT_GRANTED",
			reason: "No allow rule matched.",
			permission: notGranted.permission,
		},
		channels,
	};
}

/**
 * Rejected design: per-channel caps only. Each channel alone stays within Core's 256, so Core
 * accepts every channel while the decision as a whole binds more than 256 assignments.
 */
export function perChannelCapDecision(w: World, request: Request): LinkedDecision {
	return boundedDecision(w, request, { perChannelCap: true });
}

function strip(explanation: DecisionExplanation): AuthorizationDecision {
	const { trace: _trace, traceTruncated: _truncated, ...decision } = explanation;
	return decision;
}

/** Rejected design R6: ignore a link it cannot read and answer from what remains. */
export function partialDecision(w: World, request: Request): AuthorizationDecision {
	const target = stored(w, request.tenant, request.target);
	const readable: World = {
		...w,
		links: outboundOf(w, request.tenant, request.target)
			.filter((link) => stored(w, link.scopeTenant, link.scope) !== undefined)
			.filter((link) => link.scopeTenant === request.tenant)
			.slice(0, BOUNDS.outboundLinks)
			.map((link) => ({
				...link,
				scopeIncarnation: stored(w, link.scopeTenant, link.scope)?.incarnation as number,
				targetIncarnation: target?.incarnation as number,
			})),
	};
	const decided = boundedDecision(readable, request);
	if (decided.status === "unavailable") throw new Error("partial design never refuses");
	return decided.decision;
}

/**
 * Rejected design R5: follow links of linked scopes too (transitive closure). `space` links are
 * outside the type stratification, so this design needs a general link table; the step budget
 * only stops the test, it is not a bound the design has.
 */
export function transitiveScopes(
	links: readonly { from: ResourceRef; to: ResourceRef }[],
	start: ResourceRef,
	stepBudget: number,
	options: { visited: boolean },
): { scopes: ResourceRef[]; steps: number; exhausted: boolean } {
	const scopes: ResourceRef[] = [];
	const seen = new Set<string>();
	let frontier = [start];
	let steps = 0;
	while (frontier.length > 0) {
		const next: ResourceRef[] = [];
		for (const node of frontier) {
			for (const link of links.filter((l) => sameRef(l.from, node))) {
				steps++;
				if (steps > stepBudget) return { scopes, steps, exhausted: true };
				if (options.visited && seen.has(key(link.to))) continue;
				seen.add(key(link.to));
				scopes.push(link.to);
				next.push(link.to);
			}
		}
		frontier = next;
	}
	return { scopes, steps, exhausted: false };
}

// ---------------------------------------------------------------------------------------------
// Proof obligation 2: fencing

/** What a decision records so that a later re-read can prove it is still current. */
export interface Witness {
	readonly revisions: ReadonlyMap<string, string>;
	readonly validUntil: number;
}

/** Rejected design F1: the target and its structural chain only (today's per-resource key). */
export function naiveWitness(w: World, request: Request): Witness {
	const scopes = [request.target, ...chain(w, request.tenant, request.target)];
	return {
		revisions: new Map(
			scopes.map((r) => [tkey(request.tenant, r), scopeFence(w, request.tenant, r)]),
		),
		validUntil: Number.POSITIVE_INFINITY,
	};
}

/**
 * The scope's fence: its incarnation and sharing revision (or set revision). A decision locks
 * and records it whether or not the subject holds a row there: on PostgreSQL,
 * `SELECT ... FOR SHARE` over zero membership rows locks nothing, so only this fence orders the
 * decision against a concurrent deny `INSERT` into an empty set.
 */
function scopeFence(w: World, tenant: string, r: ResourceRef): string {
	const resource = stored(w, tenant, r);
	return resource ? `${resource.incarnation}/${resource.revision}` : "absent";
}

/** The subject- and principal-bounded membership set on a scope, empty sets included. */
function subjectSet(w: World, tenant: string, r: ResourceRef, request: Request): string {
	return storedMemberships(w, tenant, r)
		.filter(holder(request))
		.map((m) => `${m.id}@${m.version}`)
		.sort(codeUnitCompare)
		.join(",");
}

function witnessOver(w: World, request: Request, scopes: readonly ResourceRef[]): Witness {
	const revisions = new Map<string, string>();
	revisions.set(
		`links:${tkey(request.tenant, request.target)}`,
		String(w.linkSetVersion.get(tkey(request.tenant, request.target)) ?? 0),
	);
	for (const r of scopes) {
		revisions.set(`scope:${tkey(request.tenant, r)}`, scopeFence(w, request.tenant, r));
		revisions.set(`set:${tkey(request.tenant, r)}`, subjectSet(w, request.tenant, r, request));
	}
	const links = outboundOf(w, request.tenant, request.target).filter((l) =>
		liveLink(l, request.now),
	);
	const expiries = [
		...scopes.flatMap((r) => subjectRows(w, request.tenant, r, request)),
		...links,
	].map((x) => x.expiresAt ?? Number.POSITIVE_INFINITY);
	return { revisions, validUntil: Math.min(Number.POSITIVE_INFINITY, ...expiries) };
}

function examinedScopes(w: World, request: Request): ResourceRef[] {
	const linked = outboundOf(w, request.tenant, request.target)
		.filter((l) => liveLink(l, request.now))
		.map((link) => link.scope);
	return [request.target, ...chain(w, request.tenant, request.target), ...linked];
}

/**
 * Bounded witness (Q10): the target's link-set version; for every examined scope (the target, its
 * chain, every linked scope) its fence and the whole subject/principal-bounded membership set,
 * recorded even when empty; and `validUntil`, the earliest expiry among those rows and the links.
 */
export function boundedWitness(w: World, request: Request): Witness {
	return witnessOver(w, request, examinedScopes(w, request));
}

/** Rejected design: record only the scopes where the subject held a row (used rows). */
export function usedRowsWitness(w: World, request: Request): Witness {
	return witnessOver(
		w,
		request,
		examinedScopes(w, request).filter((r) => subjectRows(w, request.tenant, r, request).length > 0),
	);
}

/**
 * Re-read and compare exactly the keys the witness recorded (as `isProofCurrent` does), after the
 * deadline check. A key the witness never recorded cannot make it stale: that is the point of
 * recording empty sets.
 */
export function witnessCurrent(
	w: World,
	witness: Witness,
	now: number,
	reread: (w: World) => Witness,
): boolean {
	if (now >= witness.validUntil) return false;
	const fresh = reread(w);
	for (const [k, v] of witness.revisions) if (fresh.revisions.get(k) !== v) return false;
	return true;
}

/** A consumer that only trusts the target's own sharing revision (caches, delivery cursors). */
export function targetRevision(w: World, tenant: string, target: ResourceRef): number {
	return stored(w, tenant, target)?.revision ?? -1;
}

/**
 * A decision cache keyed on the target revision. `honorDeadline: false` is the rejected design:
 * membership expiry writes nothing and bumps no revision, so without the deadline it serves an
 * expired answer forever.
 */
export function cachedDecision(
	cache: Map<string, { revision: number; validUntil: number; allowed: boolean }>,
	w: World,
	request: Request,
	options: { honorDeadline: boolean },
): boolean {
	const k = `${tkey(request.tenant, request.target)}|${key(request.subject)}|${request.permission}`;
	const hit = cache.get(k);
	const revision = targetRevision(w, request.tenant, request.target);
	if (hit && hit.revision === revision && (!options.honorDeadline || request.now < hit.validUntil))
		return hit.allowed;
	const d = boundedDecision(w, request);
	const allowed = d.status === "decided" && d.decision.allowed;
	cache.set(k, { revision, validUntil: boundedWitness(w, request).validUntil, allowed });
	return allowed;
}

export type FanOut = "none" | "bounded" | "truncated";

/**
 * A mutation on a scope. In the bounded design it bumps, in the same transaction, the revision
 * of every target the reverse index names, and an attach past `BOUNDS.inboundLinks` was already
 * refused, so the fan-out is complete and bounded. `"truncated"` bumps only the first few.
 */
export function mutateScope(
	w: World,
	tenant: string,
	scope: ResourceRef,
	change: (w: World) => void,
	fanOut: FanOut,
	truncateAt = 2,
): { bumped: number } {
	change(w);
	const resource = stored(w, tenant, scope);
	if (resource) resource.revision++;
	if (fanOut === "none") return { bumped: 0 };
	const reverse = w.links
		.filter((link) => link.tenant === tenant && sameRef(link.scope, scope))
		.map((link) => link.target)
		.sort((a, b) => codeUnitCompare(key(a), key(b)));
	const targets = fanOut === "truncated" ? reverse.slice(0, truncateAt) : reverse;
	for (const target of targets) {
		const t = stored(w, tenant, target);
		if (t) t.revision++;
	}
	return { bumped: targets.length };
}

/** Delete a resource and recreate it under the same id; its rows are reinserted with equal ids. */
export function recreate(w: World, tenant: string, r: ResourceRef): void {
	const resource = stored(w, tenant, r);
	if (!resource) throw new Error("no resource");
	const old = w.memberships.filter((m) => m.tenant === tenant && sameRef(m.scope, r));
	w.memberships = w.memberships.filter((m) => !(m.tenant === tenant && sameRef(m.scope, r)));
	resource.incarnation++;
	resource.revision = 1;
	for (const m of old) w.memberships.push({ ...m, scopeIncarnation: resource.incarnation });
}

// Lock ordering ------------------------------------------------------------------------------

export type LockMode = "S" | "X";
export interface Lock {
	readonly resource: string;
	readonly mode: LockMode;
}
/** A transaction as the ordered row locks it takes. */
export type LockPlan = readonly Lock[];

export const S = (resource: string): Lock => ({ resource, mode: "S" });
export const Xl = (resource: string): Lock => ({ resource, mode: "X" });

const conflicts = (a: LockMode, b: LockMode) => a === "X" || b === "X";

/**
 * Exhaustively interleave two lock plans; true when some interleaving reaches a state where each
 * transaction waits for a lock the other holds in a conflicting mode. `S`–`S` never conflicts.
 */
export function canDeadlock(a: LockPlan, b: LockPlan): boolean {
	const seen = new Set<string>();
	const waits = (next: Lock | undefined, held: readonly Lock[]) =>
		next !== undefined &&
		held.some((h) => h.resource === next.resource && conflicts(h.mode, next.mode));
	const visit = (i: number, j: number): boolean => {
		const id = `${i},${j}`;
		if (seen.has(id)) return false;
		seen.add(id);
		const aDone = i === a.length;
		const bDone = j === b.length;
		// A finished transaction commits and releases everything.
		const heldA = aDone ? [] : a.slice(0, i);
		const heldB = bDone ? [] : b.slice(0, j);
		const aBlocked = !aDone && waits(a[i], heldB);
		const bBlocked = !bDone && waits(b[j], heldA);
		if (aBlocked && bBlocked) return true;
		let found = false;
		if (!aDone && !aBlocked) found ||= visit(i + 1, j);
		if (!bDone && !bBlocked) found ||= visit(i, j + 1);
		return found;
	};
	return visit(0, 0);
}

/**
 * The proposed rank: the tenant barrier, then linked-scope rows (type `space`), then target rows
 * (type `document`), each class in code-unit key order. A resource named twice is locked once,
 * in its strongest mode (no upgrade). Type stratification makes the order total; it, not the
 * shared barrier, is what excludes deadlock.
 */
export function rankedPlan(locks: LockPlan): LockPlan {
	const rank = (k: string) => (k === "tenant" ? 0 : k.startsWith("space:") ? 1 : 2);
	const strongest = new Map<string, LockMode>();
	for (const lock of locks)
		strongest.set(lock.resource, strongest.get(lock.resource) === "X" ? "X" : lock.mode);
	return [...strongest]
		.map(([resource, mode]) => ({ resource, mode }))
		.sort((x, y) => rank(x.resource) - rank(y.resource) || codeUnitCompare(x.resource, y.resource));
}

// ---------------------------------------------------------------------------------------------
// Proof obligation 3: link-mutation authorization

export type AttachOutcome =
	| { readonly status: "attached"; readonly link: Link }
	| {
			readonly status: "refused";
			readonly code: "NOT_FOUND" | "FORBIDDEN" | "LINK_TYPE" | "BOUND" | "UNAVAILABLE";
	  };

/** Far past every finite expiry in the corpus: "for as long as a permanent link lasts". */
export const PERMANENT = Number.MAX_SAFE_INTEGER;

function allowedStructurally(
	w: World,
	tenant: string,
	subject: ResourceRef,
	permission: Permission,
	target: ResourceRef,
	now: number,
): boolean {
	try {
		return structuralDecision(w, { tenant, subject, permission, target, now }).allowed;
	} catch (error) {
		if (error instanceof StructureUnavailable) return false;
		throw error;
	}
}

/**
 * Structural authority held for the whole interval `[now, until)`. Allow rows and deny rows only
 * disappear with time, so an allow at `now` that is still an allow just before `until` held
 * throughout; checking the last instant is enough.
 */
function heldThroughout(
	w: World,
	tenant: string,
	subject: ResourceRef,
	permission: Permission,
	target: ResourceRef,
	now: number,
	until: number,
): boolean {
	return (
		allowedStructurally(w, tenant, subject, permission, target, now) &&
		allowedStructurally(w, tenant, subject, permission, target, Math.max(now, until - 1))
	);
}

/** Rejected design A1: the scope side alone authorizes (whoever administers the linked scope). */
export function naiveAttachScopeOnly(
	w: World,
	actor: ResourceRef,
	tenant: string,
	target: ResourceRef,
	scope: ResourceRef,
	now: number,
): AttachOutcome {
	if (!allowedStructurally(w, tenant, actor, "space:link", scope, now))
		return { status: "refused", code: "FORBIDDEN" };
	return attach(w, target, scope, ["read", "update", "link", "delete"], { tenant });
}

/** Rejected design A2: distinct refusals for a missing, foreign and unauthorized scope. */
export function naiveAttachDisclosing(
	w: World,
	actor: ResourceRef,
	actorTenant: string,
	target: ResourceRef,
	scope: ResourceRef,
	now: number,
): AttachOutcome | { status: "refused"; code: "SCOPE_MISSING" | "OTHER_TENANT" } {
	const anywhere = [...w.resources.values()].find((s) => sameRef(s.ref, scope));
	if (!anywhere) return { status: "refused", code: "SCOPE_MISSING" };
	if (!stored(w, actorTenant, scope)) return { status: "refused", code: "OTHER_TENANT" };
	if (!allowedStructurally(w, actorTenant, actor, "space:link", scope, now))
		return { status: "refused", code: "FORBIDDEN" };
	return attach(w, target, scope, ["read"], { tenant: actorTenant });
}

export interface AttachRequest {
	readonly actor: ResourceRef;
	/** The authenticated tenant; both endpoints are looked up in it and nowhere else. */
	readonly tenant: string;
	readonly target: ResourceRef;
	readonly scope: ResourceRef;
	readonly mask: readonly DocumentAction[];
	readonly now: number;
	/** Absent stores a permanent link. */
	readonly expiresAt?: number;
}

/** True when the tenant's admission is active on the evaluating policy/config generation. */
export function admitted(w: World, tenant: string): boolean {
	const admission = w.admissions.get(tenant);
	return admission?.status === "active" && admission.generation === w.generation;
}

/** Rejected design: attach whose mask is checked at `now` only (no temporal ceiling). */
export function attachCheckedNowOnly(w: World, request: AttachRequest): AttachOutcome {
	return boundedAttach(w, request, { temporal: false });
}

/**
 * Bounded attach: the tenant admitted on the evaluating generation; the target of the target type
 * and the scope of the scope type; both endpoints visible to the actor under the effective
 * (linked) read decision; the actor structurally allowed `document:link` on the target and
 * `space:link` on the scope; every mask action held structurally by the actor on the target for
 * as long as the link will last; and both bounds respected. A scope the actor cannot read is
 * `NOT_FOUND` whether it exists, is foreign or is merely unauthorized.
 */
export function boundedAttach(
	w: World,
	request: AttachRequest,
	options: { temporal?: boolean } = {},
): AttachOutcome {
	const { actor, tenant, target, scope, mask, now } = request;
	if (!admitted(w, tenant)) return { status: "refused", code: "UNAVAILABLE" };
	// Types are public schema, not tenant data, so the type refusal discloses nothing.
	if (target.type !== "document" || scope.type !== "space")
		return { status: "refused", code: "LINK_TYPE" };
	if (!visible(w, actor, tenant, target, "document:read", now))
		return { status: "refused", code: "NOT_FOUND" };
	if (!visible(w, actor, tenant, scope, "space:read", now))
		return { status: "refused", code: "NOT_FOUND" };
	const until = options.temporal === false ? now + 1 : (request.expiresAt ?? PERMANENT);
	if (!heldThroughout(w, tenant, actor, "document:link", target, now, until))
		return { status: "refused", code: "FORBIDDEN" };
	if (!heldThroughout(w, tenant, actor, "space:link", scope, now, until))
		return { status: "refused", code: "FORBIDDEN" };
	for (const action of mask)
		if (!heldThroughout(w, tenant, actor, `document:${action}`, target, now, until))
			return { status: "refused", code: "FORBIDDEN" };
	if (outboundOf(w, tenant, target).length >= BOUNDS.outboundLinks)
		return { status: "refused", code: "BOUND" };
	if (
		w.links.filter((l) => l.tenant === tenant && sameRef(l.scope, scope)).length >=
		BOUNDS.inboundLinks
	)
		return { status: "refused", code: "BOUND" };
	return attach(w, target, scope, mask, {
		tenant,
		...(request.expiresAt === undefined ? {} : { expiresAt: request.expiresAt }),
	});
}

/**
 * Visibility under the effective decision, linked read denies included. Anything but an allow
 * (a deny, `NOT_GRANTED`, or any `unavailable` reason) is not visible, so the caller answers
 * `NOT_FOUND` and never discloses the diagnostic reason.
 */
export function visible(
	w: World,
	actor: ResourceRef,
	tenant: string,
	r: ResourceRef,
	read: Permission,
	now: number,
): boolean {
	const d = boundedDecision(w, { tenant, subject: actor, permission: read, target: r, now });
	return d.status === "decided" && d.decision.allowed;
}

/** Rejected design: visibility from the structural channel only (ignores linked read denies). */
export function structurallyVisible(
	w: World,
	actor: ResourceRef,
	tenant: string,
	r: ResourceRef,
	read: Permission,
	now: number,
): boolean {
	return stored(w, tenant, r) !== undefined && allowedStructurally(w, tenant, actor, read, r, now);
}

/**
 * The document actions a link's scope currently denies to anyone: what detaching it would lift.
 * Expired rows count too (renewable, as in the IN-7 inventory).
 */
export function liftedDenies(w: World, link: Link): DocumentAction[] {
	const lifted = new Set<DocumentAction>();
	for (const m of storedMemberships(w, link.tenant, link.scope)) {
		if (m.appliesTo !== "descendants") continue;
		for (const rule of policy.roles[m.role].rules) {
			if (rule.effect !== "deny") continue;
			const [type, action] = rule.permission.split(":");
			if (type !== "document") continue;
			for (const a of action === "*" ? DOCUMENT_ACTIONS : [action as DocumentAction]) lifted.add(a);
		}
	}
	return DOCUMENT_ACTIONS.filter((a) => lifted.has(a));
}

export type DetachOutcome =
	| { readonly status: "detached"; readonly link: Link }
	| { readonly status: "refused"; readonly code: "NOT_FOUND" | "FORBIDDEN" | "UNAVAILABLE" };

/**
 * Bounded detach. The stored link is resolved by `(authenticatedTenant, linkId)` inside the
 * transaction; authorization, the deletion and the target-revision bump all derive from that row,
 * never from endpoints the caller supplied. The actor needs both structural link permissions and
 * must structurally hold every action the link carries and every action its scope's denies would
 * stop forbidding: detaching can widen the audience beyond any declared universe.
 */
export function boundedDetach(
	w: World,
	request: { actor: ResourceRef; tenant: string; linkId: string; now: number },
): DetachOutcome {
	const { actor, tenant, now } = request;
	if (!admitted(w, tenant)) return { status: "refused", code: "UNAVAILABLE" };
	const link = w.links.find((l) => l.tenant === tenant && l.id === request.linkId);
	if (!link) return { status: "refused", code: "NOT_FOUND" };
	if (
		!visible(w, actor, tenant, link.target, "document:read", now) ||
		!visible(w, actor, tenant, link.scope, "space:read", now)
	)
		return { status: "refused", code: "NOT_FOUND" };
	if (
		!allowedStructurally(w, tenant, actor, "document:link", link.target, now) ||
		!allowedStructurally(w, tenant, actor, "space:link", link.scope, now)
	)
		return { status: "refused", code: "FORBIDDEN" };
	for (const action of new Set([...link.mask, ...liftedDenies(w, link)]))
		if (!allowedStructurally(w, tenant, actor, `document:${action}`, link.target, now))
			return { status: "refused", code: "FORBIDDEN" };
	detach(w, link);
	return { status: "detached", link };
}

/**
 * Rejected design: authorize the endpoints the caller names, then delete by id. A caller who may
 * link its own pair deletes somebody else's link.
 */
export function naiveDetachByClaimedEndpoints(
	w: World,
	actor: ResourceRef,
	tenant: string,
	claimed: { id: string; target: ResourceRef; scope: ResourceRef },
	now: number,
): { status: "detached" } | { status: "refused" } {
	if (
		!allowedStructurally(w, tenant, actor, "document:link", claimed.target, now) ||
		!allowedStructurally(w, tenant, actor, "space:link", claimed.scope, now)
	)
		return { status: "refused" };
	const victim = w.links.find((l) => l.id === claimed.id);
	if (victim) detach(w, victim);
	return { status: "detached" };
}

let linkCounter = 0;

/** Store a link without any authorization (fixtures and the rejected designs use it). */
export function attach(
	w: World,
	target: ResourceRef,
	scope: ResourceRef,
	mask: readonly DocumentAction[],
	options: { naiveStore?: boolean; tenant?: string; scopeTenant?: string; expiresAt?: number } = {},
): { status: "attached"; link: Link } {
	const tenant = options.tenant ?? onlyTenant(w, target);
	const scopeTenant = options.scopeTenant ?? tenant;
	const s = stored(w, scopeTenant, scope);
	const t = stored(w, tenant, target);
	const link: Link = {
		id: `link-${++linkCounter}`,
		tenant,
		target,
		scope,
		scopeTenant,
		...(options.naiveStore || !s ? {} : { scopeIncarnation: s.incarnation }),
		...(options.naiveStore || !t ? {} : { targetIncarnation: t.incarnation }),
		mask,
		...(options.expiresAt === undefined ? {} : { expiresAt: options.expiresAt }),
	};
	w.links.push(link);
	w.linkSetVersion.set(tkey(tenant, target), (w.linkSetVersion.get(tkey(tenant, target)) ?? 0) + 1);
	if (t) t.revision++;
	return { status: "attached", link };
}

/** Delete a stored link; the bump goes to the stored row's own target. */
export function detach(w: World, link: Link): void {
	const storedLink = w.links.find((l) => l.id === link.id);
	if (!storedLink) return;
	w.links = w.links.filter((l) => l.id !== storedLink.id);
	const k = tkey(storedLink.tenant, storedLink.target);
	w.linkSetVersion.set(k, (w.linkSetVersion.get(k) ?? 0) + 1);
	const t = stored(w, storedLink.tenant, storedLink.target);
	if (t) t.revision++;
}

export type PreflightResult =
	| { readonly status: "unavailable" }
	| { readonly status: "decided"; readonly widened: ResourceRef[] };

/**
 * The move-style audience preflight over an explicit finite subject universe: subjects allowed
 * after but not before. It says nothing about subjects outside the universe, and if either world
 * is unavailable for any declared subject the whole preflight is unavailable: never "no
 * widening".
 */
export function universePreflight(
	before: World,
	after: World,
	universe: readonly ResourceRef[],
	request: { tenant: string; permission: Permission; target: ResourceRef; now: number },
): PreflightResult {
	const widened: ResourceRef[] = [];
	for (const subject of universe) {
		const b = boundedDecision(before, { ...request, subject });
		const a = boundedDecision(after, { ...request, subject });
		if (a.status === "unavailable" || b.status === "unavailable") return { status: "unavailable" };
		if (a.decision.allowed && !b.decision.allowed) widened.push(subject);
	}
	return { status: "decided", widened };
}

/** Rejected design: an unavailable decision counts as "not allowed". */
export function collapsingPreflight(
	before: World,
	after: World,
	universe: readonly ResourceRef[],
	request: { tenant: string; permission: Permission; target: ResourceRef; now: number },
): ResourceRef[] {
	const allowed = (w: World, subject: ResourceRef) => {
		const d = boundedDecision(w, { ...request, subject });
		return d.status === "decided" && d.decision.allowed;
	};
	return universe.filter((s) => allowed(after, s) && !allowed(before, s));
}

export function cloneWorld(w: World): World {
	return {
		resources: new Map([...w.resources].map(([k, v]) => [k, { ...v }])),
		memberships: w.memberships.map((m) => ({ ...m })),
		links: [...w.links],
		linkSetVersion: new Map(w.linkSetVersion),
		generation: w.generation,
		admissions: new Map([...w.admissions].map(([k, v]) => [k, { ...v }])),
	};
}

// ---------------------------------------------------------------------------------------------
// Reaching-allow inventory (activation, policy publish, custom-role reconfiguration)

/** True when a row's role allows some document action through `"descendants"` reach. */
export function reachingAllow(m: Membership): boolean {
	return (
		m.appliesTo === "descendants" &&
		policy.roles[m.role].rules.some(
			(rule) => rule.effect === "allow" && rule.permission.startsWith("document:"),
		)
	);
}

export interface Inventory {
	readonly tenant: string;
	/** The policy/configuration generation the inventory read. */
	readonly generation: number;
	/** Blocking membership ids, code-unit order. */
	readonly blocking: readonly string[];
}

/**
 * The inventory. `structureOnly` scans only scopes that are structural parents (the rejected
 * design: it misses a link scope with no children); `liveOnly` skips expired rows (rejected: an
 * expired renewable row comes back without a new insert). The bounded inventory scans every
 * structural parent and every scope of a link-scope type, expired rows included.
 */
export function inventory(
	w: World,
	tenant: string,
	now: number,
	options: { structureOnly?: boolean; liveOnly?: boolean } = {},
): Inventory {
	const resources = [...w.resources.values()].filter((r) => r.tenant === tenant);
	const parents = new Set(resources.flatMap((r) => (r.parent ? [key(r.parent)] : [])));
	const scanned = resources.filter(
		(r) => parents.has(key(r.ref)) || (!options.structureOnly && r.ref.type === "space"),
	);
	const blocking = scanned
		.flatMap((r) => storedMemberships(w, tenant, r.ref))
		.filter((m) => !options.liveOnly || live(m, now))
		.filter(reachingAllow)
		.map((m) => m.id)
		.sort(codeUnitCompare);
	return { tenant, generation: w.generation, blocking };
}

/** Activation: refuses on any blocking row or an inventory from another generation. */
export function activate(
	w: World,
	inv: Inventory,
): { status: "active" } | { status: "refused"; code: "REACHING_ALLOW" | "STALE_INVENTORY" } {
	if (inv.generation !== w.generation) return { status: "refused", code: "STALE_INVENTORY" };
	if (inv.blocking.length > 0) return { status: "refused", code: "REACHING_ALLOW" };
	w.admissions.set(inv.tenant, { status: "active", generation: w.generation });
	return { status: "active" };
}

/** A policy publish or custom-role change: a new generation; every admission must re-activate. */
export function reconfigure(w: World): void {
	w.generation++;
}

export function beginBuilding(w: World, tenant: string): void {
	w.admissions.set(tenant, { status: "building", generation: w.generation });
}
