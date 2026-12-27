/**
 * Runs the consumer programs of the published SDK check against this checkout's clients, so that a
 * change to a client or to its program cannot break the check unnoticed. It uses the installed
 * toolchain and no container, and says nothing about a published release.
 *
 *     bun sdks/tests/published-consumer.ts <python|go|rust>
 */
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkContract, readContract } from "../../scripts/release/published/contract";
import {
	cargoManifest,
	GO_MODULE,
	RUST_CONSUMER,
} from "../../scripts/release/published/sdk-checks";

const root = join(import.meta.dir, "../..");
const published = join(root, "scripts/release/published");
const python = process.env.PYTHON ?? "python3";
const scratch = mkdtempSync(join(tmpdir(), "rolebook-sdk-consumer-"));

function run(argv: string[], env: Record<string, string> = {}): string {
	const result = Bun.spawnSync(argv, {
		cwd: scratch,
		env: { ...process.env, ...env },
		stderr: "inherit",
		timeout: 280_000,
	});
	if (!result.success) throw new Error(`${argv[0]} failed`);
	return result.stdout.toString();
}

/** Builds the program against the checkout and returns the command that starts it. */
const builds: Record<string, () => string[]> = {
	python: () => [python, "-B", join(published, "consumer/python/main.py")],
	go: () => {
		copyFileSync(join(published, "consumer/go/main.go"), join(scratch, "main.go"));
		writeFileSync(
			join(scratch, "go.mod"),
			`module consumer\n\ngo 1.23.0\n\nrequire ${GO_MODULE} v0.0.0\n\nreplace ${GO_MODULE} => ${join(root, "sdks/go")}\n`,
		);
		run(["go", "vet", "."], { GOWORK: "off", GOPROXY: "off" });
		run(["go", "build", "-o", "client", "."], { GOWORK: "off", GOPROXY: "off" });
		return [join(scratch, "client")];
	},
	rust: () => {
		mkdirSync(join(scratch, "src"));
		copyFileSync(join(published, "consumer/rust/main.rs"), join(scratch, "src/main.rs"));
		writeFileSync(
			join(scratch, "Cargo.toml"),
			cargoManifest("0.0.0").replace(
				/^rolebook = .*$/m,
				`rolebook = { path = ${JSON.stringify(join(root, "sdks/rust"))} }`,
			),
		);
		// Starts from the SDK's lock, so the dependencies its own tests just built are reused.
		copyFileSync(join(root, "sdks/rust/Cargo.lock"), join(scratch, "Cargo.lock"));
		const target = process.env.CARGO_TARGET_DIR ?? join(scratch, "target");
		run(["cargo", "build", "--offline", "--target-dir", target]);
		return [join(target, "debug", RUST_CONSUMER)];
	},
};

try {
	const language = process.argv[2] ?? "";
	const build = builds[language];
	if (!build) throw new Error("Expected python, go or rust");
	const argv = build();
	const contract = readContract(
		readFileSync(join(root, "sdks/conformance/decision-service-v1.json"), "utf8"),
	);
	const request = join(scratch, "request.json");
	writeFileSync(
		request,
		JSON.stringify({
			commands: [
				{
					id: "client",
					argv: [...argv, "{stub}", ...contract.args],
					cwd: scratch,
					env: { PATH: process.env.PATH, PYTHONPATH: join(root, "sdks/python/src") },
					timeoutMs: 30_000,
				},
			],
			responses: contract.responses,
		}),
	);
	const stage = JSON.parse(
		run([python, "-I", "-B", join(published, "container/stage.py"), request]),
	);
	checkContract(contract, stage.value);
	console.log(`The ${language} consumer program passed against this checkout.`);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
