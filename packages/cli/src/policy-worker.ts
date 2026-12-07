// Runs in a child process that loadPolicy starts with only PATH in its environment, in an empty
// working directory. It imports one policy module, builds the policy from the original export with
// core's definePolicy, and writes core's canonical JSON of the result to file descriptor 3. So the
// policy that comes back is the one core accepted, not a JSON.stringify copy that could drop an
// `undefined` or run a `toJSON`. It never writes the module's error text, only a Rolebook policy
// error, and nothing to stdout, which the module itself may write to. This is not a sandbox.
import { writeSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { POLICY_CODES } from "./policy-codes.js";

const [path = "", exportName = ""] = process.argv.slice(2);

function missingRolebook(error: unknown): boolean {
	// Bun reports a failed resolution with a ResolveMessage, which is not an Error.
	const fields = (error ?? {}) as { code?: unknown; message?: unknown };
	const text = `${String(fields.code ?? "")} ${String(fields.message ?? "")}`;
	return (
		/ERR_MODULE_NOT_FOUND|Cannot find (?:package|module)/.test(text) &&
		/['"]@rolebook\/core['"/]/.test(text)
	);
}

async function answer(): Promise<Record<string, unknown>> {
	let value: unknown;
	try {
		const module = (await import(pathToFileURL(path).href)) as Record<string, unknown>;
		const names = exportName === "" ? ["policy", "default"] : [exportName];
		const name = names.find(
			(candidate) => Object.hasOwn(module, candidate) && module[candidate] !== undefined,
		);
		if (name === undefined) return { ok: false, code: "NO_EXPORT" };
		value = module[name];
	} catch (error) {
		return { ok: false, code: missingRolebook(error) ? "MISSING_PEER" : "LOAD_FAILED" };
	}
	let core: typeof import("@rolebook/core");
	try {
		core = await import("@rolebook/core");
	} catch (error) {
		return { ok: false, code: missingRolebook(error) ? "MISSING_PEER" : "PEER_FAILED" };
	}
	if (typeof core.definePolicy !== "function" || typeof core.canonicalPolicyJson !== "function") {
		return { ok: false, code: "PEER_FAILED" };
	}
	try {
		const defined = core.definePolicy(value as never);
		// The canonical form leaves out the version label; it is part of what doctor reports.
		const canonical = JSON.parse(core.canonicalPolicyJson(defined)) as Record<string, unknown>;
		const version = (defined as { version?: unknown }).version;
		return {
			ok: true,
			json: JSON.stringify(version === undefined ? canonical : { version, ...canonical }),
		};
	} catch (error) {
		// Only core's error code crosses the boundary: a message can carry text from the module,
		// such as an error a configuration-backed getter threw while core read the export.
		const code = error instanceof core.PolicyError ? error.code : undefined;
		const policyCode = typeof code === "string" && POLICY_CODES.has(code) ? code : undefined;
		return {
			ok: false,
			code: "POLICY_INVALID",
			...(policyCode === undefined ? {} : { policyCode }),
		};
	}
}

writeSync(3, JSON.stringify(await answer()));
process.exit(0);
