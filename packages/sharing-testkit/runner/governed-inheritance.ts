import { expect, test } from "bun:test";
import type { RolebookPolicy } from "@rolebook/core";
import type {
	GovernedSharing,
	SharingResourceConfigurations,
	VersionedResourceSharing,
	TenantContext,
} from "@rolebook/sharing";
import {
	sharingInheritanceContractPolicy,
	sharingInheritanceContractSubjects,
	sharingInheritanceContractTenants,
} from "@rolebook/sharing-testkit";
import { governanceMembershipWitnessId } from "@rolebook/sharing/internal/transaction-runtime";

import {
	createGovernanceFoundationRequest,
	governanceFoundationExecutionKey,
} from "../../sharing/src/governance-foundation-state.js";
import { governanceFoundationRequestInsert } from "../../sharing/src/governance-rehydrate.js";

/** Direct document invitations use a dedicated permission outside every ancestor template. */
export function safeGovernedPolicy(mixed = false) {
	const base = sharingInheritanceContractPolicy;
	const manager = {
		scope: "folder",
		rules: [
			...base.resources.folder.actions
				.filter((action) => action !== "edit")
				.map((action) => ({ effect: "allow", permission: `folder:${action}` })),
			...["read", "edit", "manage", "move"].map((action) => ({
				effect: "allow",
				permission: `document:${action}`,
			})),
		],
	};
	return {
		...base,
		resources: {
			...base.resources,
			folder: mixed ? { actions: base.resources.folder.actions } : base.resources.folder,
		},
		roles: {
			...base.roles,
			folder_viewer: { scope: "folder", rules: [{ effect: "allow", permission: "folder:read" }] },
			structure_admin: manager,
			folder_owner: manager,
			folder_manage_blocked: {
				scope: "folder",
				rules: [
					{ effect: "deny", permission: "folder:manage" },
					{ effect: "deny", permission: "document:manage" },
				],
			},
		},
	};
}

/** A durable request from before the tenant admitted inherited access. */
export function legacyTransferRow(tenantId: string, type: string, requestId: string) {
	const { bob, operator, alice } = sharingInheritanceContractSubjects;
	const result = createGovernanceFoundationRequest({
		tenantId,
		requestId,
		executionKey: governanceFoundationExecutionKey(tenantId, requestId),
		requester: bob,
		threshold: 1,
		deadline: Date.now() + 3600000,
		restoreEpoch: "epoch-1",
		policyRolePair: {
			policyRevision: "1",
			tenantRoleRevision: "0",
			governanceRuleId: "rule-1",
			governanceRuleRevision: "rev-1",
		},
		payload: {
			version: "rolebook.governance.request/1",
			command: "transferOwnership",
			tenantId,
			resource: { type, id: "legacy", incarnation: "old" },
			target: alice,
			prior: { kind: "ownership", owner: operator, ownershipRevision: "0" },
			formerOwner: { mode: "none" },
		},
	});
	const row = result.ok && governanceFoundationRequestInsert(result.request);
	if (!row) throw new Error("Invalid legacy ownership transfer fixture");
	return row;
}

type Sharing = VersionedResourceSharing<SharingResourceConfigurations>;
interface Fixture {
	seedProjectedGroup(): Promise<void>;
	bindOwnerTeam(): Promise<void>;

	restorePointer(digest: string): Promise<void>;
	flatAncestor(): unknown;
	retireOwner(): Promise<void>;
	refusalCode(id: string): Promise<string | null>;
	setAssignments(assignments: unknown, subject?: string): Promise<void>;
	seedMember(scope: string, subject: string, role: string): Promise<void>;
	readonly sharing: Sharing;
	restricted(optIn?: boolean): Promise<{
		runtime: Sharing;
		readmit(tenantId: string): Promise<void>;
		control: {
			forTenant(context: TenantContext): {
				enroll(input: { idempotencyKey: string }): Promise<unknown>;
				activate(input: { idempotencyKey: string }): Promise<unknown>;
			};
		};
	}>;
	lifecycle(state: "building" | "quarantined"): Promise<void>;
	legacyIds(name: string): string;
	definitionMismatch(): Promise<Sharing>;
	documentGovernance(actor?: { type: string; id: string }): Promise<GovernedSharing | undefined>;
	incarnation(type: string, tenantId: string, id: string): Promise<string>;
	governancePartyRows(): Promise<number>;
	governanceRows(): Promise<number>;
	close(): Promise<void>;
}

export function governedInheritanceContract(
	fixture: (options: {
		enrollPrimary?: boolean;
		governedResources?: boolean;
		mixed?: boolean;
		legacyTransfers?: boolean;
		safePolicy?: boolean;
		defaultGuard?: boolean;
		directFolderInvites?: boolean;
		projectedGroup?: boolean;
	}) => Promise<Fixture>,
	policy: RolebookPolicy,
	governanceRequestIds: (
		tenantId: string,
		actor: { type: string; id: string },
	) => (name: string) => string,
) {
	test("tenant role edits and global publishing enforce the invitation permission", async () => {
		const f = await fixture({ safePolicy: true });
		const { primary, secondary } = sharingInheritanceContractTenants;
		const actor = sharingInheritanceContractSubjects.operator;
		try {
			await expect(f.restricted("true" as never)).rejects.toThrow(TypeError);
			const { runtime } = await f.restricted();
			const role = {
				resourceType: "folder",
				name: "custom:reader" as const,
				template: "viewer",
				actor,
				expectedRevision: "0",
			};
			expect(
				await runtime.customRoles.define({
					...role,
					tenantId: primary,
					rules: [{ effect: "allow", permission: "document:manage" }],
				}),
			).toMatchObject({ ok: false, code: "CUSTOM_ROLE_INVALID" });
			expect(
				await runtime.customRoles.define({
					...role,
					tenantId: secondary,
					rules: [{ effect: "allow", permission: "document:read" }],
				}),
			).toMatchObject({ ok: true });
			expect(await runtime.customRoles.list({ tenantId: primary })).toMatchObject({
				revision: "0",
				roles: [],
			});
			const safeFolderRole = {
				scope: "folder",
				rules: [{ effect: "allow", permission: "folder:read" }],
			} as const;
			const safeRoles = {
				...policy.roles,
				folder_owner: safeFolderRole,
				structure_admin: safeFolderRole,
			};
			const conditional = {
				scope: "folder",
				rules: [
					{
						effect: "allow",
						permission: "document:*",
						where: { fact: "resource.visibility", operator: "equals", value: "private" },
					},
				],
			} as const;
			for (const roles of [
				{ ...safeRoles, folder_owner: conditional },
				{ ...safeRoles, folder_viewer: conditional },
				{
					...safeRoles,
					invitation_template: conditional,
					structure_admin: { scope: "folder", inherits: ["invitation_template"], rules: [] },
				},
				{ ...safeRoles, unused_template: conditional },
			]) {
				const candidate = await runtime.policies.saveDraft({ policy: { ...policy, roles }, actor });
				if (!candidate.ok) throw new Error(candidate.code);
				expect(
					await runtime.policies.publish({
						digest: candidate.digest,
						expectedGeneration: "1",
						actor,
					}),
				).toMatchObject({ ok: false, code: "DEFINITION_INCOMPATIBLE" });
			}
			const draft = await runtime.policies.saveDraft({ policy, actor });
			if (!draft.ok) throw new Error(draft.code);
			expect(
				await runtime.policies.publish({ digest: draft.digest, expectedGeneration: "1", actor }),
			).toMatchObject({ ok: false, code: "DEFINITION_INCOMPATIBLE" });
			expect(
				await f.sharing.policies.publish({ digest: draft.digest, expectedGeneration: "1", actor }),
			).toMatchObject({ ok: true });
		} finally {
			await f.close();
		}
	});
	test("an identity-assigned ancestor role in a later generation blocks activation, governance, issue and first acceptance", async () => {
		const f = await fixture({
			mixed: true,
			defaultGuard: true,
			directFolderInvites: true,
			enrollPrimary: true,
			governedResources: true,
		});
		const { primary, secondary } = sharingInheritanceContractTenants;
		const { operator, bob, alice, carol } = sharingInheritanceContractSubjects;
		const resource = { type: "folder", id: "r1" };
		const issue = {
			kind: "issueInvitation",
			resource,
			role: "viewer",
			recipient: { type: "subject", subject: alice },
			expiresAt: new Date(Date.now() + 3600000),
			idempotencyKey: "safe-invite",
		} as const;
		const { runtime, control, readmit } = await f.restricted();
		try {
			const badRole = {
				resourceType: "folder",
				name: "custom:inviter",
				template: "manager",
				rules: [{ effect: "allow", permission: "document:delete" }],
			} as const;
			const permissive = await f.restricted(true);
			expect(
				await permissive.runtime.customRoles.define({
					...badRole,
					tenantId: secondary,
					actor: operator,
					expectedRevision: "0",
				}),
			).toMatchObject({ ok: false, code: "CEILING_EXCEEDED" });
			expect(
				await runtime.customRoles.define({
					...badRole,
					tenantId: secondary,
					actor: operator,
					expectedRevision: "0",
				}),
			).toMatchObject({ ok: false, code: "CUSTOM_ROLE_INVALID" });
			expect(
				await runtime.customRoles.set?.({
					tenantId: secondary,
					actor: operator,
					expectedRevision: "0",
					roles: [badRole],
				}),
			).toMatchObject({ ok: false, code: "CUSTOM_ROLE_INVALID" });
			expect(
				await runtime.customRoles.define({
					resourceType: "folder",
					name: "custom:reader",
					template: "viewer",
					rules: [{ effect: "allow", permission: "folder:read" }],
					tenantId: primary,
					actor: operator,
					expectedRevision: "0",
				}),
			).toMatchObject({ ok: true });
			await readmit(primary);
			const as = (actor: typeof operator | typeof bob | typeof alice) =>
				runtime.forTenant({ tenantId: primary, actor });
			const tokenFor = async (subject: typeof bob | typeof alice, idempotencyKey: string) => {
				const issued = await as(operator).execute({
					...issue,
					recipient: { type: "subject", subject },
					idempotencyKey,
				} as never);
				expect(issued).toMatchObject({ ok: true });
				const token = (issued as { invitation?: { token: string } }).invitation?.token;
				if (!token) throw new Error("Missing invitation token");
				return token;
			};
			const token = await tokenFor(alice, "safe-invite");
			expect(
				await as(alice).execute({
					kind: "acceptInvitation",
					resource,
					token,
					idempotencyKey: "safe-accept",
				} as never),
			).toMatchObject({ ok: true });
			const id = governanceRequestIds(primary, bob)("safe-grant");
			const grant = {
				kind: "grantRole",
				requestId: id,
				resource: { ...resource, incarnation: await f.incarnation("folder", primary, "r1") },
				role: "viewer",
				target: carol,
				prior: { kind: "absent" },
				expiresAt: null,
			} as const;
			expect(await as(bob).governance?.request(grant)).toEqual({ status: "PENDING" });
			expect(await as(operator).governance?.approve(id)).toEqual({ status: "PENDING" });
			expect(await as(bob).governance?.apply(id)).toEqual({ status: "APPLIED" });
			const pending = await tokenFor(bob, "pending-invite");
			expect(
				await control
					.forTenant({ tenantId: secondary, actor: operator })
					.enroll({ idempotencyKey: "safe-enroll" }),
			).toMatchObject({ status: "enrolled" });
			const safe = safeGovernedPolicy(true);
			const candidate = {
				...safe,
				roles: {
					...safe.roles,
					workspace_admin: {
						scope: "folder",
						rules: [{ effect: "allow", permission: "document:delete" }],
					},
				},
			};
			const draft = await runtime.policies.saveDraft({
				policy: candidate as never,
				actor: operator,
			});
			if (!draft.ok) throw new Error(draft.code);
			const publication = { digest: draft.digest, expectedGeneration: "1", actor: operator };
			expect(await runtime.policies.publish(publication)).toMatchObject({
				ok: false,
				code: "DEFINITION_INCOMPATIBLE",
			});

			expect(await permissive.runtime.policies.publish(publication)).toMatchObject({ ok: true });
			await permissive.readmit(primary);
			await runtime.refresh();
			await f.setAssignments([
				{
					subject: carol,
					role: "workspace_admin",
					scope: { resource: { type: "folder", id: "r1" }, appliesTo: "descendants" },
				},
			]);
			for (const guarded of [{ runtime, control }, await f.restricted()]) {
				expect(
					await guarded.control
						.forTenant({ tenantId: secondary, actor: operator })
						.activate({ idempotencyKey: "unsafe-activate" })
						.catch((e: unknown) => e),
				).toMatchObject({ reason: "policy_incompatible" });
				expect(
					await guarded.runtime
						.forTenant({ tenantId: primary, actor: operator })
						.execute({ ...issue, idempotencyKey: "unsafe-issue" } as never),
				).toMatchObject({ ok: false, code: "FORBIDDEN" });
				expect(
					await guarded.runtime.forTenant({ tenantId: primary, actor: bob }).execute({
						kind: "acceptInvitation",
						resource,
						token: pending,
						idempotencyKey: "unsafe-accept",
					} as never),
				).toMatchObject({ ok: false, code: "INVITATION_UNAVAILABLE" });
				expect(
					await guarded.runtime.forTenant({ tenantId: primary, actor: bob }).governance?.request({
						...grant,
						requestId: governanceRequestIds(primary, bob)("unsafe-grant"),
					}),
				).toEqual({ status: "UNAVAILABLE" });
			}
			// An older publisher may already have installed a topology the SQL command map
			// cannot enroll. Every entry point must refuse that generation on load and refresh.
			const external = {
				...safe,
				resources: {
					...safe.resources,
					workspace: { actions: ["read"] },
					folder: { ...safe.resources.folder, parent: "workspace" },
				},
				roles: {
					...safe.roles,
					workspace_admin: {
						scope: "workspace",
						rules: [{ effect: "allow", permission: "document:delete" }],
					},
				},
			};
			const stored = await runtime.policies.saveDraft({
				policy: external as never,
				actor: operator,
			});
			if (!stored.ok) throw new Error(stored.code);
			await f.restorePointer(stored.digest);
			await f.setAssignments([
				{
					subject: carol,
					role: "workspace_admin",
					scope: { resource: { type: "workspace", id: "w1" }, appliesTo: "descendants" },
				},
			]);
			await runtime.refresh();
			for (const guarded of [{ runtime, control }, await f.restricted()]) {
				expect(
					await guarded.control
						.forTenant({ tenantId: secondary, actor: operator })
						.activate({ idempotencyKey: "unmanaged-activate" })
						.catch((e: unknown) => e),
				).toMatchObject({ reason: "policy_incompatible" });
				const owner = guarded.runtime.forTenant({ tenantId: primary, actor: operator });
				const recipient = guarded.runtime.forTenant({ tenantId: primary, actor: bob });
				expect(
					await owner
						.execute({ ...issue, idempotencyKey: "unmanaged-issue" } as never)
						.catch((e: unknown) => e),
				).toMatchObject({ reason: "policy_incompatible" });
				expect(
					await recipient
						.execute({
							kind: "acceptInvitation",
							resource,
							token: pending,
							idempotencyKey: "unmanaged-accept",
						} as never)
						.catch((e: unknown) => e),
				).toMatchObject({ reason: "policy_incompatible" });
				expect(
					await recipient.governance?.request({
						...grant,
						requestId: governanceRequestIds(primary, bob)("unmanaged-grant"),
					}),
				).toEqual({ status: "UNAVAILABLE" });
			}
		} finally {
			await f.close();
		}
	});
	test("current tenant policy gates admission, governed requests, issue and first acceptance", async () => {
		const f = await fixture({
			enrollPrimary: true,
			governedResources: true,
		});
		const { primary: tenantId, secondary } = sharingInheritanceContractTenants;
		const { operator, alice, bob } = sharingInheritanceContractSubjects;
		try {
			const { runtime, control } = await f.restricted();
			expect(
				await control
					.forTenant({ tenantId: secondary, actor: operator })
					.enroll({ idempotencyKey: "unsafe-enroll" })
					.catch((error: unknown) => error),
			).toMatchObject({ reason: "policy_incompatible" });
			const customRole = {
				tenantId: secondary,
				resourceType: "folder",
				actor: operator,
				expectedRevision: "0",
				name: "custom:inviter" as const,
				template: "manager",
				rules: [{ effect: "allow" as const, permission: "document:manage" }],
			};
			expect(await runtime.customRoles.define(customRole)).toMatchObject({
				ok: false,
				code: "CUSTOM_ROLE_INVALID",
			});
			expect(
				await runtime.customRoles.set?.({
					tenantId: secondary,
					actor: operator,
					expectedRevision: "0",
					roles: [
						{
							resourceType: customRole.resourceType,
							name: customRole.name,
							template: customRole.template,
							rules: customRole.rules,
						},
					],
				}),
			).toMatchObject({ ok: false, code: "CUSTOM_ROLE_INVALID" });
			const resource = { type: "folder", id: "r1" };
			const issue = {
				kind: "issueInvitation" as const,
				resource,
				recipient: { type: "subject" as const, subject: alice },
				role: "viewer",
				expiresAt: new Date(Date.now() + 3600000),
				idempotencyKey: "allowed-issue",
			};
			const owner = f.sharing.forTenant({ tenantId, actor: operator });
			const issued = await owner.execute(issue as never);
			expect(issued).toMatchObject({ ok: true });
			const token = (issued as { invitation?: { token: string } }).invitation?.token;
			if (!token) throw new Error("Missing token");
			expect(
				await runtime
					.forTenant({ tenantId, actor: operator })
					.execute({ ...issue, idempotencyKey: "restricted-issue" } as never),
			).toMatchObject({ ok: false, code: "FORBIDDEN" });
			for (const id of ["r1", "missing"]) {
				expect(
					await runtime.forTenant({ tenantId, actor: bob }).execute({
						...issue,
						resource: { type: "folder", id },
						idempotencyKey: `outsider-${id}`,
					} as never),
				).toMatchObject({ ok: false, code: "NOT_FOUND_OR_DENIED" });
			}
			const accept = {
				kind: "acceptInvitation" as const,
				resource,
				token,
				idempotencyKey: "accept",
			};
			expect(
				await runtime.forTenant({ tenantId, actor: alice }).execute(accept as never),
			).toMatchObject({ ok: false, code: "INVITATION_UNAVAILABLE" });
			expect(
				await runtime.forTenant({ tenantId, actor: bob }).governance?.request({
					kind: "grantRole",
					requestId: governanceRequestIds(tenantId, bob)("guard"),
					resource: { ...resource, incarnation: await f.incarnation("folder", tenantId, "r1") },
					role: "viewer",
					target: alice,
					expiresAt: null,
					prior: { kind: "absent" },
				}),
			).toEqual({ status: "UNAVAILABLE" });
			expect(await f.governanceRows()).toBe(0);
			expect(await f.governancePartyRows()).toBe(0);
			expect(
				await f.sharing.forTenant({ tenantId, actor: alice }).execute(accept as never),
			).toMatchObject({ ok: true });
		} finally {
			await f.close();
		}
	});
	test.each([true, false])(
		"transfers refuse and old receipts survive admission (mixed parent = %s)",
		async (mixed) => {
			const f = await fixture({
				mixed,
				defaultGuard: true,
				legacyTransfers: true,
				enrollPrimary: true,
			});
			const tenantId = sharingInheritanceContractTenants.primary;
			const { bob, operator, alice } = sharingInheritanceContractSubjects;
			const ids = governanceRequestIds(tenantId, bob);
			try {
				const parent = f.sharing.forTenant({ tenantId, actor: bob }).governance;
				const leaf = await f.documentGovernance();
				if (!parent || !leaf) throw new Error("Missing governance");
				const flatTenant = sharingInheritanceContractTenants.unenrolled;
				const flat = f.sharing.forTenant({ tenantId: flatTenant, actor: bob }).governance;
				expect(
					await flat?.request({
						kind: "transferOwnership",
						requestId: governanceRequestIds(flatTenant, bob)("before-enrollment"),
						resource: { type: "folder", id: "legacy", incarnation: "old" },
						target: alice,
						prior: { kind: "ownership", owner: operator, ownershipRevision: "0" },
						formerOwner: { mode: "none" },
					}),
				).toEqual({ status: "UNAVAILABLE" });
				if (mixed) expect(() => f.flatAncestor()).toThrow("not both");
				const partyRows = await f.governancePartyRows();
				for (const [type, governance] of [
					["folder", parent],
					["document", leaf],
				] as const) {
					expect(
						await governance.request({
							kind: "transferOwnership",
							requestId: ids(type),
							resource: { type, id: "legacy", incarnation: "old" },
							target: alice,
							prior: { kind: "ownership", owner: operator, ownershipRevision: "0" },
							formerOwner: { mode: "none" },
						}),
					).toEqual({ status: "REFUSED" });
				}
				expect(await f.governanceRows()).toBe(6);
				expect(await f.governancePartyRows()).toBe(partyRows);
				for (const [type, governance] of [
					["folder", parent],
					["document", leaf],
				] as const) {
					expect(await governance.apply(f.legacyIds(`${type}-open`))).toEqual({
						status: "REFUSED",
					});
					expect(await governance.apply(f.legacyIds(`${type}-expired`))).toEqual({
						status: "VOID",
					});
					expect(await governance.resolve(f.legacyIds(`${type}-expired`))).toEqual({
						status: "VOID",
					});
					expect(await governance.apply(f.legacyIds(`${type}-committed`))).toEqual({
						status: "APPLIED",
					});
				}
			} finally {
				await f.close();
			}
		},
	);
	test("local group principals cannot file or approve requests under an unlisted group type", async () => {
		const f = await fixture({
			defaultGuard: true,
			enrollPrimary: true,
			governedResources: true,
			projectedGroup: true,
		});
		const { primary: tenantId } = sharingInheritanceContractTenants;
		const { bob, alice } = sharingInheritanceContractSubjects;
		const actor = { type: "service", id: "group" };
		try {
			await f.seedProjectedGroup();
			const group = f.sharing.forTenant({ tenantId, actor }).governance;
			const requester = f.sharing.forTenant({ tenantId, actor: bob }).governance;
			const request = {
				kind: "grantRole",
				resource: {
					type: "folder",
					id: "r1",
					incarnation: await f.incarnation("folder", tenantId, "r1"),
				},
				role: "viewer",
				target: alice,
				prior: { kind: "absent" },
				expiresAt: null,
			} as const;
			expect(
				await group?.request({
					...request,
					requestId: governanceRequestIds(tenantId, actor)("group-request"),
				}),
			).toEqual({ status: "UNAVAILABLE" });
			const id = governanceRequestIds(tenantId, bob)("user-request");
			expect(await requester?.request({ ...request, requestId: id })).toEqual({
				status: "PENDING",
			});
			expect(await group?.approve(id)).toEqual({ status: "UNAVAILABLE" });
			expect(await f.governancePartyRows()).toBe(0);
		} finally {
			await f.close();
		}
	});
	test("mismatched definitions and inactive admissions refuse every governance method", async () => {
		const f = await fixture({ enrollPrimary: true });
		const { bob, alice } = sharingInheritanceContractSubjects;
		try {
			for (const gate of ["unenrolled", "definition", "building", "quarantined"] as const) {
				const tenantId =
					sharingInheritanceContractTenants[gate === "unenrolled" ? "unenrolled" : "primary"];
				const id = governanceRequestIds(tenantId, bob)("missing");
				if (gate === "building" || gate === "quarantined") await f.lifecycle(gate);
				const instance = gate === "definition" ? await f.definitionMismatch() : f.sharing;
				const governance = instance.forTenant({ tenantId, actor: bob }).governance;
				if (!governance) throw new Error("Missing governance");
				expect(
					await governance.request({
						kind: "grantRole",
						requestId: id,
						resource: { type: "folder", id: "r1", incarnation: "old" },
						target: alice,
						role: "viewer",
						expiresAt: null,
						prior: { kind: "absent" },
					}),
				).toEqual({ status: "UNAVAILABLE" });
				for (const op of ["apply", "approve", "cancel", "reject", "resolve"] as const)
					expect(await governance[op](id)).toEqual({ status: "UNAVAILABLE" });
				expect(await f.governanceRows()).toBe(0);
				expect(await f.governancePartyRows()).toBe(0);
			}
		} finally {
			await f.close();
		}
	});
	test("an unreadable target projection stays retryable and proven post-grant excess refuses", async () => {
		const f = await fixture({ enrollPrimary: true, governedResources: true });
		const tenantId = sharingInheritanceContractTenants.primary;
		const { bob, operator, carol } = sharingInheritanceContractSubjects;
		const id = governanceRequestIds(tenantId, bob)("bound");
		try {
			const requester = f.sharing.forTenant({ tenantId, actor: bob }).governance;
			const approver = f.sharing.forTenant({ tenantId, actor: operator }).governance;
			if (!requester || !approver) throw new Error("Missing governance");
			const resource = {
				type: "folder",
				id: "child",
				incarnation: await f.incarnation("folder", tenantId, "child"),
			};
			expect(
				await requester.request({
					kind: "grantRole",
					requestId: id,
					resource,
					role: "viewer",
					target: carol,
					prior: { kind: "absent" },
					expiresAt: null,
				}),
			).toEqual({ status: "PENDING" });
			expect(await approver.approve(id)).toEqual({ status: "PENDING" });
			await f.setAssignments([{ role: "folder_viewer" }]);
			expect(await requester.apply(id)).toEqual({ status: "UNAVAILABLE" });
			expect(await requester.resolve(id)).toEqual({ status: "PENDING" });
			await f.setAssignments(
				Array.from({ length: 255 }, (_, n) => ({
					role: "folder_viewer",
					subject: carol,
					scope: { resource: { type: "folder", id: `s${n}` }, appliesTo: "self" },
				})),
			);
			expect(await requester.apply(id)).toEqual({ status: "REFUSED" });
			await f.setAssignments([]);
			expect(await requester.resolve(id)).toEqual({ status: "REFUSED" });
		} finally {
			await f.close();
		}
	});
	test.each(["eligible", "ancestor deny", "ineligible", "overflow"] as const)(
		"owner recovery with %s owner evidence",
		async (scenario) => {
			const f = await fixture({ enrollPrimary: true, governedResources: true, defaultGuard: true });
			const tenantId = sharingInheritanceContractTenants.primary;
			const { operator, alice } = sharingInheritanceContractSubjects;
			try {
				const target = { type: "team", id: "staff" };
				await f.bindOwnerTeam();
				await f.seedMember("r1", alice.id, "manager");
				await f.seedMember("child", target.id, "manage_blocked");
				if (scenario === "ancestor deny") await f.seedMember("r1", operator.id, "manage_blocked");
				const resource = {
					type: "folder",
					id: "child",
					incarnation: await f.incarnation("folder", tenantId, "child"),
				};
				const requester = f.sharing.forTenant({ tenantId, actor: operator }).governance;
				const approver = f.sharing.forTenant({ tenantId, actor: alice }).governance;
				if (!requester || !approver) throw new Error("Missing governance");
				const id = governanceRequestIds(tenantId, operator)("recover");
				expect(
					await requester.request({
						kind: "revokeMember",
						requestId: id,
						resource,
						target,
						prior: {
							kind: "membership",
							role: "manage_blocked",
							membershipId: governanceMembershipWitnessId(target),
							expiresAt: null,
						},
					}),
				).toEqual({ status: "PENDING" });
				expect(await approver.approve(id)).toEqual({ status: "PENDING" });
				if (scenario === "ineligible") await f.retireOwner();
				if (scenario === "overflow")
					await f.setAssignments(
						Array.from({ length: 256 }, (_, n) => ({
							role: "folder_viewer",
							subject: operator,
							scope: { resource: { type: "folder", id: `s${n}` }, appliesTo: "self" },
						})),
						operator.id,
					);
				expect(await approver.apply(id)).toEqual({
					status: scenario === "eligible" ? "APPLIED" : "REFUSED",
				});
				if (scenario === "overflow" || scenario === "ancestor deny")
					expect(await f.refusalCode(id)).toBe(
						scenario === "overflow" ? "NOT_GRANTED" : "EXPLICIT_DENY",
					);
			} finally {
				await f.close();
			}
		},
	);

	test.each([false, true])(
		"ancestor managers approve descendant membership changes (mixed = %s)",
		async (mixed) => {
			const f = await fixture({
				mixed,
				defaultGuard: true,
				enrollPrimary: true,
				governedResources: true,
			});
			const { operator, alice, bob, carol } = sharingInheritanceContractSubjects;
			const tenantId = sharingInheritanceContractTenants.primary;
			const governance = (actor: typeof operator | typeof alice | typeof bob | typeof carol) => {
				const api = f.sharing.forTenant({ tenantId, actor }).governance;
				if (!api) throw new Error("Missing governance");
				return api;
			};
			const governanceFor = async (
				type: string,
				actor: typeof operator | typeof alice | typeof bob,
			) => {
				const api = type === "document" ? await f.documentGovernance(actor) : governance(actor);
				if (!api) throw new Error("Missing governance");
				return api;
			};
			const ids = governanceRequestIds(tenantId, bob);
			const root = {
				type: "folder",
				id: "r1",
				incarnation: await f.incarnation("folder", tenantId, "r1"),
			};
			const child = {
				type: mixed ? "document" : "folder",
				id: "child",
				incarnation: await f.incarnation(mixed ? "document" : "folder", tenantId, "child"),
			};
			try {
				expect(
					await governance(bob).request({
						kind: "transferOwnership",
						requestId: ids("transfer"),
						resource: root,
						target: alice,
						formerOwner: { mode: "none" },
						prior: { kind: "ownership", owner: operator, ownershipRevision: "0" },
					}),
				).toEqual({ status: "REFUSED" });
				expect(await f.governanceRows()).toBe(0);
				expect(await f.governancePartyRows()).toBe(0);
				for (const [name, resource, role, target, approver] of [
					["ancestor", root, "manager", alice, operator],
					["descendant", child, "viewer", carol, alice],
				] as const) {
					const requestId = ids(name);
					const requester = await governanceFor(resource.type, bob);
					const voter = await governanceFor(resource.type, approver);
					expect(
						await requester.request({
							kind: "grantRole",
							requestId,
							resource,
							target,
							role,
							expiresAt: null,
							prior: { kind: "absent" },
						}),
					).toEqual({ status: "PENDING" });
					expect(await voter.approve(requestId)).toEqual({ status: "PENDING" });
					expect(await requester.apply(requestId)).toEqual({ status: "APPLIED" });
				}
				for (const kind of ["changeRole", "revokeMember"] as const) {
					const requestId = ids(kind);
					const requester = await governanceFor(child.type, bob);
					const voter = await governanceFor(child.type, alice);
					const prior = {
						kind: "membership" as const,
						membershipId: governanceMembershipWitnessId(carol),
						role: kind === "changeRole" ? "viewer" : "editor",
						expiresAt: null,
					};
					expect(
						await requester.request({
							kind,
							requestId,
							resource: child,
							target: carol,
							prior,
							...(kind === "changeRole" ? { role: "editor", expiresAt: null } : {}),
						} as never),
					).toEqual({ status: "PENDING" });
					expect(await voter.approve(requestId)).toEqual({ status: "PENDING" });
					expect(await requester.apply(requestId)).toEqual({ status: "APPLIED" });
				}
			} finally {
				await f.close();
			}
		},
		120_000,
	);
}
