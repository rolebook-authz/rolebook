import { lookup } from "node:dns/promises";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";
import { CheckError } from "./task.ts";

const ALLOWED_ENV = new Set(["PATH", "HOME", "HOSTNAME", "NODE_VERSION", "YARN_VERSION"]);
const ALLOWED_MOUNTS = [
	/^\/$/,
	/^\/(proc|dev|sys)(\/|$)/,
	/^\/etc\/(resolv\.conf|hostname|hosts)$/,
	/^\/(tmp|inputs|consumer)$/,
];

export type Surroundings = {
	uid: number | undefined;
	status: string;
	mounts: string;
	interfaces: string[];
	env: string[];
	dockerSocket: boolean;
	writable: string[];
	reachable: string[];
};

/** Names what is wrong with the surroundings of the consumer, or nothing when they are isolated. */
export function isolationFaults(found: Surroundings): string[] {
	const faults: string[] = [];
	const field = (name: string) =>
		new RegExp(`^${name}:\\s*(\\S+)$`, "m").exec(found.status)?.[1] ?? "";
	if (!found.uid) faults.push("root user");
	if (!["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"].every((set) => /^0+$/.test(field(set))))
		faults.push("capabilities");
	if (field("NoNewPrivs") !== "1") faults.push("new privileges");
	const mounts = found.mounts
		.split("\n")
		.filter(Boolean)
		.map((line) => line.split(" ")[4] ?? "");
	if (
		!mounts.includes("/consumer") ||
		mounts.some((mount) => !ALLOWED_MOUNTS.some((allowed) => allowed.test(mount)))
	)
		faults.push("mounts");
	if (found.interfaces.some((name) => name !== "lo")) faults.push("network interfaces");
	if (found.env.some((name) => !ALLOWED_ENV.has(name))) faults.push("environment");
	if (found.dockerSocket) faults.push("Docker socket");
	if (found.writable.length > 0) faults.push("writable inputs");
	if (found.reachable.length > 0) faults.push("network access");
	return faults;
}

function opens(host: string, port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = connect({ host, port, timeout: 2000 });
		const end = (open: boolean) => {
			socket.destroy();
			resolve(open);
		};
		socket.on("connect", () => end(true));
		for (const event of ["timeout", "error"]) socket.on(event, () => end(false));
	});
}

function canWrite(directory: string): boolean {
	try {
		writeFileSync(`${directory}/.write-probe`, "");
		return true;
	} catch {
		return false;
	}
}

const CONTAINER = {
	process: "/proc/self",
	sockets: ["/var/run/docker.sock", "/run/docker.sock"],
	readOnly: ["/", "/inputs", "/consumer"],
	address: { host: "1.1.1.1", port: 443 },
	resolve: lookup.bind(null, "registry.npmjs.org"),
};

export async function inspectSurroundings(
	probe: Omit<typeof CONTAINER, "resolve"> & { resolve: () => Promise<unknown> },
): Promise<Surroundings> {
	const [tcp, dns] = await Promise.all([
		opens(probe.address.host, probe.address.port),
		probe.resolve().then(
			() => true,
			() => false,
		),
	]);
	return {
		uid: process.getuid?.(),
		status: readFileSync(`${probe.process}/status`, "utf8"),
		mounts: readFileSync(`${probe.process}/mountinfo`, "utf8"),
		interfaces: Object.keys(networkInterfaces()),
		env: Object.keys(process.env),
		dockerSocket: probe.sockets.some((path) => existsSync(path)),
		writable: probe.readOnly.filter(canWrite),
		reachable: [...(tcp ? ["tcp"] : []), ...(dns ? ["dns"] : [])],
	};
}

/** Proves the isolation from inside the container that is about to run the consumer. */
export async function assertIsolated(
	probe: Parameters<typeof inspectSurroundings>[0] = CONTAINER,
): Promise<void> {
	if (isolationFaults(await inspectSurroundings(probe)).length > 0)
		throw new CheckError("ISOLATION_UNPROVEN");
}
