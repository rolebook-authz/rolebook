import { afterEach, describe, expect, test } from "bun:test";
import {
	PersonAccessView,
	type PersonAccessTransport,
	type SubjectAccessPage,
} from "../src/admin.js";
import {
	alertText,
	button,
	buttons,
	cleanup,
	click,
	deferred,
	render,
	rerender,
	unmount,
} from "./admin-helpers.js";

afterEach(cleanup);

const subject = { type: "user", id: "dana" };

const item = (id: string, extra: Partial<SubjectAccessPage["items"][number]> = {}) => ({
	resource: { type: "project", id },
	sharingRevision: "3",
	allowed: { read: true, write: false, delete: false },
	reasons: [{ kind: "member" as const, role: "viewer" }],
	...extra,
});

function transport(pages: unknown[]): PersonAccessTransport & { readonly calls: unknown[] } {
	const calls: unknown[] = [];
	return {
		calls,
		forPerson: async (input) => {
			calls.push(input);
			const page = pages.length > 1 ? pages.shift() : pages[0];
			if (page instanceof Error) throw page;
			return page as never;
		},
	};
}

describe("PersonAccessView", () => {
	test("a labelled table of allowed and refused actions and reasons, with eligibility", async () => {
		const reads = transport([
			{
				subject,
				subjectEligible: true,
				items: [
					item("p1", {
						reasons: [
							{ kind: "owner" },
							{ kind: "member", role: "editor", expiresAt: "2031-01-01T00:00:00.000Z" },
							{ kind: "member", role: "viewer", expiresAt: new Date("2031-02-01T00:00:00.000Z") },
							{ kind: "other" },
						],
					}),
					item("p2", { allowed: {}, reasons: [] }),
				],
				exhausted: true,
			},
		]);
		const view = await render(
			<PersonAccessView
				transport={reads}
				subject={subject}
				type="project"
				pageSize={5}
				subjectLabel="Dana"
			/>,
		);
		expect(reads.calls).toEqual([{ subject, type: "project", limit: 5 }]);
		const section = view.querySelector("section") as HTMLElement;
		expect(section.getAttribute("aria-busy")).toBe("false");
		expect(view.querySelector("h2")?.textContent).toBe("Access for Dana");
		expect(view.querySelector("[data-eligibility]")?.textContent).toBe(
			"Current member of this tenant",
		);
		expect(view.querySelector("caption")?.textContent).toBe("Resources of type project");
		const rows = [...view.querySelectorAll("tbody tr")];
		expect(rows[0]?.querySelector("th")?.getAttribute("scope")).toBe("row");
		expect(rows[0]?.querySelector("th")?.textContent).toBe("project:p1");
		const cells = [...(rows[0] as Element).querySelectorAll("td")].map((cell) => cell.textContent);
		expect(cells[0]).toBe("read");
		expect(cells[1]).toBe("delete, write");
		expect(cells[2]).toContain("Owner");
		expect(cells[2]).toContain("Member as editor until");
		expect(cells[2]).toContain("Member as viewer until");
		expect(cells[2]).toContain("Other access");
		const empty = [...(rows[1] as Element).querySelectorAll("td")].map((cell) => cell.textContent);
		expect(empty).toEqual(["None", "None", "None"]);
		expect(buttons(view, "Load more")).toHaveLength(0);
	});

	test("absent eligibility is unknown, never eligible; an empty page then is not 'no access'", async () => {
		const unknown = await render(
			<PersonAccessView
				transport={transport([{ subject, items: [], exhausted: true }])}
				subject={subject}
				type="project"
			/>,
		);
		expect(unknown.querySelector("[data-eligibility]")?.getAttribute("data-eligibility")).toBe(
			"unknown",
		);
		expect(unknown.textContent).toContain("Unknown: membership could not be confirmed");
		expect(unknown.textContent).toContain("This does not mean the person has no access.");

		const ineligible = await render(
			<PersonAccessView
				transport={transport([{ subject, subjectEligible: false, items: [], exhausted: true }])}
				subject={subject}
				type="project"
			/>,
		);
		expect(ineligible.textContent).toContain("Not a current member of this tenant");
		expect(ineligible.textContent).not.toContain("No resources of this type");

		const eligible = await render(
			<PersonAccessView
				transport={transport([{ subject, subjectEligible: true, items: [], exhausted: true }])}
				subject={subject}
				type="project"
			/>,
		);
		expect(eligible.textContent).toContain("No resources of this type were found");
	});

	test("cursor pagination appends pages; eligibility follows the latest page", async () => {
		const reads = transport([
			{ subject, subjectEligible: true, items: [item("p1")], nextCursor: "c1", exhausted: false },
			{ subject, items: [item("p2")], exhausted: true },
		]);
		const view = await render(
			<PersonAccessView transport={reads} subject={subject} type="project" pageSize={0} />,
		);
		const loadMoreButton = button(view, "Load more");
		loadMoreButton.focus();
		await click(loadMoreButton);
		expect(reads.calls).toEqual([
			{ subject, type: "project", limit: 25 },
			{ subject, type: "project", limit: 25, cursor: "c1" },
		]);
		expect(view.querySelectorAll("tbody tr")).toHaveLength(2);
		expect(view.querySelector("[data-eligibility]")?.getAttribute("data-eligibility")).toBe(
			"unknown",
		);
		// The button went away; focus is on the heading, not the body.
		expect(document.activeElement === view.querySelector("h2")).toBe(true);
	});

	test("a failed or unreadable later page keeps the rows and offers loading again", async () => {
		for (const [more, text] of [
			[new Error("x"), "unavailable right now"],
			[{ subject: { type: "user", id: "eve" }, items: [], exhausted: true }, "could not be read"],
		] as const) {
			const reads = transport([
				{ subject, subjectEligible: true, items: [item("p1")], nextCursor: "c1", exhausted: false },
				more,
				{ subject, subjectEligible: true, items: [item("p2")], exhausted: true },
			]);
			const view = await render(
				<PersonAccessView transport={reads} subject={subject} type="project" />,
			);
			await click(button(view, "Load more"));
			expect(alertText(view)).toContain(text);
			expect(view.querySelectorAll("tbody tr")).toHaveLength(1);
			await click(button(view, "Load more"));
			expect(view.querySelectorAll("tbody tr")).toHaveLength(2);
		}
	});

	test("loading is busy and announced; a load while one is pending refuses activation", async () => {
		const first = deferred<unknown>();
		const more = deferred<unknown>();
		const answers = [first.promise, more.promise];
		const view = await render(
			<PersonAccessView
				transport={{ forPerson: () => answers.shift() as never }}
				subject={subject}
				type="project"
			/>,
		);
		expect(view.querySelector("section")?.getAttribute("aria-busy")).toBe("true");
		expect(view.querySelector("output")?.textContent).toBe("Loading…");
		first.resolve({ subject, items: [item("p1")], nextCursor: "c", exhausted: false });
		await click(view);
		const load = button(view, "Load more");
		await click(load);
		expect(load.getAttribute("aria-disabled")).toBe("true");
		await click(load);
		await unmount();
		more.resolve({ subject, items: [], exhausted: true });
		await more.promise;
	});

	test("a new subject or type starts a new list; late answers for the old one are dropped", async () => {
		const old = deferred<unknown>();
		const answers: Promise<unknown>[] = [
			old.promise,
			Promise.resolve({
				subject: { type: "user", id: "eve" },
				subjectEligible: true,
				items: [item("e1")],
				exhausted: true,
			}),
		];
		const reads: PersonAccessTransport = { forPerson: () => answers.shift() as never };
		await render(<PersonAccessView transport={reads} subject={subject} type="project" />);
		const eve = { type: "user", id: "eve" };
		await rerender(<PersonAccessView transport={reads} subject={eve} type="project" />);
		old.resolve({ subject, subjectEligible: true, items: [item("p1")], exhausted: true });
		await rerender(<PersonAccessView transport={reads} subject={eve} type="project" />);
		const view = document.querySelector("[data-rolebook-person-access]") as HTMLElement;
		expect(view.querySelector("tbody th")?.textContent).toBe("project:e1");

		const failing = deferred<unknown>();
		const late: PersonAccessTransport = { forPerson: () => failing.promise as never };
		await render(<PersonAccessView transport={late} subject={subject} type="project" />);
		await unmount();
		failing.reject(new Error("late"));
		await failing.promise.catch(() => undefined);
	});

	test("thrown and hostile pages render an explicit failure with retry, never an empty list", async () => {
		const getter = { subject, exhausted: true };
		Object.defineProperty(getter, "items", { get: () => [], enumerable: true });
		const hostile: unknown[] = [
			new Error("down"),
			null,
			getter,
			{ subject: { type: "user", id: "eve" }, items: [], exhausted: true },
			{ subject: { type: "group", id: "dana" }, items: [], exhausted: true },
			{ subject, items: [], exhausted: "yes" },
			{ subject, items: [], exhausted: true, subjectEligible: "true" },
			{ subject, items: [], exhausted: false },
			{ subject, items: [], exhausted: true, nextCursor: "c" },
			{ subject, items: [], exhausted: false, nextCursor: "" },
			{ subject, items: {}, exhausted: true },
			{ subject, items: [item("p1", { allowed: { read: "yes" } as never })], exhausted: true },
			{ subject, items: [item("p1", { allowed: null as never })], exhausted: true },
			{ subject, items: [item("p1", { sharingRevision: "" })], exhausted: true },
			{ subject, items: [item("p1", { reasons: [{ kind: "admin" }] as never })], exhausted: true },
			{ subject, items: [item("p1", { reasons: [{ kind: "member" }] as never })], exhausted: true },
			{
				subject,
				items: [item("p1", { reasons: [{ kind: "member", role: "x", expiresAt: "soon" }] })],
				exhausted: true,
			},
			{
				subject,
				items: [
					item("p1", { reasons: [{ kind: "member", role: "x", expiresAt: new Date(Number.NaN) }] }),
				],
				exhausted: true,
			},
			{ subject, items: [item("p1", { resource: { type: "project" } as never })], exhausted: true },
		];
		for (const page of hostile) {
			const view = await render(
				<PersonAccessView transport={transport([page])} subject={subject} type="project" />,
			);
			expect(view.querySelector("table")).toBeNull();
			expect(view.querySelector("[data-eligibility]")).toBeNull();
			expect(alertText(view).length).toBeGreaterThan(0);
			expect(buttons(view, "Try again")).toHaveLength(1);
		}
		const recovering = transport([
			new Error("x"),
			{ subject, subjectEligible: true, items: [], exhausted: true },
		]);
		const view = await render(
			<PersonAccessView transport={recovering} subject={subject} type="project" />,
		);
		await click(button(view, "Try again"));
		expect(view.textContent).toContain("No resources of this type were found");
	});
});
