import { cedar } from "./cedar.mjs";
import { ENGINES } from "./engines.mjs";
import { fixtureJson, fixtureText } from "./pins.mjs";
import { record } from "./records.mjs";

export const cases = fixtureJson("cases.json");

/** Every matched case on every lane, one-shot and bound. Returns the mismatches. */
export function matchedCases() {
	const failures = [];
	let checks = 0;
	const expectEqual = (label, actual, expected) => {
		checks += 1;
		if (actual !== expected) failures.push(`${label}: expected ${expected}, got ${actual}`);
	};
	for (const [mixId, mix] of Object.entries(cases.mixes))
		for (const [variant, create] of Object.entries(ENGINES)) {
			const engine = create(mix.policy);
			for (const [index, spec] of mix.fresh.entries()) {
				const label = `${mixId}/${spec.id}/${variant}`;
				const expected = cases.outcomes[spec.expect];
				const input = record(cases, spec, `invoice-${index}`);
				const answer = engine.fresh(input);
				expectEqual(`${label}/one-shot`, engine.outcome(answer), expected.rolebook);
				expectEqual(
					`${label}/bound`,
					engine.outcome(engine.bind(input.authority)(input.invoice)),
					expected.rolebook,
				);
				if (engine.explain) {
					expectEqual(`${label}/allowed`, answer.allowed, expected.cedar === "allow");
					const matched = engine
						.explain(input)
						.trace.filter((entry) => entry.outcome === "matched");
					expectEqual(
						`${label}/rule`,
						matched.map((entry) => entry.details.ruleId).join(),
						spec.determining === undefined ? "" : `approver:${spec.determining}`,
					);
				} else {
					expectEqual(`${label}/decision`, answer.response?.decision, expected.cedar);
					expectEqual(`${label}/errors`, answer.response?.diagnostics.errors.length, 0);
					expectEqual(
						`${label}/reason`,
						answer.response?.diagnostics.reason.join(),
						spec.determining === undefined ? "" : `policy${spec.determining}`,
					);
				}
			}
			// 25 distinct invoices on one bound authority, then the same invoice after each change of
			// authority. A decision kept from an earlier authority would show up here.
			const spec = (id) => mix.fresh.find((each) => each.id === id);
			const bound = engine.bind(record(cases, {}, "").authority);
			for (let index = 0; index < 25; index += 1) {
				const each = spec(mix.repeated[index % mix.repeated.length]);
				const { invoice } = record(cases, each, `repeated-${index}`);
				expectEqual(
					`${mixId}/${each.id}/${variant}/repeated-${index}`,
					engine.outcome(bound(invoice)),
					cases.outcomes[each.expect].rolebook,
				);
			}
			const { invoice } = record(cases, spec(mix.repeated[0]), "authority-reset");
			for (const [step, change, expected] of [
				["granted", {}, "ALLOWED"],
				["removed", { approverOf: [] }, "NOT_GRANTED"],
				["lower-limit", { limit: 89 }, "NOT_GRANTED"],
				["restored", {}, "ALLOWED"],
			])
				expectEqual(
					`${mixId}/authority-${step}/${variant}`,
					engine.outcome(engine.bind(record(cases, change, "").authority)(invoice)),
					expected,
				);
		}
	return { checks, failures };
}

/** The divergent cases. Their recorded outcomes are checked so the ledger cannot go stale. */
export function ledgerCases() {
	const failures = [];
	const ledger = fixtureJson("ledger.json");
	let checks = 0;
	for (const entry of ledger.observed)
		for (const [variant, create] of Object.entries(ENGINES)) {
			const input = record(cases, entry.invoice, entry.invoice.id ?? "invoice-ledger");
			if (entry.invoice.hold === "explicit-null") input.invoice.hold = null;
			if (entry.invoice.color) input.invoice.color = entry.invoice.color;
			const engine = create(entry.policy);
			let actual;
			try {
				const answer = engine.fresh(input);
				actual = engine.outcome(answer);
				if (actual === "EVALUATION_ERROR") actual += `:${answer.response.decision}`;
			} catch {
				actual = "THROWN";
			}
			checks += 1;
			if (actual !== entry[variant])
				failures.push(`ledger/${entry.id}/${variant}: recorded ${entry[variant]}, got ${actual}`);
		}
	// The matched policies pass Cedar's own validator. The unguarded ledger policy does not.
	for (const [policy, valid] of [
		["base", true],
		["rules-4", true],
		["rules-16", true],
		["unguarded", false],
	]) {
		const answer = cedar.validate({
			schema: fixtureText("schema.cedarschema"),
			policies: { staticPolicies: fixtureText(`${policy}.cedar`) },
		});
		checks += 1;
		const actual = answer.type === "success" && answer.validationErrors.length === 0;
		if (actual !== valid)
			failures.push(`cedar validate ${policy}: expected ${valid}, got ${actual}`);
	}
	return { checks, failures };
}
