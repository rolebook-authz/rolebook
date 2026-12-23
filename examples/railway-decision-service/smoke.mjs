import assert from "node:assert/strict";

const base = `http://127.0.0.1:${process.env.PORT}`;
const token = process.env.ROLEBOOK_DEMO_TOKEN;
const sample = {
	subject: { type: "user", id: "alice" },
	resource: { type: "project", id: "atlas" },
	action: "read",
};
async function check(changes = {}, auth = token, scope = "demo") {
	const response = await fetch(`${base}/v1/scopes/${scope}/decisions:check`, {
		method: "POST",
		redirect: "error",
		signal: AbortSignal.timeout(5000),
		headers: {
			"Content-Type": "application/vnd.rolebook.decision-service.v1+json",
			...(auth ? { Authorization: `Bearer ${auth}` } : {}),
		},
		body: JSON.stringify({
			contract: "rolebook/decision-service/v1",
			semanticProfile: "rolebook/core-v4",
			scalarProfile: "rolebook/scalars-p1/v1",
			model: { kind: "current" },
			freshness: { kind: "captured_inputs" },
			check: { ...sample, ...changes },
		}),
	});
	const { kind, allowed, code } = await response.json();
	return { status: response.status, kind, allowed, code };
}

for (const path of ["/healthz", "/readyz"]) {
	assert.equal((await fetch(base + path, { signal: AbortSignal.timeout(5000) })).status, 200);
}
assert.equal((await check({}, null)).status, 401);
assert.equal((await check({}, "invalid")).status, 401);
assert.equal((await check({ subject: { type: "user", id: "bob" } })).status, 403);
assert.equal((await check({}, token, "other")).status, 403);
assert.equal((await check({ resource: { type: "project", id: "unknown" } })).status, 403);
assert.deepEqual(await check(), { status: 200, kind: "decision", allowed: true, code: "ALLOWED" });
const write = await check({ action: "update" });
assert.equal(write.status, 200);
assert.equal(write.kind, "decision");
assert.equal(write.allowed, false);
console.log("Read allowed, update denied. Health and caller checks passed.");
