// Container health probe for the decision-service image (Docker `HEALTHCHECK`).
//
// It derives the listener the server actually opened from the same inputs and precedence as
// `runDecisionServer`: TLS files named in the environment win, and keep a client-certificate
// requirement of the configuration module's `server.tls`; otherwise that `server.tls` applies;
// otherwise the listener is plain HTTP. It then sends `GET /healthz` over that scheme. When client certificates are required the probe holds none, so a completed TCP connect is
// the signal instead. The probe never sends credentials and never logs.

import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect } from "node:net";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * The effective listener: `{ tls, clientCertificates }`. `importConfig` loads the configuration
 * module only when the environment does not already decide both.
 */
export async function effectiveListener(env, importConfig) {
	const files = Boolean(env.ROLEBOOK_TLS_KEY_FILE || env.ROLEBOOK_TLS_CERT_FILE);
	if (files && env.ROLEBOOK_TLS_CLIENT_CERT === "require")
		return { tls: true, clientCertificates: true };
	const path = env.ROLEBOOK_DECISION_SERVICE_CONFIG;
	if (!path) throw new Error("ROLEBOOK_DECISION_SERVICE_CONFIG is not set");
	const loaded = await importConfig(resolve(path));
	const tls = loaded?.default?.server?.tls;
	return { tls: files || tls !== undefined, clientCertificates: tls?.requestCert === true };
}

/** Where to reach the listener from inside the container. */
export function probeTarget(env) {
	const port = Number(env.PORT || 8443);
	const host = env.HOST || "0.0.0.0";
	if (host === "0.0.0.0") return { host: "127.0.0.1", port };
	if (host === "::") return { host: "::1", port };
	return { host, port };
}

function probe(target, listener) {
	return new Promise((settle) => {
		if (listener.clientCertificates) {
			const socket = connect(target.port, target.host, () => {
				socket.destroy();
				settle(true);
			});
			socket.on("error", () => settle(false));
			return;
		}
		const request = listener.tls ? httpsRequest : httpRequest;
		const outgoing = request(
			{ ...target, path: "/healthz", rejectUnauthorized: false },
			(response) => {
				response.resume();
				settle(response.statusCode === 200);
			},
		);
		outgoing.on("error", () => settle(false));
		outgoing.end();
	});
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
	setTimeout(() => process.exit(1), 4000).unref();
	try {
		const listener = await effectiveListener(
			process.env,
			(path) => import(pathToFileURL(path).href),
		);
		process.exit((await probe(probeTarget(process.env), listener)) ? 0 : 1);
	} catch {
		process.exit(1);
	}
}
