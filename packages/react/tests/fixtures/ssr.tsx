/**
 * Runs in its own Bun process with no DOM: renders two providers on the "server" and reports what
 * happened as JSON on stdout. `tests/ssr.test.ts` asserts on it.
 */
import { renderToString } from "react-dom/server";
import {
	MembersList,
	SharingProvider,
	type SharingContextValue,
	useSharingContext,
} from "../../src/index.js";
import { scriptedClient } from "../helpers.js";

const project = { type: "project", id: "project_1" };
const captured: SharingContextValue[] = [];
function Capture() {
	captured.push(useSharingContext());
	return null;
}

const clientA = scriptedClient();
const clientB = scriptedClient();
const reads = { a: 0, b: 0 };
const countingA = {
	...clientA,
	describeAccess: (input: never) => {
		reads.a += 1;
		return clientA.describeAccess(input);
	},
};
const countingB = {
	...clientB,
	describeAccess: (input: never) => {
		reads.b += 1;
		return clientB.describeAccess(input);
	},
};

const html = [
	renderToString(
		<SharingProvider client={countingA} scope={{ actor: "user:a", tenant: "t1", policy: "p" }}>
			<Capture />
			<MembersList resource={project} />
		</SharingProvider>,
	),
	renderToString(
		<SharingProvider client={countingB} scope={{ actor: "user:b", tenant: "t2", policy: "p" }}>
			<Capture />
			<MembersList resource={project} />
		</SharingProvider>,
	),
];

const [a, b] = captured;
if (a === undefined || b === undefined) throw new Error("providers did not render");
const outcome = await a.runner.submit(a.scope, {
	kind: "grantRole",
	resource: project,
	subject: { type: "user", id: "x" },
	role: "viewer",
});

process.stdout.write(
	JSON.stringify({
		html,
		readsDuringRender: reads,
		sameAccess: a.access === b.access,
		sameRunner: a.runner === b.runner,
		scopes: [a.scope.actor, b.scope.actor],
		hasLocalStorage: typeof (globalThis as { localStorage?: unknown }).localStorage !== "undefined",
		outcome,
		sent: clientA.sent.length + clientB.sent.length,
	}),
);
