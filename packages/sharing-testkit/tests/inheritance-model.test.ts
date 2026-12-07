/**
 * Runs every inherited-access contract case against a small reference model of the contract's
 * semantics (test code only). The real adapters run the same cases in their own packages
 * (`inheritance-contract.integration.test.ts` in sharing-postgres and sharing-sqlite); this model
 * keeps the cases themselves executable, and consistent, inside the testkit's own suite.
 *
 * The model: a per-tenant forest with parent links and derived subtree heights, memberships with
 * expiry, owners, the contract policy's rules (deny wins, `type:*` wildcards, `self` and
 * `descendants` scopes), owner recovery that omits only the target's own rows, and the fail-closed
 * walks (missing, foreign, repeated or over-deep links, impossible heights, ancestors without an
 * owner, unknown labels) as `HierarchyUnavailableError("corrupt")`.
 */
import { describe, test } from "bun:test";
import { HierarchyUnavailableError } from "@rolebook/sharing";
import {
	type SharingInheritanceContractFixture,
	sharingInheritanceContract,
	sharingInheritanceContractIdentityAssignments,
	sharingInheritanceContractPolicy,
	sharingInheritanceContractResources,
	sharingInheritanceContractSubjects,
	sharingInheritanceContractTenants,
} from "../src/index.js";

type Ref = { readonly type: string; readonly id: string };
type Rule = { readonly effect: "allow" | "deny"; readonly permission: string };
interface Node {
	parent: Ref | null;
	owner: Ref | undefined;
	height?: number;
}
interface Membership {
	readonly scope: Ref;
	readonly subject: Ref;
	readonly role: string;
	readonly expiresAt?: Date;
}

const MAX_ANCESTORS = 16;
const { operator } = sharingInheritanceContractSubjects;
const roles = sharingInheritanceContractPolicy.roles as unknown as Record<
	string,
	{ readonly scope: string; readonly rules: readonly Rule[] }
>;
const same = (a: Ref | null | undefined, b: Ref | null | undefined) =>
	a != null && b != null && a.type === b.type && a.id === b.id;
const keyOf = (ref: Ref) => `${ref.type}:${ref.id}`;
const corrupt = () => new HierarchyUnavailableError("corrupt");
const matches = (rule: string, permission: string) =>
	rule === permission || (rule.endsWith(":*") && permission.startsWith(rule.slice(0, -1)));

function createModel(): SharingInheritanceContractFixture {
	const nodes = new Map<string, Map<string, Node>>();
	const members = new Map<string, Membership[]>();
	const unplaced = new Map<string, Set<string>>();
	const enrollment = new Map<string, "enrolled" | "active">();
	/** Tenant custom roles: tenant → type → label → policy-shaped rules. */
	const custom = new Map<string, Map<string, Map<string, readonly Rule[]>>>();
	for (const tenant of [
		sharingInheritanceContractTenants.primary,
		sharingInheritanceContractTenants.secondary,
	]) {
		enrollment.set(tenant, "active");
	}
	const tenantNodes = (tenant: string) => {
		let map = nodes.get(tenant);
		if (!map) nodes.set(tenant, (map = new Map()));
		return map;
	};
	const tenantMembers = (tenant: string) => {
		let list = members.get(tenant);
		if (!list) members.set(tenant, (list = []));
		return list;
	};
	const height = (tenant: string, ref: Ref): number => {
		const node = tenantNodes(tenant).get(keyOf(ref));
		if (node?.height !== undefined) return node.height;
		let deepest = 0;
		for (const [key, child] of tenantNodes(tenant))
			if (same(child.parent, ref)) {
				const [type = "", id = ""] = key.split(":");
				deepest = Math.max(deepest, 1 + height(tenant, { type, id }));
			}
		return deepest;
	};
	/** The stored chain, target first, validated like the adapters' inherited read. */
	const chain = (tenant: string, target: Ref): Ref[] => {
		const map = tenantNodes(tenant);
		if (!map.has(keyOf(target))) throw new Error("missing");
		const rows: Ref[] = [];
		let current: Ref | null = target;
		while (current) {
			const node = map.get(keyOf(current));
			if (!node || rows.some((row) => same(row, current))) throw corrupt();
			rows.push(current);
			if (rows.length > MAX_ANCESTORS + 1) throw corrupt();
			current = node.parent;
		}
		for (const [index, ref] of rows.entries()) {
			const stored = height(tenant, ref);
			if (stored < index || rows.length - 1 - index + stored > MAX_ANCESTORS) throw corrupt();
			if (index > 0 && map.get(keyOf(ref))?.owner === undefined) throw corrupt();
		}
		return rows;
	};

	function sharingFor(configuration: typeof sharingInheritanceContractResources) {
		const labels = (type: string): Record<string, string> =>
			(configuration as unknown as Record<string, { memberRoles: Record<string, string> }>)[type]
				?.memberRoles ?? {};
		const roleRules = (
			tenant: string,
			type: string,
			label: string,
		): readonly Rule[] | undefined => {
			const customRules = custom.get(tenant)?.get(type)?.get(label);
			if (customRules) return customRules;
			const role = labels(type)[label];
			return role === undefined ? undefined : (roles[role]?.rules ?? []);
		};
		const mismatched =
			JSON.stringify(configuration) !== JSON.stringify(sharingInheritanceContractResources);
		const live = (membership: Membership) =>
			membership.expiresAt === undefined || membership.expiresAt.getTime() > Date.now();
		/** Every rule reaching `actor` on `target`, `recovery` leaving out the target's own rows. */
		const rules = (tenant: string, actor: Ref, target: Ref, recovery = false, everyone = false) => {
			if (mismatched) throw new HierarchyUnavailableError("policy_incompatible");
			const rows = chain(tenant, target);
			const collected: Rule[] = [];
			const assignments = sharingInheritanceContractIdentityAssignments(actor);
			for (const assignment of assignments) {
				const position = rows.findIndex((row) => same(row, assignment.scope.resource));
				if (
					(assignment.scope.appliesTo === "self" && position === 0) ||
					(assignment.scope.appliesTo === "descendants" && position > 0)
				)
					collected.push(...(roles[assignment.role]?.rules ?? []));
			}
			const node = tenantNodes(tenant).get(keyOf(target));
			if (same(node?.owner, actor)) collected.push(...(roles[`${target.type}_owner`]?.rules ?? []));
			for (const membership of tenantMembers(tenant)) {
				const position = rows.findIndex((row) => same(row, membership.scope));
				if (position < 0) continue;
				const granted = roleRules(tenant, membership.scope.type, membership.role);
				const relevant = same(membership.subject, actor);
				if (!granted && (relevant || everyone)) throw corrupt();
				if (!relevant || !live(membership) || (recovery && position === 0) || !granted) continue;
				collected.push(...granted);
			}
			return collected;
		};
		const decide = (collected: readonly Rule[], permission: string) =>
			!collected.some((rule) => rule.effect === "deny" && matches(rule.permission, permission)) &&
			collected.some((rule) => rule.effect === "allow" && matches(rule.permission, permission));
		const actionsOf = (type: string) =>
			Object.keys(
				(sharingInheritanceContractResources as unknown as Record<string, { actions: object }>)[
					type
				]?.actions ?? {},
			);
		return {
			customRoles: {
				async list() {
					return { ok: true, revision: "0" };
				},
				async define(input: {
					tenantId: string;
					resourceType: string;
					name: string;
					rules: readonly Rule[];
				}) {
					let byType = custom.get(input.tenantId);
					if (!byType) custom.set(input.tenantId, (byType = new Map()));
					let byLabel = byType.get(input.resourceType);
					if (!byLabel) byType.set(input.resourceType, (byLabel = new Map()));
					byLabel.set(input.name, input.rules);
					return { ok: true };
				},
			},
			forTenant({ tenantId, actor }: { readonly tenantId: string; readonly actor: Ref }) {
				// Contract types reach a recursive type: a tenant that is not enrolled is refused by type.
				if (!enrollment.has(tenantId))
					return new Proxy(
						{},
						{
							get: () => async () => {
								throw new HierarchyUnavailableError("not_enrolled");
							},
						},
					) as never;
				// A definition other than the enabled one is refused on every path, first.
				if (mismatched)
					return new Proxy(
						{},
						{
							get: () => async () => {
								throw new HierarchyUnavailableError("policy_incompatible");
							},
						},
					) as never;
				const exists = (resource: Ref) => tenantNodes(tenantId).has(keyOf(resource));
				const allowed = (resource: Ref, action: string) =>
					decide(rules(tenantId, actor, resource), `${resource.type}:${action}`);
				const documents = () =>
					[...tenantNodes(tenantId).keys()]
						.filter((key) => key.startsWith("document:"))
						.map((key) => ({ type: "document", id: key.slice("document:".length) }))
						.sort((a, b) => (a.id < b.id ? -1 : 1));
				return {
					async authorize({ resource, action }: { resource: Ref; action: string }) {
						if (!exists(resource)) return { allowed: false, code: "NOT_FOUND_OR_DENIED" };
						const ok = allowed(resource, action);
						return { allowed: ok, code: ok ? "ALLOWED" : "FORBIDDEN" };
					},
					async permissions({ resource }: { resource: Ref }) {
						return Object.fromEntries(
							actionsOf(resource.type).map((a) => [a, allowed(resource, a)]),
						);
					},
					async describeAccess({ resource }: { resource: Ref }) {
						if (!exists(resource) || !allowed(resource, "manage"))
							return { ok: false, code: "NOT_FOUND_OR_DENIED" };
						const rows = chain(tenantId, resource);
						rules(tenantId, actor, resource, false, true);
						const inherited = tenantMembers(tenantId)
							.map((membership) => ({
								membership,
								depth: rows.findIndex((row) => same(row, membership.scope)),
							}))
							.filter(({ membership, depth }) => depth > 0 && live(membership))
							.sort(
								(a, b) =>
									a.depth - b.depth || (a.membership.subject.id < b.membership.subject.id ? -1 : 1),
							)
							.map(({ membership, depth }) => ({
								from: membership.scope,
								depth,
								subject: membership.subject,
								role: membership.role,
							}));
						return { ok: true, code: "DESCRIBED", access: { resource, inherited } };
					},
					async listAccessible({ action }: { action: string }) {
						return {
							resources: documents()
								.filter((resource) => allowed(resource, action))
								.map((resource) => ({ resource })),
						};
					},
					async listAccess() {
						return {
							resources: documents()
								.map((resource) => ({
									resource,
									allowed: Object.fromEntries(
										actionsOf("document").map((a) => [a, allowed(resource, a)]),
									),
								}))
								.filter((entry) => Object.values(entry.allowed).some(Boolean)),
						};
					},
					async execute(command: {
						kind: string;
						resource: Ref;
						subject: Ref;
						role?: string;
						expiresAt?: Date;
					}) {
						const node = tenantNodes(tenantId).get(keyOf(command.resource));
						if (!node) return { ok: false, code: "NOT_FOUND_OR_DENIED" };
						if (same(command.subject, actor)) return { ok: false, code: "SELF_PROMOTION" };
						if (command.kind === "grantRole" && same(command.subject, node.owner))
							return { ok: false, code: "OWNER_TRANSFER_REQUIRED" };
						const recovery = command.kind === "revokeMember" && same(node.owner, actor);
						const permission = `${command.resource.type}:manage`;
						if (!decide(rules(tenantId, actor, command.resource, recovery), permission))
							return { ok: false, code: "FORBIDDEN" };
						const list = tenantMembers(tenantId);
						const index = list.findIndex(
							(membership) =>
								same(membership.scope, command.resource) &&
								same(membership.subject, command.subject),
						);
						if (index >= 0) list.splice(index, 1);
						if (command.kind === "grantRole")
							list.push({
								scope: command.resource,
								subject: command.subject,
								role: command.role ?? "",
								...(command.expiresAt ? { expiresAt: command.expiresAt } : {}),
							});
						return { ok: true, code: "APPLIED" };
					},
				};
			},
		};
	}

	const canPlace = (tenant: string, actor: Ref, parent: Ref | null) =>
		sharingInheritanceContractIdentityAssignments(actor).some(
			(assignment) =>
				assignment.role === "tenant_operator" ||
				(parent !== null &&
					(() => {
						try {
							return chain(tenant, parent).some((row) => same(row, assignment.scope.resource));
						} catch {
							return false;
						}
					})()),
		);
	const createAs = async (actor: Ref, tenant: string, resource: Ref, parent: Ref | null) => {
		if (!canPlace(tenant, actor, parent)) return { status: "denied" };
		const map = tenantNodes(tenant);
		if (parent && chain(tenant, parent).length >= MAX_ANCESTORS + 1) return { status: "too_deep" };
		map.set(keyOf(resource), { parent, owner: actor });
		return { status: "applied" };
	};
	const control = (tenant: string, actor: Ref) => {
		const authorized = same(actor, operator);
		return {
			async enroll() {
				if (!authorized) return { status: "denied" };
				if ((unplaced.get(tenant)?.size ?? 0) > 0) return { status: "unlinked_resources" };
				enrollment.set(tenant, "enrolled");
				return { status: "enrolled" };
			},
			async activate() {
				if (!authorized) return { status: "denied" };
				enrollment.set(tenant, "active");
				return { status: "activated" };
			},
			async releaseQuarantine() {
				return { status: authorized ? "not_enrolled" : "denied" };
			},
			async repairHeights() {
				return { status: authorized ? "repaired" : "denied" };
			},
		};
	};

	return {
		sharing: sharingFor(sharingInheritanceContractResources) as never,
		createAs,
		async create(tenant, resource, parent) {
			const result = await createAs(operator, tenant, resource, parent);
			if (result.status !== "applied") throw new Error(`create ${resource.id}: ${result.status}`);
		},
		async move(tenant, resource, parent) {
			const node = tenantNodes(tenant).get(keyOf(resource));
			if (!node) throw new Error("missing");
			node.parent = parent;
		},
		async delete(tenant, resource) {
			tenantNodes(tenant).delete(keyOf(resource));
			members.set(
				tenant,
				tenantMembers(tenant).filter((membership) => !same(membership.scope, resource)),
			);
		},
		async corruptParent(tenant, resource, parent) {
			const node = tenantNodes(tenant).get(keyOf(resource));
			if (node) node.parent = parent;
		},
		async corruptHeight(tenant, resource, value) {
			const node = tenantNodes(tenant).get(keyOf(resource));
			if (node) node.height = value;
		},
		async removeOwnerRow(tenant, resource) {
			const node = tenantNodes(tenant).get(keyOf(resource));
			if (node) node.owner = undefined;
		},
		async insertRawMembership(tenant, scope, subject, role) {
			tenantMembers(tenant).push({ scope, subject, role });
		},
		async insertUnplacedResource(tenant, resource) {
			let set = unplaced.get(tenant);
			if (!set) unplaced.set(tenant, (set = new Set()));
			set.add(keyOf(resource));
		},
		control: control as never,
		async inventory() {
			return { status: "complete" };
		},
		async sharingWith(change) {
			return sharingFor(
				change(sharingInheritanceContractResources) as typeof sharingInheritanceContractResources,
			) as never;
		},
		async close() {},
	};
}

describe("inherited-access contract on the reference model", () => {
	for (const contractCase of sharingInheritanceContract({ create: async () => createModel() }))
		test(contractCase.name, () => contractCase.run(), 30_000);
});
