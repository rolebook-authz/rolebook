import { expect, test } from "bun:test";
import {
	captureRequest,
	intentDigest,
	removalIssuer,
} from "../src/membership-reconciliation-intent.js";
import type { ReconcileRequest } from "../src/membership-reconciliation.js";
import { fixture } from "./membership-reconciliation-fixtures.js";

test("authority is phase, issuer, actor, proof and generation bound, never inferred from a missing row", async () => {
	const w = await fixture();
	try {
		const { gate, request, issuer } = w;
		const original = request("start");
		expect(Object.isFrozen(captureRequest(original))).toBe(true);
		const invalid = { status: "refused", reason: "invalid_authority" } as const;
		const foreign = removalIssuer("dep", "epoch");
		const token = foreign.issue({
			tenantId: "t",
			subjectId: "alice",
			operationId: "op",
			expectedGeneration: 1n,
			intent: "remove",
			nextM: null,
			nextU: null,
			phase: "start",
			actor: "boss",
			actorGeneration: 1n,
			oldM: "m-alice",
			oldU: null,
			proof: "event",
			permanent: true,
			sessionsInvalidated: true,
		});
		const trap = () => {
			throw Error("unexpected property access");
		};
		for (const value of [
			{ ...original, authority: token },
			{ ...original, authority: {} },
			{ ...original, actor: "boss" },
			{ ...original, authority: new Proxy(original.authority, { get: trap }) },
			{ ...original, tenantId: "u" },
			{ ...original, subjectId: "ben" },
			{ ...original, expectedGeneration: 2n },
			{ ...original, operationId: "other" },
			{ ...original, intent: "replace" },
			{ ...original, nextM: "m2" },
			{ ...request("start", { intent: "replace", nextM: "m2" }), nextM: "m3" },
			{ ...request("start", { intent: "replace", nextM: "m2" }), nextU: "u2" },
			new Proxy(original, { ownKeys: trap }),
			{
				...original,
				get subjectId() {
					return trap();
				},
			},
			request("step"),
			request("start", { permanent: false }),
		])
			expect(await gate.start(value as ReconcileRequest)).toEqual(invalid);
		issuer.revoke(original.authority);
		expect(await gate.start(original)).toEqual(invalid);
		expect(await gate.start(request("start", { actor: "alice" }))).toMatchObject({
			reason: "authorization_required",
		});
		expect(await gate.start(request("start", { actorGeneration: 2n }))).toMatchObject({
			reason: "authorization_required",
		});
		await w.query("DELETE FROM member WHERE uid='alice'");
		expect(await gate.start(request("start", { intent: "replace", nextM: "m2" }))).toMatchObject({
			reason: "conflict",
		});
		expect(await gate.start(request("start", { permanent: false }))).toEqual(invalid);
		expect(await w.query("SELECT * FROM rblm_rec_job")).toEqual([]);
		expect(await gate.start(request("start"))).toEqual({ status: "blocked" });
		expect(await gate.finish(request("finish", { proof: "other" }))).toMatchObject({
			reason: "conflict",
		});
		expect(await gate.finish(request("finish"))).toEqual({ status: "retired" });
	} finally {
		await w.close();
	}
});

test("original intent compares every participant, even across a complete rebind", () => {
	const old = intentDigest(
		["tenant", "ab", "c"],
		[
			["op", 1n],
			["target", 1n],
		],
	);
	expect(old).not.toBe(
		intentDigest(
			["tenant", "a", "bc"],
			[
				["op", 1n],
				["target", 1n],
			],
		),
	);
	expect(old).not.toBe(
		intentDigest(
			["tenant", "ab", "c"],
			[
				["op", 1n],
				["target", 2n],
			],
		),
	);
	expect(() => intentDigest([], [["op", 9223372036854775808n]])).toThrow();
});
