import { describe, expect, test } from "bun:test";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	type SharingAdapter,
	type TenantIdentityAdapter,
} from "../src/index.js";
import {
	bindMutationHooks,
	type MutationTransactionHooks,
	MutationDeadlineExceededError,
	mutationHooksOf,
	mutationTransactionAdapter,
	mutationTransactionPort,
	registerHierarchyMutationEntry,
	registerMutationTransactionAdapter,
	remainingMutationBudget,
	waitWithinMutationBudget,
} from "../src/internal/transaction-runtime.js";
import { createPolicyLab } from "./policy-harness.js";

const tenantId = "workspace-a";
const owner = { type: "user", id: "owner" } as const;
const viewer = { type: "user", id: "viewer" } as const;
const project = { type: "project", id: "project-a" } as const;

const identity: TenantIdentityAdapter = {
	async resolvePrincipal(input) {
		return {
			eligible: input.tenantId === tenantId,
			subject: input.subject,
			tenantScope: { type: "workspace", id: input.tenantId },
			assignments: [],
		};
	},
	async matchesInvitationRecipient() {
		return false;
	},
};

const policy = definePolicy({
	resources: { project: { actions: ["read", "manage"] } },
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
	},
});

function hooksWith(
	remaining: () => number,
): MutationTransactionHooks & { readonly calls: string[] } {
	const calls: string[] = [];
	return {
		calls,
		deadline: { remainingMs: remaining },
		async enter() {
			calls.push("enter");
		},
		async beforeCommit(_tx, revision) {
			calls.push(`beforeCommit ${revision}`);
		},
	};
}

function lab(
	options: {
		readonly conflicts?: number;
		readonly diagnostics?: boolean;
		readonly wait?: (ms: number) => Promise<void>;
		readonly register?: boolean;
		readonly entry?: Parameters<typeof registerHierarchyMutationEntry>[1];
	} = {},
) {
	const memory = createMemorySharingAdapter();
	memory.seed({ tenantId, resourceId: project.id, resource: trustedResource(project), owner });
	const seen: unknown[] = [];
	let conflicts = options.conflicts ?? 0;
	const adapter: SharingAdapter = {
		...memory,
		async applyMutation(input) {
			seen.push(mutationHooksOf(input));
			if (conflicts > 0) {
				conflicts -= 1;
				return { status: "conflict" };
			}
			return memory.applyMutation(input);
		},
	};
	if (options.register)
		registerMutationTransactionAdapter(adapter, {
			dialect: "sqlite",
			executor: memory,
			proof: async () => undefined,
		});
	if (options.entry) registerHierarchyMutationEntry(adapter, options.entry);
	const sharing = createSharing({
		definition: defineSharing({
			policy,
			resources: {
				project: {
					memberRoles: { viewer: "project_viewer" },
					ownershipRole: "project_owner",
					actions: { read: "project:read" },
					management: {
						members: "project:manage",
						invitations: "project:manage",
						ownership: "project:manage",
					},
					adapter,
				},
			},
		}),
		identity,
		invitationTokens: createHmacInvitationTokens(
			"rbk1_hci04X5L0_-88fiwqpuY3PK0PaemQlzyzkJkoAnWodofEUOO4",
		),
		mutationBackoffMs: () => 5,
		mutationWait: options.wait ?? (async () => {}),
		...(options.diagnostics ? { diagnostics: {} } : {}),
	});
	const grant = {
		kind: "grantRole",
		resource: project,
		subject: viewer,
		role: "viewer",
		idempotencyKey: "grant-viewer",
	} as const;
	return { sharing, adapter, seen, grant };
}

describe("mutation budget", () => {
	test("an absent deadline is unbounded and a spent one refuses", () => {
		expect(remainingMutationBudget(undefined)).toBe(Number.POSITIVE_INFINITY);
		expect(remainingMutationBudget({ remainingMs: () => 5.9 })).toBe(5);
		expect(() => remainingMutationBudget({ remainingMs: () => 0.5 })).toThrow(
			MutationDeadlineExceededError,
		);
		expect(() => remainingMutationBudget({ remainingMs: () => 2 }, 3)).toThrow(
			MutationDeadlineExceededError,
		);
		expect(() => remainingMutationBudget({ remainingMs: () => Number.NaN })).toThrow(
			MutationDeadlineExceededError,
		);
		expect(new MutationDeadlineExceededError().code).toBe("MUTATION_DEADLINE_EXCEEDED");
	});

	test("a pause never outlasts the budget", async () => {
		const waits: number[] = [];
		const wait = async (ms: number) => {
			waits.push(ms);
		};
		await waitWithinMutationBudget(undefined, 0, wait);
		await waitWithinMutationBudget(undefined, 4, wait);
		await waitWithinMutationBudget({ remainingMs: () => 10 }, 3, wait);
		expect(waits).toEqual([4, 3]);
		// A pause as long as what is left is refused before it starts.
		await expect(waitWithinMutationBudget({ remainingMs: () => 3 }, 3, wait)).rejects.toThrow(
			MutationDeadlineExceededError,
		);
		expect(waits).toEqual([4, 3]);
		// A budget spent during the pause refuses after it.
		let left = 10;
		await expect(
			waitWithinMutationBudget({ remainingMs: () => left }, 2, async () => {
				left = 0;
			}),
		).rejects.toThrow(MutationDeadlineExceededError);
	});
});

describe("mutation hook registry", () => {
	test("binds only well-formed hooks to a request", () => {
		const request = {};
		expect(bindMutationHooks(request, undefined)).toBe(request);
		expect(mutationHooksOf(request)).toBeUndefined();
		expect(mutationHooksOf(null)).toBeUndefined();
		expect(mutationHooksOf("request")).toBeUndefined();
		const hooks = hooksWith(() => 1_000);
		expect(bindMutationHooks(request, hooks)).toBe(request);
		expect(mutationHooksOf(request)).toBe(hooks);
		for (const invalid of [
			null,
			"hooks",
			{ ...hooks, enter: undefined },
			{ ...hooks, beforeCommit: 1 },
			{ ...hooks, deadline: null },
			{ ...hooks, deadline: {} },
		])
			expect(() => bindMutationHooks({}, invalid as never)).toThrow(TypeError);
	});

	test("an adapter registers once; anything else is not a port", () => {
		const adapter = {};
		const port = { dialect: "postgres" as const, executor: {}, proof: async () => undefined };
		registerMutationTransactionAdapter(adapter, port);
		expect(mutationTransactionAdapter(adapter)).toMatchObject({ dialect: "postgres" });
		expect(Object.isFrozen(mutationTransactionAdapter(adapter))).toBe(true);
		expect(() => registerMutationTransactionAdapter(adapter, port)).toThrow(TypeError);
		expect(mutationTransactionAdapter({ ...adapter })).toBeUndefined();
		expect(mutationTransactionAdapter(undefined)).toBeUndefined();
		expect(mutationTransactionPort(undefined)).toBeUndefined();
		expect(mutationTransactionPort({ execute() {} })).toBeUndefined();
	});
});

describe("tenant mutation-transaction port", () => {
	test("plain sharing carries hooks to the adapter request and names registered adapters", async () => {
		const { sharing, seen, grant } = lab({ register: true });
		const tenant = sharing.forTenant({ tenantId, actor: owner });
		const port = mutationTransactionPort(tenant);
		expect(port).toBeDefined();
		expect(port?.adapter("project")).toMatchObject({ dialect: "sqlite" });
		expect(port?.adapter("toString")).toBeUndefined();
		expect(port?.adapter("missing")).toBeUndefined();
		const hooks = hooksWith(() => 30_000);
		await expect(port?.execute(grant, hooks)).resolves.toMatchObject({ ok: true, code: "APPLIED" });
		expect(seen).toEqual([hooks]);
		// The public execute binds nothing.
		await tenant.execute({ ...grant, idempotencyKey: "again" });
		expect(seen[1]).toBeUndefined();
	});

	test("an unregistered adapter is not offered, though execute still binds the hooks", async () => {
		const { sharing, seen, grant } = lab();
		const port = mutationTransactionPort(sharing.forTenant({ tenantId, actor: owner }));
		expect(port?.adapter("project")).toBeUndefined();
		const hooks = hooksWith(() => 30_000);
		await port?.execute(grant, hooks);
		expect(seen).toEqual([hooks]);
	});

	test("a spent budget refuses before the adapter is called", async () => {
		const { sharing, seen, grant } = lab({ register: true });
		const port = mutationTransactionPort(sharing.forTenant({ tenantId, actor: owner }));
		await expect(
			port?.execute(
				grant,
				hooksWith(() => 0),
			),
		).rejects.toThrow(MutationDeadlineExceededError);
		expect(seen).toEqual([]);
	});

	test("revision retries and their pauses spend the same budget", async () => {
		const waited: number[] = [];
		const ok = lab({ conflicts: 1, wait: async (ms) => void waited.push(ms) });
		const okPort = mutationTransactionPort(ok.sharing.forTenant({ tenantId, actor: owner }));
		await expect(
			okPort?.execute(
				ok.grant,
				hooksWith(() => 30_000),
			),
		).resolves.toMatchObject({
			ok: true,
		});
		expect(waited).toEqual([5]);
		expect(ok.seen).toHaveLength(2);
		// A pause as long as the budget left is refused: the second attempt never runs.
		const spent = lab({ conflicts: 1 });
		const spentPort = mutationTransactionPort(spent.sharing.forTenant({ tenantId, actor: owner }));
		await expect(
			spentPort?.execute(
				spent.grant,
				hooksWith(() => 5),
			),
		).rejects.toThrow(MutationDeadlineExceededError);
		expect(spent.seen).toHaveLength(1);
		// A budget spent between attempts stops the next attempt.
		let left = 30_000;
		const between = lab({
			conflicts: 1,
			wait: async () => {
				left = 0;
			},
		});
		const betweenPort = mutationTransactionPort(
			between.sharing.forTenant({ tenantId, actor: owner }),
		);
		await expect(
			betweenPort?.execute(
				between.grant,
				hooksWith(() => left),
			),
		).rejects.toThrow(MutationDeadlineExceededError);
		expect(between.seen).toHaveLength(1);
	});

	test("an observed instance counts the hooked execute as an execute", async () => {
		const { sharing, grant } = lab({ diagnostics: true });
		const port = mutationTransactionPort(sharing.forTenant({ tenantId, actor: owner }));
		const before = Object.values(sharing.diagnostics().operations.execute).reduce(
			(a, b) => a + b,
			0,
		);
		await port?.execute(
			grant,
			hooksWith(() => 30_000),
		);
		const after = Object.values(sharing.diagnostics().operations.execute).reduce(
			(a, b) => a + b,
			0,
		);
		expect(after).toBe(before + 1);
	});

	test("the first-party entry receives the hooks with the routing input", async () => {
		const entered: unknown[] = [];
		const { sharing, grant } = lab({
			entry: {
				async mutate(input) {
					entered.push(input.hooks);
					return { kind: "flat" };
				},
			},
		});
		const tenant = sharing.forTenant({ tenantId, actor: owner });
		const hooks = hooksWith(() => 30_000);
		await mutationTransactionPort(tenant)?.execute(grant, hooks);
		await tenant.execute({ ...grant, idempotencyKey: "plain" });
		expect(entered).toEqual([hooks, undefined]);
	});

	test("versioned sharing registers the port and spends the budget on runtime resolution", async () => {
		const seen: unknown[] = [];
		const versioned = await createPolicyLab({
			wrapAdapter: (adapter) => ({
				...adapter,
				async applyMutation(input) {
					seen.push(mutationHooksOf(input));
					return adapter.applyMutation(input);
				},
			}),
		});
		versioned.seed("project_1");
		const tenant = versioned.tenant();
		const port = mutationTransactionPort(tenant);
		expect(port?.adapter("project")).toBeUndefined();
		const command = {
			kind: "grantRole",
			resource: { type: "project", id: "project_1" },
			subject: { type: "user", id: "viewer" },
			role: "viewer",
			idempotencyKey: "versioned-hooked",
		} as const;
		const hooks = hooksWith(() => 30_000);
		await expect(port?.execute(command, hooks)).resolves.toMatchObject({ ok: true });
		expect(seen).toEqual([hooks]);
		await expect(
			port?.execute(
				command,
				hooksWith(() => 0),
			),
		).rejects.toThrow(MutationDeadlineExceededError);
		// A malformed command is answered before the budget is read.
		await expect(
			port?.execute(
				{ ...command, kind: "nope" } as never,
				hooksWith(() => 0),
			),
		).resolves.toMatchObject({ ok: false });
	});
});
