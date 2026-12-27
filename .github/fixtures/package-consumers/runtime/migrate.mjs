import { check, definePolicy, trustedResource } from "@rolebook/core";
import {
	assessCutover,
	createShadowComparison,
	diffImportPlans,
	planRoleTableImport,
	rollbackOfImportPlan,
} from "@rolebook/migrate";
import { analyzeCasbin, planCasbinImport } from "@rolebook/migrate/casbin";

// The packed migration package on Node: plan a role-table import, decide with the packed Core,
// diff and roll back the plan, refuse a non-self-only role, run a shadow comparison, and analyze and
// plan a Casbin model and policy.
const policy = definePolicy({
	version: "runtime-1",
	resources: {
		workspace: { actions: ["read"] },
		document: { actions: ["read", "write"], parent: "workspace" },
	},
	roles: {
		reader: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
		writer: { scope: "document", rules: [{ effect: "allow", permission: "document:write" }] },
		workspace_manager: {
			scope: "workspace",
			rules: [
				{ effect: "allow", permission: "workspace:read" },
				{ effect: "allow", permission: "document:read" },
			],
		},
	},
});

const workspace = { type: "workspace", id: "w1" };
const refused = planRoleTableImport({
	policy,
	importId: "runtime",
	rows: [
		{ subject: { type: "user", id: "alice" }, role: "workspace_manager", resource: workspace },
	],
});
if (refused.ok || refused.issues[0]?.code !== "ROW_NOT_SELF_ONLY")
	throw new Error(JSON.stringify(refused));

const result = planRoleTableImport({
	policy,
	importId: "runtime",
	rows: [
		{
			subject: { type: "user", id: "alice" },
			role: "reader",
			resource: { type: "document", id: "1" },
		},
		{
			subject: { type: "user", id: "alice" },
			role: "writer",
			resource: { type: "document", id: "2" },
		},
	],
});
if (!result.ok) throw new Error(JSON.stringify(result));
const { plan } = result;
if (!/^[0-9a-f]{64}$/.test(plan.sourceDigest)) throw new Error(plan.sourceDigest);
const subject = { type: "user", id: "alice" };
const assignments = plan.assignments.map((record) => record.assignment);
const decide = (id, action, who = subject) =>
	check(plan.policy, {
		subject: who,
		assignments,
		permission: `document:${action}`,
		resource: trustedResource({ type: "document", id }, [workspace]),
	}).allowed;
if (
	!decide("1", "read") ||
	decide("1", "write") ||
	!decide("2", "write") ||
	decide("1", "read", { type: "user", id: "bob" })
) {
	throw new Error("the planned policy does not decide as the source does");
}
const diff = diffImportPlans(undefined, plan);
const again = diffImportPlans(plan, plan);
if (
	diff.create.length !== 2 ||
	!diff.policyChanged ||
	again.create.length !== 0 ||
	again.policyChanged
) {
	throw new Error(JSON.stringify(diff));
}
if (rollbackOfImportPlan(plan).remove.length !== 2) throw new Error("rollback is incomplete");

const shadow = createShadowComparison({ policy: plan.policy, maxSamples: 4, runId: "runtime-1" });
const comparability = {
	kind: "attested",
	rolebookSnapshot: "s1",
	legacySnapshot: "s1",
	rolebookTime: "t1",
	legacyTime: "t1",
};
const request = {
	subject,
	assignments,
	permission: "document:write",
	resource: trustedResource({ type: "document", id: "1" }, [workspace]),
};
shadow.compare({ request, legacy: "deny", comparability });
shadow.compare({ request, legacy: "allow", comparability });
shadow.compare({ request, legacy: "allow", comparability: { ...comparability, legacyTime: "t2" } });
const shadowReport = shadow.report();
if (
	shadowReport.counts.match_deny !== 1 ||
	shadowReport.counts.false_deny !== 1 ||
	shadowReport.noncomparable.time_mismatch !== 1 ||
	shadowReport.runId !== "runtime-1"
) {
	throw new Error(JSON.stringify(shadowReport));
}
const cutover = assessCutover({
	report: shadowReport,
	explainedFalseAllows: [],
	falseDenyBudget: 0,
	dispositions: {},
});
if (
	cutover.ready ||
	cutover.blockers.join() !==
		"false_deny_over_budget,false_deny_disposition_missing,noncomparable_disposition_missing"
) {
	throw new Error(JSON.stringify(cutover));
}

const model = [
	"[request_definition]",
	"r = sub, dom, obj, act",
	"[policy_definition]",
	"p = sub, dom, obj, act, eft",
	"[role_definition]",
	"g = _, _, _",
	"[policy_effect]",
	"e = some(where (p.eft == allow)) && !some(where (p.eft == deny))",
	"[matchers]",
	"m = g(r.sub, p.sub, r.dom) && r.dom == p.dom && r.obj == p.obj && r.act == p.act",
].join("\n");
const rows = "p, role:reader, north, report-1, read, allow\ng, user:ana, role:reader, north";
const recognized = analyzeCasbin({ model, policy: rows });
const refusedCasbin = analyzeCasbin({ model, policy: "p, role:reader" });
if (
	recognized.status !== "recognized" ||
	recognized.counts.roleLinks !== 1 ||
	refusedCasbin.status !== "refused" ||
	refusedCasbin.findings[0]?.code !== "ROW_ARITY"
) {
	throw new Error(JSON.stringify([recognized, refusedCasbin]));
}
const casbinInput = { model, importId: "runtime", resourceType: "report" };
const casbinPlan = planCasbinImport({ ...casbinInput, policy: rows });
if (!casbinPlan.ok) throw new Error(JSON.stringify(casbinPlan));
const [north] = casbinPlan.plan.tenants;
const casbinSubject = { type: "user", id: "user:ana" };
const mayRead = (object) =>
	check(casbinPlan.plan.policy, {
		subject: casbinSubject,
		assignments: north.plan.assignments.map((record) => record.assignment),
		permission: "report:read",
		resource: trustedResource({ type: "report", id: JSON.stringify(["north", object]) }, [
			{ type: "tenant", id: "north" },
		]),
	}).allowed;
const refusedPlan = planCasbinImport({ ...casbinInput, policy: "p, role:reader" });
if (
	!mayRead("report-1") ||
	mayRead("report-2") ||
	diffImportPlans(undefined, north.plan).create.length !== 1 ||
	refusedPlan.ok ||
	"plan" in refusedPlan
) {
	throw new Error(JSON.stringify([casbinPlan, refusedPlan]));
}
console.log(JSON.stringify({ ok: true, migrate: import.meta.resolve("@rolebook/migrate") }));
