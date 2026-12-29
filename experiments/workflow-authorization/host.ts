/**
 * Runs the workflow in this process on Workflow's Local World, over the Rolebook stack of
 * `examples/sharing-hono-sqlite`. The example's own `rename_page` handler makes every edit.
 */
import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	BaseBuilder,
	createBaseBuilderConfig,
	createWorkflowQueueTrigger,
} from "@workflow/builders";
import { createWorld, type LocalWorld } from "@workflow/world-local";
import { getRun, resumeHook, start } from "workflow/api";
import { hydrateResourceIO, observabilityRevivers } from "workflow/observability";
import { setWorld } from "workflow/runtime";
import type { AgentStack } from "../../examples/sharing-hono-sqlite/src/agent-runs/stack.js";
import { createPageTools } from "../../examples/sharing-hono-sqlite/src/agent-runs/tools.js";
import type { renameAfterApproval } from "./workflows/rename-page.js";

/** What Workflow stores as the input of a run. `credentialRef` names a credential and is not one. */
export interface PageEdit {
	readonly credentialRef: string;
	readonly pageId: string;
	readonly title: string;
}

export interface StepCall {
	readonly toolCallId: string;
	readonly attempt: number;
}

export interface EditOutcome {
	readonly code: "committed" | "replayed" | "REFUSED" | "CONFLICT" | "UNAVAILABLE" | (string & {});
	readonly toolCallId: string;
	/** Rolebook's receipt, when this attempt committed or replayed the edit. */
	readonly receiptId?: string;
	/**
	 * A refusal can follow a lost reply. Only receipt and void give a definitive answer
	 * about an earlier effect. The workflow preserves any unresolved status.
	 */
	readonly settled?: "receipt" | "void" | "unavailable" | "unknown" | "conflict";
	/** The example can retry the transaction within one Workflow step attempt. */
	readonly uncertain?: boolean;
}

type Run = Extract<Awaited<ReturnType<AgentStack["runs"]["bind"]>>, { ok: true }>["run"];
type UpdateResult = Awaited<ReturnType<Run["update"]>>;

export interface StepHost {
	check(edit: PageEdit): Promise<string>;
	rename(edit: PageEdit, call: StepCall): Promise<EditOutcome>;
	settle(edit: PageEdit, outcome: EditOutcome): Promise<EditOutcome>;
}

export function createStepHost(options: {
	readonly stack: AgentStack;
	/** Reads a credential from the application's own secret storage. */
	readonly credential: (ref: string) => string | undefined;
	/** Stands between Rolebook's answer and Workflow, where a test loses the answer. */
	readonly around?: (edit: () => Promise<EditOutcome>, call: StepCall) => Promise<EditOutcome>;
	/** Stands around the one Rolebook transaction of an edit, where a test makes storage busy. */
	readonly aroundUpdate?: (update: () => Promise<UpdateResult>) => Promise<UpdateResult>;
}): StepHost {
	const { stack, aroundUpdate = (update) => update() } = options;
	const report = (error: unknown) => console.error("page tool internal error", error);
	const credentialOf = (edit: PageEdit) => {
		const credential = options.credential(edit.credentialRef);
		// Retrying cannot help, but Workflow bounds the retries and the run then fails.
		if (credential === undefined) throw new Error("The run credential is not available");
		return credential;
	};
	return {
		async check(edit) {
			const bound = await stack.runs.bind(credentialOf(edit));
			if (!bound.ok) return bound.code;
			const resource = { type: "page", id: edit.pageId };
			return (await bound.run.check({ resource, permission: "page:read" })).code;
		},
		rename(edit, call) {
			const { toolCallId, attempt } = call;
			const work = async (): Promise<EditOutcome> => {
				const credential = credentialOf(edit);
				let receiptId: string | undefined;
				let uncertain = false;
				// The handler answers without the receipt, so read it from the `update()` it calls.
				const tools = createPageTools(
					stack.executor,
					{
						...stack.runs,
						async bind(presented) {
							const bound = await stack.runs.bind(presented);
							if (!bound.ok) return bound;
							const { run } = bound;
							const update: typeof run.update = async (id, input) => {
								const result = await aroundUpdate(() => run.update(id, input));
								if (result.ok) receiptId = result.receipt.receiptId;
								else if (result.code === "UNAVAILABLE") uncertain = true;
								return result;
							};
							return { ok: true, run: { ...run, update } };
						},
					},
					report,
				);
				const { pageId, title } = edit;
				const result = await tools.renamePage(credential, { toolCallId, pageId, title });
				if (result.ok)
					return { code: result.status, toolCallId, ...(receiptId !== undefined && { receiptId }) };
				const refusedAfterAttempt = result.code === "REFUSED" && (attempt > 1 || uncertain);
				return { code: result.code, toolCallId, ...(refusedAfterAttempt && { uncertain: true }) };
			};
			return options.around === undefined ? work() : options.around(work, call);
		},
		async settle(edit, { code, toolCallId }) {
			const tools = createPageTools(stack.executor, stack.runs, report);
			const result = await tools.settle(credentialOf(edit), toolCallId);
			return {
				code,
				toolCallId,
				settled: result.status,
				...(result.status === "receipt" && { receiptId: result.receipt.receiptId }),
			};
		},
	};
}

const OUTPUT = join(import.meta.dir, "dist");
const BUNDLE = join(OUTPUT, "workflows.mjs");

/** Compiles `workflows/` the way `@workflow/vitest` does, for direct import by this process. */
class ExperimentBuilder extends BaseBuilder {
	constructor() {
		super({
			...createBaseBuilderConfig({ workingDir: import.meta.dir, dirs: ["workflows"] }),
			buildTarget: "next",
			development: true,
			suppressCreateWorkflowsBundleLogs: true,
			suppressCreateManifestLogs: true,
		});
	}

	override async build(): Promise<void> {
		await mkdir(OUTPUT, { recursive: true });
		const { manifest } = await this.createCombinedBundle({
			inputFiles: await this.getInputFiles(),
			stepsOutfile: join(OUTPUT, "steps.mjs"),
			flowOutfile: BUNDLE,
			format: "esm",
			bundleFinalOutput: false,
			externalizeNonSteps: true,
			bundleTransitiveLocalStepDependencies: true,
		});
		await this.createManifest({ workflowBundlePath: BUNDLE, manifestDir: OUTPUT, manifest });
	}
}

export const buildWorkflows = () => new ExperimentBuilder().build();

function workflowId(): string {
	const manifest = JSON.parse(readFileSync(join(OUTPUT, "manifest.json"), "utf8")) as {
		workflows: Record<string, Record<string, { workflowId: string }>>;
	};
	const ids = Object.values(manifest.workflows).flatMap(
		(file) => file.renameAfterApproval?.workflowId ?? [],
	);
	if (ids.length !== 1 || ids[0] === undefined)
		throw new Error(`Expected one renameAfterApproval workflow, found ${ids.length}`);
	return ids[0];
}

export type RenameResult = Awaited<ReturnType<typeof renameAfterApproval>>;

/** Opens the Local World in `dataDir`, which also continues the runs an earlier process left. */
export async function openWorkflows(dataDir: string, host: StepHost) {
	const bundle = (await import(pathToFileURL(BUNDLE).href)) as {
		POST(request: Request): Promise<Response>;
	};
	// Match the SDK's queue namespace. Local World falls back to HTTP for an unregistered prefix.
	// Keep even that fallback off any inherited app URL. Port zero has no listening service.
	const world: LocalWorld = createWorld({
		dataDir,
		recoverActiveRuns: true,
		baseUrl: "http://127.0.0.1:0",
	});
	async function close(): Promise<void> {
		setWorld(undefined);
		delete (globalThis as { rolebookStepHost?: StepHost }).rolebookStepHost;
		await world.close?.();
	}
	try {
		// Queue triggers end in a wildcard. Direct handlers take just the prefix.
		const { topic } = createWorkflowQueueTrigger();
		world.registerHandler(topic.slice(0, -1), (request) => bundle.POST(request));
		Object.assign(globalThis, { rolebookStepHost: host });
		setWorld(world);
		await world.start?.();
	} catch (error) {
		await close();
		throw error;
	}

	/** The token of the hook the run waits for, once it waits. */
	async function pausedAt(runId: string): Promise<string> {
		const deadline = Date.now() + 20_000;
		while (Date.now() < deadline) {
			const [hook] = (await world.hooks.list({ runId })).data;
			if (hook !== undefined) return hook.token;
			await Bun.sleep(20);
		}
		throw new Error(`Run ${runId} did not pause`);
	}
	return {
		pausedAt,
		/** Starts a run and waits until it is paused before the write. */
		async startPaused(edit: PageEdit) {
			const run = await start<[PageEdit], RenameResult>({ workflowId: workflowId() }, [edit], {
				// Workflow's default engine needs parts of `node:vm` that Bun 1.4.3 does not have.
				runtime: "quickjs",
				allowSpeculativeDecisions: false,
			});
			return { runId: run.runId, token: await pausedAt(run.runId) };
		},
		async resume(token: string): Promise<void> {
			await resumeHook(token, { approved: true });
		},
		result: (runId: string) => getRun<RenameResult>(runId).returnValue,
		/** Everything Workflow recorded for the run, in order and decoded. */
		async events(runId: string) {
			const { data } = await world.events.list({
				runId,
				pagination: { limit: 1000 },
				resolveData: "all",
			});
			return data.map((event) => hydrateResourceIO(event, observabilityRevivers));
		},
		close,
	};
}

export type Workflows = Awaited<ReturnType<typeof openWorkflows>>;
