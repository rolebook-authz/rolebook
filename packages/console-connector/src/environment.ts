import { keyIdFor, type SigningPublicKey } from "@rolebook/console-protocol";
import { validConsoleUrl, validSigningKey } from "./options.js";

/** The four settings that turn the connector on. All or none must be set. */
export const CONNECTOR_ENVIRONMENT_VARIABLES = Object.freeze([
	"ROLEBOOK_CONSOLE_URL",
	"ROLEBOOK_ENVIRONMENT_ID",
	"ROLEBOOK_SERVICE_KEY",
	"ROLEBOOK_SIGNING_KEYS",
] as const);

export type ConnectorConfigurationResult =
	| { readonly enabled: false }
	| {
			readonly enabled: true;
			readonly url: string;
			readonly environmentId: string;
			readonly serviceKey: string;
			readonly signingKeys: readonly SigningPublicKey[];
	  };

const ENVIRONMENT_ID = /^[\x21-\x7e]{1,128}$/;

/**
 * `ROLEBOOK_SIGNING_KEYS`: a comma-separated list of 1..8 base64url Ed25519 public keys, each
 * optionally prefixed by its key ID and a colon (`sk_…:key`). A stated key ID must equal the ID
 * derived from the key. Throws on anything else.
 */
export function parseSigningKeys(value: string): readonly SigningPublicKey[] {
	const entries = value
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
	if (entries.length < 1 || entries.length > 8)
		throw new TypeError("Invalid ROLEBOOK_SIGNING_KEYS");
	const keys = entries.map((entry) => {
		const colon = entry.indexOf(":");
		const publicKey = colon === -1 ? entry : entry.slice(colon + 1);
		const key = { kid: colon === -1 ? keyIdFor(publicKey) : entry.slice(0, colon), publicKey };
		if (!validSigningKey(key)) throw new TypeError("Invalid ROLEBOOK_SIGNING_KEYS");
		return Object.freeze(key);
	});
	if (new Set(keys.map((key) => key.kid)).size !== keys.length)
		throw new TypeError("Invalid ROLEBOOK_SIGNING_KEYS");
	return Object.freeze(keys);
}

/**
 * Read the connector settings. None set: disabled. All four set and well formed: enabled.
 * Anything else throws, naming the variables but never their values, so a half-configured
 * deployment fails at startup instead of running without the console.
 */
export function parseConnectorEnvironment(
	env: Readonly<Record<string, string | undefined>>,
): ConnectorConfigurationResult {
	// A getter can change between the presence check and validation. Read only the four settings.
	const settings = Object.fromEntries(
		CONNECTOR_ENVIRONMENT_VARIABLES.map((name) => [name, env[name]] as const),
	);
	const missing = CONNECTOR_ENVIRONMENT_VARIABLES.filter(
		(name) => settings[name] === undefined || settings[name] === "",
	);
	if (missing.length === CONNECTOR_ENVIRONMENT_VARIABLES.length)
		return Object.freeze({ enabled: false });
	if (missing.length > 0) {
		throw new TypeError(`Incomplete Rolebook Console configuration: missing ${missing.join(", ")}`);
	}
	const {
		ROLEBOOK_CONSOLE_URL: url,
		ROLEBOOK_ENVIRONMENT_ID: environmentId,
		ROLEBOOK_SERVICE_KEY: serviceKey,
		ROLEBOOK_SIGNING_KEYS: keys,
	} = settings;
	if (!validConsoleUrl(url)) throw new TypeError("Invalid ROLEBOOK_CONSOLE_URL");
	if (typeof environmentId !== "string" || !ENVIRONMENT_ID.test(environmentId))
		throw new TypeError("Invalid ROLEBOOK_ENVIRONMENT_ID");
	if (typeof serviceKey !== "string" || /\s/.test(serviceKey) || serviceKey.length > 4096)
		throw new TypeError("Invalid ROLEBOOK_SERVICE_KEY");
	if (typeof keys !== "string") throw new TypeError("Invalid ROLEBOOK_SIGNING_KEYS");
	const signingKeys = parseSigningKeys(keys);
	return Object.freeze({ enabled: true, url, environmentId, serviceKey, signingKeys });
}
