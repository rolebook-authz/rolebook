import { describe, expect, test } from "bun:test";
// The server's own capture and fingerprint, read from source: the projection must mirror them.
import { captureSharingCommand, commandFingerprintPayload } from "../../sharing/src/commands.js";
import { canonicalJson } from "../src/core/canonical.js";
import { SharingCommandError } from "../src/core/errors.js";
import {
	commandFromProjection,
	intentIdentity,
	parseProjection,
	projectCommand,
} from "../src/core/projection.js";
import { baseScopeKey, scopeKey } from "../src/core/scope.js";
import { project, scope } from "./helpers.js";

const subject = { type: "user", id: "editor" };
const fixtures: Record<string, Record<string, unknown>> = {
	grantPermanent: { kind: "grantRole", resource: project, subject, role: "viewer" },
	grantExpiring: {
		kind: "grantRole",
		resource: project,
		subject,
		role: "viewer",
		expiresAt: new Date("2030-01-02T03:04:05.678Z"),
	},
	changeKeep: { kind: "changeRole", resource: project, subject, role: "editor" },
	changeSet: {
		kind: "changeRole",
		resource: project,
		subject,
		role: "editor",
		expiresAt: new Date("2030-01-01T00:00:00.001Z"),
	},
	changeClear: { kind: "changeRole", resource: project, subject, role: "editor", expiresAt: null },
	revoke: { kind: "revokeMember", resource: project, subject },
	transferNoRole: { kind: "transferOwnership", resource: project, to: subject },
	transferKeep: {
		kind: "transferOwnership",
		resource: project,
		to: subject,
		formerOwnerRole: "editor",
	},
	inviteEmail: {
		kind: "issueInvitation",
		resource: project,
		recipient: { type: "email", email: "a@example.test" },
		role: "viewer",
		expiresAt: new Date("2030-05-05T05:05:05.555Z"),
	},
	inviteSubject: {
		kind: "issueInvitation",
		resource: project,
		recipient: { type: "subject", subject },
		role: "viewer",
		expiresAt: new Date("2030-05-05T05:05:05.555Z"),
		membershipExpiresAt: new Date("2031-01-01T00:00:00.000Z"),
	},
	revokeInvitation: { kind: "revokeInvitation", resource: project, invitationId: "inv_1" },
};

describe("canonical JSON", () => {
	test("is independent of key order and refuses ambiguous values", () => {
		expect(canonicalJson({ b: 1, a: [true, null, "x"] })).toBe(
			canonicalJson({ a: [true, null, "x"], b: 1 }),
		);
		expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}');
		const holey: unknown[] = [];
		holey[1] = 2;
		for (const bad of [Number.NaN, 1n, () => 1, Symbol("s"), new Date(0), new Map(), holey]) {
			expect(() => canonicalJson({ v: bad })).toThrow(TypeError);
		}
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		expect(() => canonicalJson(cyclic)).toThrow(TypeError);
		expect(() =>
			canonicalJson(
				Object.defineProperty({}, "x", {
					get: () => 1,
					enumerable: true,
				}),
			),
		).toThrow(TypeError);
	});
});

describe("command projection mirrors the server fingerprint", () => {
	for (const [name, command] of Object.entries(fixtures)) {
		test(name, () => {
			const captured = captureSharingCommand({ ...command, idempotencyKey: "k" });
			if (!captured.ok) throw new Error(`server refused fixture ${name}`);
			const server = JSON.parse(
				commandFingerprintPayload(
					{ tenantId: "t", actor: { type: "user", id: "u" } },
					captured.command,
				),
			) as { command: unknown };
			expect(projectCommand(command)).toEqual(server.command as never);
			// The command rebuilt for sending is captured by the server exactly as the original.
			const rebuilt = captureSharingCommand(commandFromProjection(projectCommand(command), "k"));
			expect(rebuilt).toEqual(captured);
		});
	}

	test("all command kinds retain a precondition without changing the existing intent ID", async () => {
		for (const command of Object.values(fixtures)) {
			const projected = projectCommand(command);
			const original = await intentIdentity(scope, projected);
			const conditional = projectCommand({ ...command, expectedSharingRevision: "r1" });
			const restored = parseProjection(JSON.parse(JSON.stringify(conditional)));
			expect(restored).toEqual(conditional);
			expect(commandFromProjection(restored, "k")).toEqual({
				...commandFromProjection(projected, "k"),
				expectedSharingRevision: "r1",
			});
			expect(await intentIdentity(scope, restored)).toEqual(original);
		}
	});

	test("a projection survives an application store round trip exactly", () => {
		for (const command of Object.values(fixtures)) {
			const projected = projectCommand(command);
			expect(parseProjection(JSON.parse(JSON.stringify(projected)))).toEqual(projected);
		}
	});
});

describe("snapshot", () => {
	test("a Date mutated after projection does not change the projection or the sent command", () => {
		const expiresAt = new Date("2030-05-05T05:05:05.555Z");
		const command = { ...fixtures.inviteEmail, expiresAt };
		const projected = projectCommand(command);
		expiresAt.setUTCFullYear(2099);
		(command as Record<string, unknown>).role = "owner";
		expect(projected).toMatchObject({
			expiresAt: Date.parse("2030-05-05T05:05:05.555Z"),
			role: "viewer",
		});
		const sent = commandFromProjection(projected, "k") as { expiresAt: Date };
		expect(sent.expiresAt.toISOString()).toBe("2030-05-05T05:05:05.555Z");
		expect(Object.isFrozen(projected)).toBe(true);
	});

	test("accessors, non-Dates, acceptInvitation and oversize ids are refused", () => {
		const getter = Object.defineProperty({ kind: "revokeMember", resource: project }, "subject", {
			get: () => subject,
			enumerable: true,
		});
		expect(() => projectCommand(getter)).toThrow(SharingCommandError);
		expect(() =>
			projectCommand({ ...fixtures.inviteEmail, expiresAt: "2030-01-01T00:00:00Z" }),
		).toThrow(SharingCommandError);
		expect(() =>
			projectCommand({ kind: "acceptInvitation", resource: project, token: "secret" }),
		).toThrow(SharingCommandError);
		expect(() =>
			projectCommand({
				kind: "revokeMember",
				resource: project,
				subject: { type: "user", id: "x".repeat(129) },
			}),
		).toThrow(SharingCommandError);
		expect(() =>
			projectCommand({ ...fixtures.inviteEmail, expiresAt: new Date(Number.NaN) }),
		).toThrow(SharingCommandError);
	});
});

describe("identities", () => {
	test("intent identity binds tenant, actor and command, never policy or context", async () => {
		const projected = projectCommand(fixtures.grantPermanent);
		const base = await intentIdentity(scope, projected);
		expect(await intentIdentity({ ...scope, policy: "p2", context: "mfa" }, projected)).toEqual(
			base,
		);
		expect((await intentIdentity({ ...scope, actor: "user:other" }, projected)).intentId).not.toBe(
			base.intentId,
		);
		expect((await intentIdentity({ ...scope, tenant: "tenant_b" }, projected)).intentId).not.toBe(
			base.intentId,
		);
		expect(
			(await intentIdentity(scope, projectCommand({ ...fixtures.grantPermanent, role: "editor" })))
				.intentId,
		).not.toBe(base.intentId);
		// Key order of the input does not matter.
		const reordered = {
			role: "viewer",
			subject: { id: "editor", type: "user" },
			resource: project,
			kind: "grantRole",
		};
		expect(await intentIdentity(scope, projectCommand(reordered))).toEqual(base);
	});

	test("an exact expiry is part of the intent: one millisecond is another intent", async () => {
		const a = await intentIdentity(scope, projectCommand(fixtures.inviteEmail));
		const b = await intentIdentity(
			scope,
			projectCommand({ ...fixtures.inviteEmail, expiresAt: new Date("2030-05-05T05:05:05.556Z") }),
		);
		expect(a.intentId).not.toBe(b.intentId);
		const keep = await intentIdentity(scope, projectCommand(fixtures.changeKeep));
		const clear = await intentIdentity(scope, projectCommand(fixtures.changeClear));
		expect(keep.intentId).not.toBe(clear.intentId);
	});

	test("cache identity binds actor, tenant, policy, context and resource", () => {
		const keys = new Set([
			scopeKey(scope, project),
			scopeKey({ ...scope, policy: "p2" }, project),
			scopeKey({ ...scope, context: "mfa" }, project),
			scopeKey({ ...scope, actor: "user:other" }, project),
			scopeKey({ ...scope, tenant: "tenant_b" }, project),
			scopeKey(scope, { type: "project", id: "project_2" }),
		]);
		expect(keys.size).toBe(6);
		expect(scopeKey(scope, project).startsWith(baseScopeKey(scope).slice(0, -1))).toBe(true);
		expect(() => scopeKey({ ...scope, actor: "" }, project)).toThrow(TypeError);
	});
});
