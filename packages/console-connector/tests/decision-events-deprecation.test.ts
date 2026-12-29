/**
 * Sending decision events to the console is deprecated, not removed: the built declarations mark
 * exactly the names below, and an application that uses them gets the behavior it had.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { DecisionEventWire, generateSigningKeyPair } from "@rolebook/console-protocol";
import { FakeCloud } from "@rolebook/console-protocol/testing";
import { createDecisionEvent } from "@rolebook/core";
import ts from "typescript-v6";
import {
	type ConsoleConnector,
	type ConsoleConnectorOptions,
	createConsoleConnector,
	createMemoryConnectorStateStore,
} from "../src/index.js";
import { CONSOLE, ENVIRONMENT, PRIYA, PROJECT, schema, SERVICE_KEY, TENANT } from "./fixture.js";

const PACKAGES = join(import.meta.dir, "../..");
const CONNECTOR = join(PACKAGES, "console-connector/dist/index.d.ts");
const PROTOCOL = join(PACKAGES, "console-protocol/dist/index.d.ts");

/** The deprecated exports of a built package, and the deprecated members of its exported types. */
function deprecated(program: ts.Program, declarations: string): string[] {
	const checker = program.getTypeChecker();
	const source = program.getSourceFile(declarations);
	const module = source && checker.getSymbolAtLocation(source);
	if (!module) throw new Error(`Build the package first: ${declarations} is missing`);
	// A string type has the members of `String`, some of which TypeScript itself deprecates.
	const marked = (symbol: ts.Symbol) =>
		symbol.getJsDocTags(checker).some((tag) => tag.name === "deprecated") &&
		!symbol.declarations?.some((declaration) =>
			program.isSourceFileDefaultLibrary(declaration.getSourceFile()),
		);
	return checker
		.getExportsOfModule(module)
		.flatMap((entry) => {
			const symbol = entry.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(entry) : entry;
			const members =
				symbol.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias)
					? checker.getDeclaredTypeOfSymbol(symbol).getProperties()
					: [];
			return [
				...(marked(symbol) ? [entry.name] : []),
				...members.filter(marked).map((member) => `${entry.name}.${member.name}`),
			];
		})
		.sort();
}

test("the built declarations deprecate exactly the decision event delivery", () => {
	const program = ts.createProgram([CONNECTOR, PROTOCOL], {
		module: ts.ModuleKind.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler,
		skipLibCheck: true,
		strict: true,
		target: ts.ScriptTarget.ESNext,
		types: [],
	});
	expect(deprecated(program, CONNECTOR)).toEqual([
		"ConsoleConnector.sendDecisionEvents",
		"ConsoleConnectorOptions.enableDecisionEvents",
		"StartConsoleConnectorOptions.enableDecisionEvents",
	]);
	expect(deprecated(program, PROTOCOL)).toEqual([
		"DecisionAck",
		"DecisionBatch",
		"DecisionEventWire",
		"DecisionNack",
	]);
}, 30_000);

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A connector that said hello to a console, and everything the process printed or warned about. */
async function connected(overrides: Partial<ConsoleConnectorOptions>) {
	const printed: unknown[][] = [];
	const record = (...args: unknown[]) => void printed.push(args);
	const spies = [
		spyOn(process, "emitWarning").mockImplementation(record as typeof process.emitWarning),
		...(["debug", "error", "info", "log", "warn"] as const).map((level) =>
			spyOn(console, level).mockImplementation(record),
		),
	];
	cleanups.push(() => {
		for (const spy of spies) spy.mockRestore();
	});
	const key = await generateSigningKeyPair();
	const cloud = new FakeCloud().start({
		port: 0,
		environmentId: ENVIRONMENT,
		serviceKey: SERVICE_KEY,
		signingKey: key,
	});
	cleanups.push(() => cloud.stop());
	const connector: ConsoleConnector = createConsoleConnector({
		url: cloud.url,
		environmentId: ENVIRONMENT,
		serviceKey: SERVICE_KEY,
		signingKeys: [{ kid: key.kid, publicKey: key.publicKey }],
		sharing: { forTenant: () => ({}) as never },
		consolePrincipal: CONSOLE,
		isTenantEnabled: () => true,
		schema,
		state: createMemoryConnectorStateStore({ environmentId: ENVIRONMENT }),
		...overrides,
	});
	cleanups.push(() => connector.stop());
	const ready = new Promise<void>((resolve) => {
		connector.events.on("connected", () => resolve());
	});
	await connector.start();
	const hello = await cloud.nextFrame("hello");
	await ready;
	return { cloud, connector, hello, printed };
}

const event = createDecisionEvent({
	surface: "core",
	tenantId: TENANT,
	operation: "project:read",
	evaluatedAt: 1,
	actor: PRIYA,
	resource: PROJECT,
	guarantee: "best-effort",
	code: "ALLOWED",
	outcome: "allowed",
});

test.each([{}, { enableDecisionEvents: false }])(
	"without the option (%o) no decision event is offered or sent",
	async (options) => {
		const { cloud, connector, hello, printed } = await connected(options);
		expect(hello.capabilities).not.toContain("decision.events");
		await expect(connector.sendDecisionEvents(TENANT, [event])).rejects.toThrow(
			"Decision delivery unavailable",
		);
		await expect(cloud.nextFrame("decision.batch", 20)).rejects.toThrow("Timed out");
		expect(printed).toEqual([]);
	},
);

test("with the option, events are delivered as before and nothing is printed", async () => {
	const { cloud, connector, hello, printed } = await connected({ enableDecisionEvents: true });
	expect(hello.capabilities).toContain("decision.events");

	const accepted = connector.sendDecisionEvents(TENANT, [event], 3);
	const batch = await cloud.nextFrame("decision.batch");
	expect(batch).toEqual({
		type: "decision.batch",
		v: 1,
		batchId: expect.any(String),
		tenantId: TENANT,
		events: [DecisionEventWire.parse(event)],
		droppedSinceLastBatch: 3,
	});
	cloud.send({ type: "decision.ack", v: 1, batchId: batch.batchId });
	expect(await accepted).toBeUndefined();

	const refused = connector.sendDecisionEvents(TENANT, [event]);
	const { batchId, droppedSinceLastBatch } = await cloud.nextFrame("decision.batch");
	expect(droppedSinceLastBatch).toBe(0);
	cloud.send({ type: "decision.nack", v: 1, batchId, reason: "unsupported" });
	await expect(refused).rejects.toThrow("unsupported");
	expect(printed).toEqual([]);
});
