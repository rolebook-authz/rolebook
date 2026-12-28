// The state behind the page and every action a control can start. It has no DOM, so the tests drive the
// same actions as the buttons. Hiding or disabling a control is never the check: the scenario refuses
// repeated, outdated and denied calls by itself.
import {
	type DocumentId,
	documentIds,
	documentNames,
	grants,
	type PersonId,
	people,
	personName,
	sourceOf,
} from "./fixture";
import { effectOf } from "./graph";
import {
	type ManagerId,
	managers,
	type ReleaseData,
	type Stack,
	type Task,
	tasks,
} from "./packages";
import { type Check, checkById, checks, type RoleId, roleIds } from "./policy";
import {
	createScenario,
	type Outcome,
	type Refusal,
	type Scenario,
	type ScenarioOptions,
	STEP_MINUTES,
} from "./scenario";
import { adapters } from "./tools";

export const tools = [
	{ id: "playground", label: "AI playground" },
	{ id: "debugger", label: "Debugger" },
	{ id: "review", label: "Access review" },
	{ id: "graph", label: "Policy graph" },
	{ id: "packages", label: "Packages" },
] as const;
export type ToolId = (typeof tools)[number]["id"];

export interface Activity {
	readonly title: string;
	readonly detail: string;
}

export interface LabState {
	readonly scenario: Scenario;
	readonly releases: ReleaseData;
	tool: ToolId;
	check: Check;
	role: RoleId;
	task: Task;
	stack: Stack;
	manager: ManagerId;
	draft: string;
	/** The result on screen. Any change that could make it wrong removes it. */
	outcome: Outcome | undefined;
	activity: readonly Activity[];
	busy: boolean;
	/** Read out by screen readers after an action. */
	notice: string;
}

const MAX_ACTIVITY = 5;

function pick<T extends { readonly id: string }>(items: readonly T[], id: string): T {
	const found = items.find((item) => item.id === id);
	if (!found) throw new Error(`Unknown choice ${id}`);
	return found;
}
const pickDocument = (id: string): DocumentId => {
	const found = documentIds.find((documentId) => documentId === id);
	if (!found) throw new Error(`Unknown document ${id}`);
	return found;
};

const REFUSED_BY: Readonly<Record<Refusal["by"], string>> = {
	application: "The application refused it and made no call",
	guard: "The guard refused it before the tool ran",
	tool: "The tool checked again and refused the write",
};

/** One line for the activity list and for screen readers. */
export function describe(outcome: Outcome): string {
	switch (outcome.type) {
		case "read": {
			const { output } = outcome;
			const fields = typeof output === "object" && output !== null ? Object.keys(output) : [];
			return `Returned ${fields.join(", ")}`;
		}
		case "proposed":
			return "Waiting for review. Nothing has changed";
		case "renamed":
			return "Title changed";
		case "refused":
			return `${outcome.accessEnded ? "Access ended. " : ""}${REFUSED_BY[outcome.by]}. Nothing changed`;
		case "failed":
			return outcome.operation === "rename" && outcome.handler === "completed"
				? "The title changed, but the call failed after that"
				: "The call failed. Nothing changed";
		case "invalid":
			return "The title is empty or too long";
		case "stale":
			return "Stopped, because the call was no longer current";
	}
}

/** The actions that make a call. Only one runs at a time. */
const CALLS: readonly string[] = ["read", "propose", "confirm"];

/** `onChange` runs after each change of the state that the page must show. */
export function createLab(
	releases: ReleaseData,
	onChange: () => void,
	options: ScenarioOptions = {},
) {
	const scenario = createScenario(options);
	const suggestTitle = () => `${scenario.documents[scenario.selection.document].title} (final)`;
	const [firstTask] = tasks;
	const [firstStack] = firstTask?.stacks ?? [];
	const [firstCheck] = checks;
	const [firstRole] = roleIds;
	if (!firstTask || !firstStack || !firstCheck || !firstRole) throw new Error("The lab is empty");
	const initial = () => ({
		tool: tools[0].id as ToolId,
		check: firstCheck,
		role: firstRole,
		task: firstTask,
		stack: firstStack,
		manager: managers[0].id as ManagerId,
		draft: suggestTitle(),
		outcome: undefined,
		activity: [],
		busy: false,
		notice: "",
	});
	const state: LabState = { scenario, releases, ...initial() };
	/** Changes when a call that is still running must not touch the page any more. */
	let ticket = 0;

	const log = (title: string, detail: string) => {
		state.activity = [{ title, detail }, ...state.activity].slice(0, MAX_ACTIVITY);
		state.notice = `${title}. ${detail}.`;
	};

	const select = (change: Parameters<Scenario["select"]>[0]) => {
		const { selection } = scenario;
		const next = { ...selection, ...change };
		if (
			next.person === selection.person &&
			next.document === selection.document &&
			next.adapter === selection.adapter
		)
			return;
		const waiting = scenario.proposal !== undefined;
		scenario.select(change);
		ticket += 1;
		state.busy = false;
		state.outcome = undefined;
		state.activity = [];
		state.draft = suggestTitle();
		if (waiting) state.notice = "The waiting rename was cancelled.";
	};

	const run = async (title: string, call: () => Promise<Outcome>) => {
		state.busy = true;
		state.outcome = undefined;
		ticket += 1;
		const mine = ticket;
		const before = scenario.accessVersion;
		try {
			let outcome = await call();
			if (mine !== ticket) return;
			// Cancellation already logged its own result. Don't announce a review that is gone.
			if (outcome.type === "proposed" && scenario.proposal !== outcome.proposal) return;
			// The scenario's promise can settle before another action runs. Check again here,
			// without yielding between this check and updating the result, notice and activity.
			if (before !== scenario.accessVersion) {
				if (outcome.type === "proposed") {
					scenario.cancel();
					outcome = { type: "stale" };
				} else if (
					outcome.type === "read" ||
					(outcome.type === "refused" &&
						(outcome.operation === "read" || scenario.canRename(scenario.selection)))
				) {
					outcome = { type: "stale" };
				}
			}
			state.outcome = outcome;
			if (outcome.type === "renamed") state.draft = "";
			log(title, describe(outcome));
		} finally {
			// A newer selection or a reset has already been drawn, and this call is not part of it.
			if (mine === ticket) {
				state.busy = false;
				onChange();
			}
		}
	};

	/** A grant or clock change. A waiting rename stays, so that running it shows what happens. */
	const changeAccess = (title: string, detail: string, change: () => void) => {
		change();
		state.outcome = undefined;
		log(title, detail);
	};
	const setRevoked = (id: string, value: boolean) => {
		const grant = pick(grants, id);
		const holder = grant.holder.type === "user" ? personName(grant.holder.id) : sourceOf(grant);
		changeAccess(
			value ? "Grant revoked" : "Grant restored",
			`${holder}, ${grant.role} of ${documentNames[grant.document]}`,
			() => scenario.setRevoked(id, value),
		);
	};

	const actions = {
		open: (id: string) => {
			state.tool = pick(tools, id).id;
		},
		reset: () => {
			scenario.reset();
			ticket += 1;
			Object.assign(state, initial());
			state.notice = "The sample data is back to its start.";
		},
		person: (id: string) => select({ person: pick(people, id).id }),
		document: (id: string) => select({ document: pickDocument(id) }),
		adapter: (id: string) => select({ adapter: pick(adapters, id).id }),
		draft: (value: string) => {
			state.draft = value;
		},

		read: () => run("Read document", () => scenario.read()),
		propose: () => run("Propose rename", () => scenario.propose(state.draft)),
		confirm: (toolCallId: string) => run("Run rename", () => scenario.confirm(toolCallId)),
		cancel: () => {
			if (!scenario.proposal) return;
			scenario.cancel();
			state.outcome = undefined;
			log("Cancelled", "Nothing changed");
		},
		/** Revokes every active grant that lets the waiting caller rename the document. */
		"revoke-rename": () => {
			if (!scenario.proposal) return;
			const { person, document } = scenario.selection;
			const giving = scenario
				.grantsOf(person, document)
				.filter(
					(grant) =>
						scenario.isActive(grant) && effectOf(grant.role, checkById("rename")) === "allow",
				);
			if (giving.length === 0) return;
			changeAccess("Rename access revoked", "The waiting call has not run", () => {
				for (const { id } of giving) scenario.setRevoked(id, true);
			});
		},

		revoke: (id: string) => setRevoked(id, true),
		restore: (id: string) => setRevoked(id, false),
		advance: () =>
			changeAccess("Clock moved", `${STEP_MINUTES} minutes later`, () => scenario.advance()),

		check: (id: string) => {
			state.check = checkById(id);
		},
		role: (id: string) => {
			const found = roleIds.find((role) => role === id);
			if (!found) throw new Error(`Unknown role ${id}`);
			state.role = found;
		},
		/** Opens the debugger for `person/document/check`. */
		inspect: (value: string) => {
			const [person = "", document = "", check = ""] = value.split("/");
			const target = checkById(check);
			select({ person: pick(people, person).id as PersonId, document: pickDocument(document) });
			state.check = target;
			state.tool = "debugger";
		},
		/** Opens the graph for `role/check`. */
		locate: (value: string) => {
			const [role = "", check = ""] = value.split("/");
			const target = checkById(check);
			actions.role(role);
			state.check = target;
			state.tool = "graph";
		},

		task: (id: string) => {
			state.task = pick(tasks, id);
			const [stack] = state.task.stacks;
			if (stack) state.stack = stack;
		},
		stack: (id: string) => {
			state.stack = pick(state.task.stacks, id);
		},
		manager: (id: string) => {
			state.manager = pick(managers, id).id;
		},
	} satisfies Record<string, (value: string) => void | Promise<void>>;

	return {
		state: state as Readonly<LabState>,
		/** Starts the action of a control. It throws for a name or value that no control has. */
		async act(name: string, value = ""): Promise<void> {
			if (!Object.hasOwn(actions, name)) throw new Error(`Unknown action ${name}`);
			// A second click must not remove the first one's notice or draw the page again.
			if (state.busy && CALLS.includes(name)) return;
			const previous = state.notice;
			state.notice = "";
			let running: void | Promise<void>;
			try {
				running = actions[name as keyof typeof actions](value);
			} catch (error) {
				// Invalid control values are rejected synchronously, before any redraw.
				state.notice = previous;
				throw error;
			}
			// Typing must not redraw the field that has the focus.
			if (name === "draft") return;
			onChange();
			await running;
		},
	};
}
export type Lab = ReturnType<typeof createLab>;
