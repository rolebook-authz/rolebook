import { type ConsoleConnector, createConsoleConnector } from "./connector.js";
import { parseConnectorEnvironment } from "./environment.js";
import type { ConsoleConnectorOptions } from "./options.js";

export type StartConsoleConnectorOptions = Omit<
	ConsoleConnectorOptions,
	"url" | "environmentId" | "serviceKey" | "signingKeys" | "state"
> & {
	/** Defaults to `process.env`. */
	readonly env?: Readonly<Record<string, string | undefined>>;
	/**
	 * Build the state store for the configured environment. Called only when the connector is
	 * enabled, so a disabled configuration constructs nothing.
	 */
	readonly state: (environmentId: string) => ConsoleConnectorOptions["state"];
};

/**
 * Start the Rolebook Console connector from `ROLEBOOK_CONSOLE_URL`, `ROLEBOOK_ENVIRONMENT_ID`,
 * `ROLEBOOK_SERVICE_KEY` and `ROLEBOOK_SIGNING_KEYS`.
 *
 * - None set: returns `undefined` and opens nothing.
 * - Some set, or any malformed: throws before connecting, naming the variables, never values.
 * - All set: returns the running connector. An unreachable console does not fail startup; the
 *   connector keeps retrying with backoff and local sharing is unaffected.
 */
export function startConsoleConnector(
	options: StartConsoleConnectorOptions,
): ConsoleConnector | undefined {
	const { env, state, ...rest } = options;
	const config = parseConnectorEnvironment(env ?? process.env);
	if (!config.enabled) return undefined;
	if (typeof state !== "function") throw new TypeError("Invalid state");
	const connector = createConsoleConnector({
		...rest,
		url: config.url,
		environmentId: config.environmentId,
		serviceKey: config.serviceKey,
		signingKeys: config.signingKeys,
		state: state(config.environmentId),
	});
	connector.start().catch(() => undefined);
	return connector;
}
