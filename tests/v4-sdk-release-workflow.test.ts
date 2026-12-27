import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Step = {
	readonly id?: string;
	readonly name?: string;
	readonly if?: string;
	readonly uses?: string;
	readonly run?: string;
	readonly shell?: string;
	readonly "continue-on-error"?: boolean;
	readonly env?: Readonly<Record<string, string>>;
	readonly with?: Readonly<Record<string, string>>;
};
type Job = {
	readonly needs?: string;
	readonly if?: string;
	readonly environment?: string;
	readonly outputs?: Readonly<Record<string, string>>;
	readonly steps: readonly Step[];
};

const workflow = Bun.YAML.parse(
	readFileSync(join(import.meta.dir, "../.github/workflows/sdk-release.yml"), "utf8"),
) as { readonly jobs: { readonly package: Job; readonly publish: Job } };
const { package: packageJob, publish: publishJob } = workflow.jobs;

const RUN_ID = "4242";
const TEMP = "/runner/temp";

type Outputs = Readonly<Record<string, string>>;
type Contexts = Readonly<Record<string, unknown>>;

/** Resolves `${{ a.b.c }}`. As in Actions, a property that does not exist is an empty string. */
function evaluate(text: string, contexts: Contexts): string {
	return text.replace(/\$\{\{\s*([\w.-]+)\s*\}\}/g, (_, path: string) => {
		let value: unknown = contexts;
		for (const key of path.split(".")) value = (value as Contexts | undefined)?.[key];
		return typeof value === "string" ? value : "";
	});
}

function runnerContexts(attempt: number): Contexts {
	return { github: { run_id: RUN_ID, run_attempt: String(attempt) }, runner: { temp: TEMP } };
}

/** Runs one step's script as the runner does, and returns its exit code and step outputs. */
function runScript(step: Step, attempt: number, contexts: Contexts) {
	const directory = mkdtempSync(join(tmpdir(), "sdk-release-step-"));
	try {
		const outputPath = join(directory, "output");
		writeFileSync(outputPath, "");
		const env = Object.fromEntries(
			Object.entries(step.env ?? {}).map(([key, value]) => [key, evaluate(value, contexts)]),
		);
		const result = Bun.spawnSync(
			["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", step.run ?? ""],
			{
				cwd: directory,
				env: {
					PATH: process.env.PATH,
					GITHUB_OUTPUT: outputPath,
					GITHUB_RUN_ID: RUN_ID,
					GITHUB_RUN_ATTEMPT: String(attempt),
					...env,
				},
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const outputs = Object.fromEntries(
			readFileSync(outputPath, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
		);
		return { exitCode: result.exitCode, outputs };
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

function actionIndex(job: Job, action: string): number {
	const found = job.steps.flatMap((step, index) =>
		step.uses?.startsWith(`${action}@`) ? [index] : [],
	);
	expect(found).toHaveLength(1);
	return found[0] ?? -1;
}

/** The package job on one attempt: the name it uploads, and the outputs later attempts keep. */
function runPackage(attempt: number): { uploaded: string; outputs: Outputs } {
	const uploadIndex = actionIndex(packageJob, "actions/upload-artifact");
	const upload = packageJob.steps[uploadIndex];
	const steps: Record<string, { outputs: Outputs }> = {};
	// The upload can only read outputs of the steps before it.
	for (const step of packageJob.steps.slice(0, uploadIndex)) {
		// The identity step needs a checkout, and no artifact name may depend on it.
		if (!step.id || step.id === "identity") continue;
		const result = runScript(step, attempt, runnerContexts(attempt));
		expect(result.exitCode).toBe(0);
		steps[step.id] = { outputs: result.outputs };
	}
	const contexts = { ...runnerContexts(attempt), steps };
	return {
		uploaded: evaluate(upload?.with?.name ?? "", contexts),
		outputs: Object.fromEntries(
			Object.entries(packageJob.outputs ?? {}).map(([key, value]) => [
				key,
				evaluate(value, contexts),
			]),
		),
	};
}

/** The publish job up to its download. `downloaded` is undefined when an earlier step refused. */
function runPublish(attempt: number, outputs: Outputs): { downloaded?: string; path?: string } {
	const contexts = { ...runnerContexts(attempt), needs: { package: { outputs } } };
	const index = actionIndex(publishJob, "actions/download-artifact");
	for (const step of publishJob.steps.slice(0, index)) {
		if (step.run && runScript(step, attempt, contexts).exitCode !== 0) return {};
	}
	const inputs = publishJob.steps[index]?.with ?? {};
	return {
		downloaded: evaluate(inputs.name ?? "", contexts),
		path: evaluate(inputs.path ?? "", contexts),
	};
}

describe("SDK release artifact across run attempts", () => {
	test("each publish attempt downloads what the last package attempt uploaded", () => {
		const first = runPackage(1);
		expect(first.uploaded).toBe("sdk-release-4242-1");
		expect(runPublish(1, first.outputs)).toEqual({
			downloaded: "sdk-release-4242-1",
			path: `${TEMP}/sdk-publish-4242-1`,
		});
		// Re-running only the failed publish job keeps the outputs of the first package attempt.
		expect(runPublish(2, first.outputs)).toEqual({
			downloaded: "sdk-release-4242-1",
			path: `${TEMP}/sdk-publish-4242-2`,
		});
		const third = runPackage(3);
		expect(third.uploaded).toBe("sdk-release-4242-3");
		expect(runPublish(3, third.outputs)).toEqual({
			downloaded: "sdk-release-4242-3",
			path: `${TEMP}/sdk-publish-4242-3`,
		});
	});

	test("a missing, empty, or malformed artifact name stops before the download", () => {
		const { outputs } = runPackage(1);
		const keys = Object.keys(outputs).filter((key) => outputs[key] === "sdk-release-4242-1");
		expect(keys).toHaveLength(1);
		const key = keys[0] ?? "";
		expect(runPublish(2, {})).toEqual({});
		for (const name of [
			"",
			" ",
			"*",
			"sdk-release-4242-*",
			"sdk-release-4242-",
			"sdk-release-4242-0",
			"sdk-release-4242-01",
			"sdk-release-4242-1x",
			"sdk-release-4242-1 ",
			"sdk-release-4242-1\n",
			"other\nsdk-release-4242-1",
			"x-sdk-release-4242-1",
			"sdk-release-4243-1",
			"sdk-release--1",
			"sdk-release-4242",
		]) {
			expect({ name, publish: runPublish(2, { ...outputs, [key]: name }) }).toEqual({
				name,
				publish: {},
			});
		}
	});

	test("the guard cannot be skipped and the download selects one artifact by name", () => {
		const index = actionIndex(publishJob, "actions/download-artifact");
		const guards = publishJob.steps.slice(0, index).filter((step) => step.run);
		expect(guards).toHaveLength(1);
		expect(guards[0]?.shell).toBe("bash");
		expect(guards[0]?.if).toBeUndefined();
		expect(guards[0]?.["continue-on-error"]).toBeUndefined();
		const download = publishJob.steps[index];
		expect(download?.if).toBeUndefined();
		expect(Object.keys(download?.with ?? {}).sort()).toEqual(["name", "path"]);
		expect(download?.with?.name).toBe(guards[0]?.env?.ARTIFACT_NAME ?? "");
		expect(publishJob.needs).toBe("package");
		expect(publishJob.environment).toBe("Release");
		expect(publishJob.if).toContain("github.event_name == 'workflow_dispatch'");
		expect(publishJob.if).toContain("github.ref == 'refs/heads/main'");
	});
});
