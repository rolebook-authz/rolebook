import { definePolicy, type ResourceRef, trustedResource } from "@rolebook/core";
import {
	type CreateSharingOptions,
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	type InspectionAuditEvent,
	type InspectionAuditSink,
	type InspectionLimiter,
	type MemorySharingAdapter,
	type SharingAdapter,
	type SharingClock,
	type SharingResourceConfigurations,
	type TenantIdentityAdapter,
	type TenantPrincipal,
} from "../src/index.js";
import { type InspectionSeam, setInspectionSeamForTesting } from "../src/inspection.js";

export const tenantId = "workspace-a";
export const otherTenant = "workspace-b";
export const owner = Object.freeze({ type: "user", id: "owner" });
export const auditor = Object.freeze({ type: "user", id: "auditor" });
export const manager = Object.freeze({ type: "user", id: "manager" });
export const editor = Object.freeze({ type: "user", id: "editor" });
export const viewer = Object.freeze({ type: "user", id: "viewer" });
export const blocked = Object.freeze({ type: "user", id: "blocked" });
export const carol = Object.freeze({ type: "user", id: "carol" });
export const stranger = Object.freeze({ type: "user", id: "stranger" });
export const ghost = Object.freeze({ type: "user", id: "ghost" });
export const design = Object.freeze({ type: "team", id: "design" });
export const project = Object.freeze({ type: "project", id: "project-a" });
export const missing = Object.freeze({ type: "project", id: "project-missing" });
export const HOUR = 60 * 60 * 1_000;
export const START = Date.parse("2025-01-01T00:00:00.000Z");

/** Literals that must never appear in an inspection result or audit event. */
export const SECRETS = Object.freeze({
	condition: "SENTINEL-CONDITION-LITERAL-7f3a",
	department: "SENTINEL-DEPARTMENT-91c2",
	resourceNote: "SENTINEL-RESOURCE-NOTE-5d10",
	email: "sentinel-viewer@secret.example",
	fieldPattern: "SENTINELFIELDPATTERN",
});

export const policy = definePolicy({
	resources: {
		project: { actions: ["read", "update", "inspect", "manage_members", "manage_invitations"] },
	},
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_auditor: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:inspect" },
			],
		},
		project_manager: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:manage_members" },
			],
		},
		project_editor: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{
					effect: "allow",
					permission: "project:update",
					fields: ["title", "body.*", `${SECRETS.fieldPattern}.**`],
				},
				{
					effect: "deny",
					permission: "project:update",
					where: { fact: "resource.stage", operator: "equals", value: SECRETS.condition },
				},
			],
		},
		project_viewer: {
			scope: "project",
			rules: [
				{
					effect: "allow",
					permission: "project:read",
					where: {
						all: [
							{ fact: "subject.department", operator: "equals", value: SECRETS.department },
							{ not: { fact: "resource.archived", operator: "equals", value: true } },
						],
					},
				},
			],
		},
		/** May manage members, and so inspect by default, but holds no action permission. */
		project_steward: {
			scope: "project",
			rules: [{ effect: "allow", permission: "project:manage_members" }],
		},
		project_blocked: {
			scope: "project",
			rules: [{ effect: "deny", permission: "project:read" }],
		},
	},
});

type Resolver = (input: {
	readonly tenantId: string;
	readonly subject: ResourceRef;
}) => unknown | Promise<unknown>;

export interface AuditRecord {
	readonly event: InspectionAuditEvent;
	readonly signal: AbortSignal;
}

export interface LimiterRecord {
	readonly input: Parameters<InspectionLimiter["acquire"]>[0];
}

export interface SetupOptions {
	readonly inspect?: "project:inspect" | "project:read";
	readonly inspection?: false | CreateSharingOptions["inspection"];
	readonly seam?: Partial<InspectionSeam>;
	readonly clock?: SharingClock;
	readonly withAdapter?: (memory: MemorySharingAdapter) => SharingAdapter;
	readonly memberships?: readonly {
		readonly subject: ResourceRef;
		readonly role: string;
		readonly expiresAt?: Date;
	}[];
	readonly resourceAttributes?: Readonly<Record<string, unknown>>;
}

export function deferred<T = void>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((done, fail) => {
		resolve = done;
		reject = fail;
	});
	return { promise, resolve, reject };
}

/** A manual monotonic clock and timer, so deadline tests never wait in real time. */
export function manualTime() {
	let now = 0;
	const timers: { at: number; callback: () => void; cancelled: boolean }[] = [];
	const scheduled: number[] = [];
	return {
		scheduled,
		/** Move the monotonic reading without running any timer. */
		set(value: number) {
			now = value;
		},
		/** Run every pending timer now, whatever the monotonic reading says. */
		fire() {
			for (const timer of timers) {
				if (!timer.cancelled) {
					timer.cancelled = true;
					timer.callback();
				}
			}
		},
		seam: {
			monotonicNow: () => now,
			schedule: (milliseconds: number, callback: () => void) => {
				scheduled.push(milliseconds);
				const timer = { at: now + milliseconds, callback, cancelled: false };
				timers.push(timer);
				return () => {
					timer.cancelled = true;
				};
			},
		} satisfies Partial<InspectionSeam>,
		advance(milliseconds: number) {
			now += milliseconds;
			for (const timer of timers) {
				if (!timer.cancelled && timer.at <= now) {
					timer.cancelled = true;
					timer.callback();
				}
			}
		},
		pending: () => timers.filter((timer) => !timer.cancelled).length,
	};
}

/** Let every queued microtask and promise reaction run. */
export async function flush(rounds = 20): Promise<void> {
	for (let round = 0; round < rounds; round += 1) await Promise.resolve();
}

export function setupInspection(options: SetupOptions = {}) {
	const wall = START;
	const clockCalls = { count: 0 };
	const clock: SharingClock = options.clock ?? {
		now: () => {
			clockCalls.count += 1;
			return new Date(wall);
		},
	};
	const adapterClock: SharingClock = { now: () => new Date(wall) };
	const memory = createMemorySharingAdapter({ clock: adapterClock });
	memory.seed({
		tenantId,
		resourceId: project.id,
		resource: trustedResource(project, [], {
			stage: "draft",
			archived: false,
			note: SECRETS.resourceNote,
		}),
		owner,
		memberships: options.memberships ?? [
			{ subject: auditor, role: "auditor" },
			{ subject: manager, role: "manager" },
			{ subject: editor, role: "editor" },
			{ subject: viewer, role: "viewer" },
			{ subject: blocked, role: "blocked" },
			{ subject: design, role: "viewer" },
		],
	});
	memory.seed({
		tenantId: otherTenant,
		resourceId: "project-b",
		resource: trustedResource({ type: "project", id: "project-b" }),
		owner,
	});
	const reads = { count: 0 };
	const base = options.withAdapter?.(memory) ?? memory;
	const adapter: SharingAdapter = {
		...base,
		readAccess: (input) => {
			reads.count += 1;
			return base.readAccess(input);
		},
	};
	const resolved: ResourceRef[] = [];
	const overrides = new Map<string, Resolver>();
	const eligible = new Set(["owner", "auditor", "manager", "editor", "viewer", "blocked", "carol"]);
	eligible.add("stranger");
	const groups = new Map<string, readonly ResourceRef[]>([["carol", [design]]]);
	const subjectAttributes = new Map<string, Readonly<Record<string, unknown>>>([
		["viewer", { department: SECRETS.department }],
		["carol", { department: SECRETS.department }],
	]);
	const defaultPrincipal = (input: {
		readonly tenantId: string;
		readonly subject: ResourceRef;
	}): TenantPrincipal => {
		const attributes = subjectAttributes.get(input.subject.id);
		const memberGroups = groups.get(input.subject.id);
		return {
			eligible:
				input.tenantId === tenantId &&
				(input.subject.type === "team" || eligible.has(input.subject.id)),
			subject: {
				type: input.subject.type,
				id: input.subject.id,
				...(attributes ? { attributes } : {}),
			},
			tenantScope: { type: "orgscope", id: input.tenantId },
			assignments: [],
			attributes: { email: SECRETS.email },
			...(memberGroups ? { groups: memberGroups } : {}),
			...(input.subject.type === "team" ? { group: true } : {}),
		};
	};
	const identity: TenantIdentityAdapter = {
		async resolvePrincipal(input) {
			resolved.push(input.subject);
			const override = overrides.get(`${input.subject.type}:${input.subject.id}`);
			return (override ? await override(input) : defaultPrincipal(input)) as TenantPrincipal;
		},
		async matchesInvitationRecipient() {
			return false;
		},
	};
	const audits: AuditRecord[] = [];
	const limits: LimiterRecord[] = [];
	const releases = { count: 0 };
	const audit: InspectionAuditSink = {
		async append(event, { signal }) {
			audits.push({ event, signal });
		},
	};
	const limiter: InspectionLimiter = {
		async acquire(input) {
			limits.push({ input });
			return {
				allowed: true,
				release: () => {
					releases.count += 1;
				},
			};
		},
	};
	const definition = defineSharing({
		policy,
		resources: {
			project: {
				memberRoles: {
					auditor: "project_auditor",
					manager: "project_manager",
					editor: "project_editor",
					viewer: "project_viewer",
					blocked: "project_blocked",
				},
				ownershipRole: "project_owner",
				actions: { read: "project:read", update: "project:update" },
				management: {
					members: "project:manage_members",
					invitations: "project:manage_invitations",
					ownership: "project:manage_members",
					...(options.inspect ? { inspect: options.inspect } : {}),
				},
				adapter,
			},
		},
	});
	const inspection =
		options.inspection === false ? undefined : (options.inspection ?? { audit, limiter });
	const sharingOptions: CreateSharingOptions<SharingResourceConfigurations> = {
		definition,
		identity,
		invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		clock,
		...(inspection === undefined ? {} : { inspection }),
	};
	if (options.seam) setInspectionSeamForTesting(sharingOptions, options.seam);
	const sharing = createSharing(sharingOptions);
	const tenant = (actor: ResourceRef = owner, tenant = tenantId) =>
		sharing.forTenant({ tenantId: tenant, actor });
	const explainAs = (actor: ResourceRef, input: unknown) =>
		tenant(actor).explain(input as Parameters<ReturnType<typeof tenant>["explain"]>[0]);
	return {
		sharing,
		sharingOptions,
		definition,
		memory,
		identity,
		audit,
		limiter,
		audits,
		limits,
		releases,
		resolved,
		overrides,
		eligible,
		groups,
		subjectAttributes,
		reads,
		clockCalls,
		tenant,
		explainAs,
	};
}

/** Every object reachable from `value` is frozen. */
export function deeplyFrozen(value: unknown): boolean {
	if (value === null || typeof value !== "object") return true;
	if (!Object.isFrozen(value)) return false;
	return Object.values(value).every(deeplyFrozen);
}

/** Every key name used anywhere in `value`. */
export function keysOf(value: unknown, into = new Set<string>()): Set<string> {
	if (value !== null && typeof value === "object") {
		for (const [key, child] of Object.entries(value)) {
			if (!Array.isArray(value)) into.add(key);
			keysOf(child, into);
		}
	}
	return into;
}
