// @rolebook/react/core from the installed tarball, on Node, against the real HTTP handler.
import {
	createIntentRegistry,
	createMemoryIntentStore,
	createSharingAccessStore,
	createSharingMutationRunner,
	createWebStorageIntentStore,
	projectCommand,
} from "@rolebook/react/core";
import { check, project, serveSharing } from "./react-server.mjs";

const scope = { actor: "user:owner", tenant: "tenant_a", policy: "react-runtime" };
const change = {
	kind: "changeRole",
	resource: project,
	subject: { type: "user", id: "viewer" },
	role: "viewer",
	expiresAt: new Date("2030-01-01T00:00:00.000Z"),
};
const { client, state } = serveSharing();

// Hints from the installed client and server.
const access = createSharingAccessStore({ client, actions: { members: "manage" } });
const described = await access.load(scope, project);
check(described.status === "fresh", `access ${described.status}`);
check(described.hints.members === "allowed", `members hint ${described.hints.members}`);
check(described.hints.audit === "no_hint", "an unmapped label must be no_hint");

// Node has no localStorage or Web Locks: the default store refuses, with nothing sent.
const defaulted = createSharingMutationRunner({ client, registry: createIntentRegistry() });
const refused = await defaulted.submit(scope, change);
check(refused.status === "unavailable", `default store ${JSON.stringify(refused)}`);
const noLocks = createSharingMutationRunner({
	client,
	registry: createIntentRegistry({
		store: createWebStorageIntentStore({ storage: new Map(), locks: undefined }),
	}),
});
check(
	(await noLocks.submit(scope, change)).code === "ATOMICITY_UNAVAILABLE",
	"web storage without locks",
);
check(state.executes === 0, `sent ${state.executes} without an atomic store`);

// Two registries over one atomic store admit one of two concurrent identical submits.
const store = createMemoryIntentStore();
const window = { serverRetentionMs: 86_400_000 };
const runners = [0, 1].map(() =>
	createSharingMutationRunner({
		client,
		registry: createIntentRegistry({ store, retryWindow: window }),
	}),
);
state.dropNext = true;
const outcomes = await Promise.all(runners.map((runner) => runner.submit(scope, change)));
const statuses = outcomes.map((outcome) => outcome.status).sort();
check(
	JSON.stringify(statuses) === '["blocked","unknown"]',
	`concurrent ${JSON.stringify(statuses)}`,
);
check(state.executes === 1, `concurrent submits sent ${state.executes}`);

// The lost answer is unknown; only an explicit retry sends it again, with the same key.
const unknown = outcomes.find((outcome) => outcome.status === "unknown");
const owner = runners[outcomes.indexOf(unknown)];
check((await owner.submit(scope, change)).status === "blocked", "resubmit must be blocked");
const retried = await owner.retry(scope, project, unknown.intentId);
check(
	retried.status === "applied" && retried.code === "ALREADY_APPLIED",
	`retry ${JSON.stringify(retried)}`,
);
check(state.executes === 2, `retry sent ${state.executes}`);
check(projectCommand(change).expiresAt === Date.parse("2030-01-01T00:00:00.000Z"), "projection");

console.log(
	JSON.stringify({
		ok: true,
		core: import.meta.resolve("@rolebook/react/core"),
		executes: state.executes,
	}),
);
