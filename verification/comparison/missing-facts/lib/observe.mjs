import { verifyPins as verifyCasbin } from "../../casbin/lib/pins.mjs";
import { verifyPins as verifyCedar } from "../../cedar/lib/pins.mjs";
import { fixtureJson, POLICIES, verifyPins } from "./pins.mjs";

/** Asks every library every case. Nothing here knows an expected answer. */
export async function observe() {
	const pins = verifyPins();
	const casbinPins = verifyCasbin();
	const cedarPins = verifyCedar();
	// Loaded only now, so no unverified package decides anything.
	const { rolebookVariant } = await import("./rolebook.mjs");
	const { casbinVariant } = await import("./casbin.mjs");
	const { cedarValidation, cedarVariant } = await import("./cedar.mjs");
	const { caslVariant } = await import("./casl.mjs");
	const { cerbosVariants, CONFIGURATIONS } = await import("./cerbos.mjs");

	const cases = fixtureJson("cases.json");
	const answers = {};
	for (const policy of POLICIES) {
		answers[`rolebook/${policy}`] = rolebookVariant(policy, cases);
		answers[`casbin/${policy}`] = await casbinVariant(policy, cases);
		answers[`cedar/${policy}`] = cedarVariant(policy, cases, false);
		answers[`cedar/${policy}/schema`] = cedarVariant(policy, cases, true);
		answers[`casl/${policy}`] = await caslVariant(policy, cases);
	}
	const servers = Object.keys(CONFIGURATIONS).map(async (configuration) => [
		configuration,
		await cerbosVariants(configuration, POLICIES, cases),
	]);
	for (const [configuration, byPolicy] of await Promise.all(servers))
		for (const policy of POLICIES) answers[`cerbos/${policy}/${configuration}`] = byPolicy[policy];
	return {
		libraries: {
			casbin: casbinPins.packages.casbin.version,
			"@cedar-policy/cedar-wasm": cedarPins.cedarWasm.version,
			"@casl/ability": pins.packages["@casl/ability"].version,
			cerbos: pins.packages.cerbos.version,
		},
		cedarValidator: Object.fromEntries(POLICIES.map((policy) => [policy, cedarValidation(policy)])),
		answers,
	};
}
