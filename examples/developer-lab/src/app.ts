// Connects the lab to the page: draws the current tool, sends each control's action, keeps the focus.
import { createLab, type LabState, type ToolId, tools } from "./lab";
import type { ReleaseData } from "./packages";
import { debuggerView } from "./views/debugger";
import { graphView } from "./views/graph";
import { packagesView } from "./views/packages";
import { button } from "./views/parts";
import { playground } from "./views/playground";
import { reviewView } from "./views/review";

const views: Readonly<Record<ToolId, (state: LabState) => { readonly text: string }>> = {
	playground,
	debugger: debuggerView,
	review: reviewView,
	graph: graphView,
	packages: packagesView,
};

function byId(id: string): HTMLElement {
	const found = document.getElementById(id);
	if (!found) throw new Error(`The page has no #${id}`);
	return found;
}
const nav = byId("nav");
const main = byId("main");
const notice = byId("notice");

// The build writes this block from the release inventory and the installation guide.
const lab = createLab(JSON.parse(byId("releases").textContent ?? "") as ReleaseData, draw);
let drawn: ToolId | undefined;

function draw() {
	const { state } = lab;
	const active = document.activeElement;
	const fromNav = nav.contains(active);
	const key = active instanceof Element ? active.getAttribute("data-key") : null;
	const open = [...main.querySelectorAll("details[open] > summary")].map((item) =>
		item.getAttribute("data-key"),
	);
	const moved = drawn !== undefined && drawn !== state.tool;
	drawn = state.tool;

	nav.innerHTML = tools
		.map(({ id, label }) => button("open", id, label, { current: id === state.tool }).text)
		.join("");
	main.innerHTML = views[state.tool](state).text;
	main.setAttribute("aria-busy", String(state.busy));
	notice.textContent = state.notice;

	for (const item of main.querySelectorAll("details"))
		item.open =
			!moved && open.includes(item.querySelector("summary")?.getAttribute("data-key") ?? null);
	// A control that is gone passes the focus to the result, or to the heading of a newly opened tool.
	// Those have a key too, so they keep the focus when the finished call draws the page again.
	if (moved && !fromNav) {
		main.querySelector<HTMLElement>("h1")?.focus();
		window.scrollTo(0, 0);
	} else if (key !== null) {
		const same = [...document.querySelectorAll<HTMLElement | SVGElement>("[data-key]")].find(
			(item) => item.getAttribute("data-key") === key,
		);
		(
			same ??
			main.querySelector<HTMLElement>("[data-result]") ??
			main.querySelector<HTMLElement>("h1")
		)?.focus({ preventScroll: true });
	}
}

/** Changes with each copy, so that only the last one reports back. */
let copies = 0;
async function copy(id: string) {
	const target = byId(id);
	copies += 1;
	const mine = copies;
	notice.textContent = "";
	const copied = await writeClipboard(target.textContent ?? "");
	// The browser can take a while, for example to ask for permission. By then the text may be gone.
	if (mine !== copies || !target.isConnected) return;
	if (!copied) window.getSelection()?.selectAllChildren(target);
	notice.textContent = copied ? "Copied." : "Selected. Copy it with your keyboard.";
}
async function writeClipboard(text: string): Promise<boolean> {
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		return false;
	}
}

function start(control: Element) {
	const action = control.getAttribute("data-do") ?? "";
	const value = control.getAttribute("data-value") ?? "";
	return action === "copy" ? copy(value) : lab.act(action, value);
}

const controlOf = (event: Event) =>
	event.target instanceof Element ? event.target.closest("[data-do]") : null;

document.addEventListener("click", (event) => {
	const control = controlOf(event);
	if (control) void start(control);
});
// The nodes of the graph are not HTML buttons, so they need their keys here.
document.addEventListener("keydown", (event) => {
	const control = controlOf(event);
	if (!(control instanceof SVGElement) || (event.key !== "Enter" && event.key !== " ")) return;
	event.preventDefault();
	if (!event.repeat) void start(control);
});
document.addEventListener("change", ({ target }) => {
	const action = target instanceof HTMLSelectElement && target.getAttribute("data-change");
	if (action) void lab.act(action, (target as HTMLSelectElement).value);
});
document.addEventListener("input", ({ target }) => {
	const action = target instanceof HTMLInputElement && target.getAttribute("data-input");
	if (action) void lab.act(action, (target as HTMLInputElement).value);
});

draw();
