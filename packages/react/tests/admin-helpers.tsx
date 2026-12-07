import "./setup-dom.js";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

let root: Root | undefined;
const mounted: { root: Root; container: HTMLElement }[] = [];

/** Unmount every admin root mounted during a test. Call from each test file's `afterEach`. */
export async function cleanup(): Promise<void> {
	for (const entry of mounted.splice(0)) {
		await act(async () => entry.root.unmount());
		entry.container.remove();
	}
	root = undefined;
}

export async function settle(): Promise<void> {
	for (let index = 0; index < 5; index += 1) {
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 2));
		});
	}
}

export async function render(node: ReactNode): Promise<HTMLElement> {
	const container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	mounted.push({ root, container });
	await act(async () => root?.render(node));
	await settle();
	return container;
}

export async function rerender(node: ReactNode): Promise<void> {
	await act(async () => root?.render(node));
	await settle();
}

/** Unmount the latest render (its container is removed after the test). */
export async function unmount(): Promise<void> {
	const entry = mounted.pop();
	await act(async () => entry?.root.unmount());
	entry?.container.remove();
	root = undefined;
}

export function buttons(within: Element, name: string): HTMLButtonElement[] {
	return [...within.querySelectorAll("button")].filter((element) => element.textContent === name);
}

export function button(within: Element, name: string): HTMLButtonElement {
	const found = buttons(within, name)[0];
	if (found === undefined) throw new Error(`no button "${name}" in: ${within.textContent}`);
	return found;
}

export function labelled(within: Element, text: string): HTMLElement {
	const label = [...within.querySelectorAll("label")].find(
		(element) => element.textContent === text,
	);
	const control = label === undefined ? null : within.querySelector(`[id="${label.htmlFor}"]`);
	if (control === null) throw new Error(`no control labelled "${text}"`);
	return control as HTMLElement;
}

export async function click(element: HTMLElement): Promise<void> {
	await act(async () => element.click());
	await settle();
}

export async function key(element: Element, keyName: string): Promise<void> {
	await act(async () => {
		element.dispatchEvent(new KeyboardEvent("keydown", { key: keyName, bubbles: true }));
	});
}

/** Set a value the way a user does, past React's value tracker. */
export async function setValue(
	input: HTMLInputElement | HTMLSelectElement,
	value: string,
): Promise<void> {
	let prototype: object | null = Object.getPrototypeOf(input);
	let setter: ((this: HTMLElement, value: string) => void) | undefined;
	while (prototype !== null && setter === undefined) {
		setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
		prototype = Object.getPrototypeOf(prototype);
	}
	await act(async () => {
		input.focus();
		setter?.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
		input.dispatchEvent(new Event("change", { bubbles: true }));
	});
	await settle();
}

export function status(within: Element): string {
	return within.querySelector("output[aria-live=polite]")?.textContent ?? "";
}

export function alertText(within: Element): string {
	return [...within.querySelectorAll("[role=alert]")].map((node) => node.textContent).join(" | ");
}

/** A promise with its settle functions, for answers held back by a test. */
export function deferred<T>(): {
	readonly promise: Promise<T>;
	resolve(value: T): void;
	reject(error: unknown): void;
} {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}
