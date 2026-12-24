import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createDecisionService } from "../service.js";
import type { DecisionServiceConfig } from "../types.js";
import {
	configurationError,
	INVALID_CONFIGURATION,
	type DecisionServerTlsOptions,
	type DecisionServerOptions,
} from "./options.js";
import { createDecisionServer, type DecisionServer, type DecisionServerAddress } from "./server.js";

/** The default export of the module named by `ROLEBOOK_DECISION_SERVICE_CONFIG`. */
export interface DecisionServerModuleConfig {
	readonly service: DecisionServiceConfig;
	readonly server?: DecisionServerOptions;
}

type Signal = "SIGTERM" | "SIGINT";

export interface RunDecisionServerOptions {
	readonly env: Readonly<Record<string, string | undefined>>;
	/** Loads the configuration module. Defaults to a dynamic `import()` of the resolved path. */
	readonly importConfig?: (path: string) => Promise<unknown>;
	/** Reads a PEM file. Defaults to `node:fs/promises` `readFile`. */
	readonly readFile?: (path: string) => Promise<Uint8Array>;
	/** Receives the startup and shutdown lines. Defaults to stdout. */
	readonly log?: (line: string) => void;
	/** Where SIGTERM and SIGINT handlers are installed. Defaults to `process`. */
	readonly signals?: {
		once(signal: Signal, handler: () => void): unknown;
		removeListener(signal: Signal, handler: () => void): unknown;
	};
}

export interface RunningDecisionServer {
	readonly server: DecisionServer;
	readonly address: DecisionServerAddress;
	/** Graceful stop, as on SIGTERM. Idempotent. */
	stop(): Promise<void>;
}

const SIGNALS: readonly Signal[] = ["SIGTERM", "SIGINT"];

function configError(message: string): never {
	throw configurationError(`decision-service: ${message}`);
}

/**
 * Codes a startup failure line may name. Anything else, including every error message, is reported
 * as `startup_failed`: a configuration module's error text can carry secrets or connection strings.
 */
const STARTUP_CODES = new Set([
	INVALID_CONFIGURATION,
	"EADDRINUSE",
	"EADDRNOTAVAIL",
	"EACCES",
	"EPERM",
	"ENOENT",
	"EISDIR",
	"ERR_MODULE_NOT_FOUND",
]);

/** The one stderr line for a failed start: a fixed, allowlisted code and never error text. */
export function startupFailureLine(error: unknown): string {
	let code: unknown;
	try {
		code = (error as { readonly code?: unknown } | null | undefined)?.code;
	} catch {
		code = undefined;
	}
	const named = typeof code === "string" && STARTUP_CODES.has(code) ? code : "startup_failed";
	return `decision-service: failed to start: ${named}`;
}

function readPort(value: string | undefined): number {
	if (value === undefined || value === "") return 8443;
	if (!/^[0-9]{1,5}$/.test(value) || Number(value) > 65535)
		configError("PORT must be an integer from 0 to 65535");
	return Number(value);
}

async function readTls(
	env: RunDecisionServerOptions["env"],
	read: (path: string) => Promise<Uint8Array>,
	configured: DecisionServerTlsOptions | undefined,
): Promise<DecisionServerTlsOptions | undefined> {
	const keyFile = env["ROLEBOOK_TLS_KEY_FILE"];
	const certFile = env["ROLEBOOK_TLS_CERT_FILE"];
	const caFile = env["ROLEBOOK_TLS_CA_FILE"];
	const clientCert = env["ROLEBOOK_TLS_CLIENT_CERT"];
	if (clientCert !== undefined && clientCert !== "" && clientCert !== "require")
		configError("ROLEBOOK_TLS_CLIENT_CERT must be unset or 'require'");
	if (!keyFile && !certFile) {
		if (caFile || clientCert)
			configError("TLS client settings need ROLEBOOK_TLS_KEY_FILE and _CERT_FILE");
		return configured;
	}
	if (!keyFile || !certFile)
		configError("ROLEBOOK_TLS_KEY_FILE and ROLEBOOK_TLS_CERT_FILE must be set together");
	// The files replace the server's own key and certificate. What the module asks of clients stays:
	// the environment can add or tighten a client-certificate requirement, never drop one.
	const requestCert = clientCert === "require" ? true : configured?.requestCert;
	const ca = caFile ? await read(caFile) : configured?.ca;
	if (requestCert && ca === undefined)
		configError(
			"required client certificates need ROLEBOOK_TLS_CA_FILE or the module's server.tls.ca",
		);
	return {
		key: await read(keyFile),
		cert: await read(certFile),
		...(ca === undefined ? {} : { ca }),
		...(requestCert === undefined ? {} : { requestCert }),
		...(configured?.minVersion === undefined ? {} : { minVersion: configured.minVersion }),
	};
}

/**
 * The container entry point: loads the configuration module (configuration is code, because
 * verifiers and authority providers are code), builds the service and server, listens, and shuts
 * down gracefully on SIGTERM or SIGINT. It logs only startup and shutdown lines.
 */
export async function runDecisionServer(
	options: RunDecisionServerOptions,
): Promise<RunningDecisionServer> {
	const { env } = options;
	const log = options.log ?? ((line: string) => void process.stdout.write(`${line}\n`));
	const importConfig =
		options.importConfig ??
		((path: string) => import(pathToFileURL(path).href) as Promise<unknown>);
	const read = options.readFile ?? ((path: string) => readFile(path));
	const signals = options.signals ?? process;

	const configPath = env["ROLEBOOK_DECISION_SERVICE_CONFIG"];
	if (!configPath)
		configError("ROLEBOOK_DECISION_SERVICE_CONFIG must name the configuration module");
	const port = readPort(env["PORT"]);
	const host = env["HOST"] || "0.0.0.0";
	const loaded = (await importConfig(resolve(configPath))) as { default?: unknown } | null;
	const config = loaded?.default as Partial<DecisionServerModuleConfig> | undefined;
	if (config === null || typeof config !== "object" || config.service === undefined)
		configError("the configuration module's default export must be { service, server? }");
	const tls = await readTls(env, read, config.server?.tls);

	const service = createDecisionService(config.service);
	let server: DecisionServer;
	let address: DecisionServerAddress;
	try {
		server = createDecisionServer({
			...config.server,
			...(tls === undefined ? {} : { tls }),
			service,
		});
		address = await server.listen({ port, host });
	} catch (error) {
		await service.close();
		throw error;
	}

	let stopping: Promise<void> | undefined;
	const onSignal = (): void => void stop();
	const stop = (): Promise<void> => {
		if (stopping === undefined) {
			for (const signal of SIGNALS) signals.removeListener(signal, onSignal);
			log("decision-service: shutting down");
			stopping = server.close().then(() => log("decision-service: stopped"));
		}
		return stopping;
	};
	for (const signal of SIGNALS) signals.once(signal, onSignal);
	const scheme = tls === undefined ? "http" : "https";
	const mutual = tls?.requestCert === true ? ", client certificates required" : "";
	log(`decision-service: listening on ${scheme}://${address.address}:${address.port}${mutual}`);
	return Object.freeze({ server, address, stop });
}
