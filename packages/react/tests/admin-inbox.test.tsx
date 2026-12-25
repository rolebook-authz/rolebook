import { afterEach, describe, expect, test } from "bun:test";
import {
	ApprovalInbox,
	type GovernanceInboxTransport,
	type GovernanceRequestSummary,
	type GuardrailHold,
	type GuardrailHoldTransport,
} from "../src/admin.js";
import {
	alertText,
	button,
	buttons,
	cleanup,
	click,
	deferred,
	key,
	labelled,
	render,
	rerender,
	settle,
	setValue,
	status,
	unmount,
} from "./admin-helpers.js";

afterEach(cleanup);

const request = (overrides: Partial<GovernanceRequestSummary> = {}): GovernanceRequestSummary => ({
	requestId: "req_1",
	commandKind: "grantRole",
	resource: { type: "project", id: "p1" },
	status: "PENDING",
	createdAt: Date.UTC(2030, 0, 1),
	expiresAt: Date.UTC(2030, 0, 8),
	requester: { type: "user", id: "alice" },
	approvalCount: 1,
	threshold: 2,
	...overrides,
});

const hold = (overrides: Partial<GuardrailHold> = {}): GuardrailHold => ({
	id: "hold_1",
	tenant: "t1",
	key: "k1",
	policyId: "pol",
	terms: "sha256:x",
	status: "pending",
	subject: { type: "user", id: "bob" },
	permission: "invoice:approve",
	resource: { type: "invoice", id: "i1" },
	ancestors: [],
	approvers: [{ type: "user", id: "carol" }],
	createdAt: "2030-01-01T00:00:00.000Z",
	expiresAt: "2030-01-02T00:00:00.000Z",
	grantTtlSeconds: 3600,
	...overrides,
});

function governance(
	pages: unknown[],
	extra: Partial<GovernanceInboxTransport> = {},
): GovernanceInboxTransport & { readonly calls: unknown[] } {
	const calls: unknown[] = [];
	return {
		calls,
		listRequests: async (query) => {
			calls.push(query);
			const page = pages.length > 1 ? pages.shift() : pages[0];
			if (page instanceof Error) throw page;
			return page as never;
		},
		...extra,
	};
}

const ok = (items: unknown[], nextCursor: string | null = null) => ({
	status: "OK",
	items,
	nextCursor,
	exhausted: nextCursor === null,
});

function tab(view: HTMLElement, name: string): HTMLElement {
	const found = [...view.querySelectorAll("[role=tab]")].find((node) => node.textContent === name);
	if (found === undefined) throw new Error(`no tab ${name}`);
	return found as HTMLElement;
}

function panel(view: HTMLElement, name: string): HTMLElement {
	const id = tab(view, name).getAttribute("aria-controls") as string;
	return view.querySelector(`[id="${id}"]`) as HTMLElement;
}

describe("ApprovalInbox after an action", () => {
	// Reads take a moment, so the loading state is rendered and the list goes away.
	const slowly = async <T,>(answer: T): Promise<T> => {
		await new Promise((resolve) => setTimeout(resolve, 1));
		return answer;
	};
	const answered = hold({
		status: "approved",
		resolution: {
			by: { type: "user", id: "carol" },
			at: "2030-01-01T01:00:00.000Z",
			grantExpiresAt: "2030-01-01T02:00:00.000Z",
		},
	});
	const holdsOf = (id: string, approve: () => Promise<GuardrailHold>): GuardrailHoldTransport => ({
		list: () => slowly([hold({ resource: { type: "invoice", id } })]),
		approve,
	});
	const requestsOf = (
		id: string,
		approve: () => Promise<{ status: "APPROVED" }>,
	): GovernanceInboxTransport => ({
		listRequests: () => slowly(ok([request({ resource: { type: "project", id } })]) as never),
		approve,
	});

	test("focus moves from the removed button to the panel", async () => {
		const quorum = await render(
			<ApprovalInbox governance={requestsOf("p1", async () => ({ status: "APPROVED" }))} />,
		);
		const approved = async () => answered;
		const held = await render(<ApprovalInbox holds={holdsOf("i1", approved)} />);
		await click(tab(held, "Guardrail holds"));
		for (const [view, name] of [
			[quorum, "Quorum requests"],
			[held, "Guardrail holds"],
		] as const) {
			const approve = button(view, "Approve");
			approve.focus();
			expect(document.activeElement === approve).toBe(true);
			await click(approve);
			expect(approve.isConnected).toBe(false);
			expect(document.activeElement === panel(view, name).firstElementChild).toBe(true);
		}
	});

	test("focus the user moved elsewhere stays there", async () => {
		const answer = deferred<{ status: "APPROVED" }>();
		const view = await render(
			<ApprovalInbox governance={requestsOf("p1", () => answer.promise)} />,
		);
		await click(button(view, "Approve"));
		const other = tab(view, "Guardrail holds");
		other.focus();
		answer.resolve({ status: "APPROVED" });
		await settle();
		expect(document.activeElement === other).toBe(true);
	});

	test("the list reloads through the transport that is current by then", async () => {
		const answer = deferred<{ status: "APPROVED" }>();
		const heldAnswer = deferred<GuardrailHold>();
		const inbox = (tenant: string) => (
			<ApprovalInbox
				governance={requestsOf(tenant, () => answer.promise)}
				holds={holdsOf(tenant, () => heldAnswer.promise)}
			/>
		);
		const view = await render(inbox("tenant-a"));
		await click(button(panel(view, "Quorum requests"), "Approve"));
		await click(button(panel(view, "Guardrail holds"), "Approve"));
		await rerender(inbox("tenant-b"));
		answer.resolve({ status: "APPROVED" });
		heldAnswer.resolve(answered);
		await settle();
		expect(view.textContent).toContain("project:tenant-b");
		expect(view.textContent).toContain("invoice:tenant-b");
		expect(view.textContent).not.toContain("tenant-a");
	});

	test("a key per tenant starts fresh while an action still runs", async () => {
		const answer = deferred<{ status: "APPROVED" }>();
		const inbox = (tenant: string) => (
			<ApprovalInbox key={tenant} governance={requestsOf(tenant, () => answer.promise)} />
		);
		const view = await render(inbox("tenant-a"));
		await click(button(view, "Approve"));
		expect(button(view, "Approve").getAttribute("aria-disabled")).toBe("true");
		await rerender(inbox("tenant-b"));
		expect(button(view, "Approve").getAttribute("aria-disabled")).toBe(null);
		answer.resolve({ status: "APPROVED" });
		await settle();
		expect(status(view)).toBe("");
		expect(view.textContent).toContain("project:tenant-b");
	});
});

describe("ApprovalInbox tabs", () => {
	test("two labelled tabs with tabpanels, roving focus and arrow, Home, End keys", async () => {
		const view = await render(<ApprovalInbox governance={governance([ok([])])} />);
		const section = view.querySelector("section") as HTMLElement;
		expect(section.getAttribute("aria-labelledby")).toBeTruthy();
		const list = view.querySelector("[role=tablist]") as HTMLElement;
		expect(list.getAttribute("aria-label")).toBe("Approval kinds");
		const quorum = tab(view, "Quorum requests");
		const holds = tab(view, "Guardrail holds");
		expect(quorum.getAttribute("aria-selected")).toBe("true");
		expect(quorum.tabIndex).toBe(0);
		expect(holds.tabIndex).toBe(-1);
		const quorumPanel = panel(view, "Quorum requests");
		expect(quorumPanel.getAttribute("role")).toBe("tabpanel");
		expect(quorumPanel.getAttribute("aria-labelledby")).toBe(quorum.id);
		expect(quorumPanel.hidden).toBe(false);
		expect(panel(view, "Guardrail holds").hidden).toBe(true);

		await key(quorum, "ArrowRight");
		expect(holds.getAttribute("aria-selected")).toBe("true");
		expect(document.activeElement).toBe(holds);
		await key(holds, "ArrowRight");
		expect(document.activeElement).toBe(quorum);
		await key(quorum, "ArrowLeft");
		expect(document.activeElement).toBe(holds);
		await key(holds, "Home");
		expect(document.activeElement).toBe(quorum);
		await key(quorum, "End");
		expect(document.activeElement).toBe(holds);
		await key(holds, "Enter");
		expect(document.activeElement).toBe(holds);
		await click(quorum);
		expect(quorum.getAttribute("aria-selected")).toBe("true");
	});

	test("a missing transport renders that tab as not connected, never as empty", async () => {
		const view = await render(<ApprovalInbox initialTab="holds" />);
		expect(tab(view, "Guardrail holds").getAttribute("aria-selected")).toBe("true");
		for (const name of ["Quorum requests", "Guardrail holds"]) {
			expect(panel(view, name).textContent).toContain("Not available");
			expect(panel(view, name).textContent).not.toContain("No ");
		}
	});
});

describe("ApprovalInbox quorum requests", () => {
	test("renders kind, resource, quorum status, approvals toward threshold and times", async () => {
		const transport = governance([ok([request()])]);
		const view = await render(<ApprovalInbox governance={transport} pageSize={10} />);
		expect(transport.calls).toEqual([{ limit: 10 }]);
		const card = view.querySelector("[data-rolebook-quorum-request]") as HTMLElement;
		expect(card.getAttribute("aria-labelledby")).toBeTruthy();
		expect(card.querySelector("h3")?.textContent).toBe("Grant role on project:p1");
		expect(card.textContent).toContain("1 of 2 required");
		expect(card.textContent).toContain("user:alice");
		expect(card.querySelector("[data-status]")?.textContent).toBe("Pending");
		expect(card.querySelectorAll("time")[0]?.getAttribute("dateTime")).toBe(
			"2030-01-01T00:00:00.000Z",
		);
		// No action is offered when the transport has none.
		expect(card.querySelectorAll("button")).toHaveLength(0);
	});

	test("actions follow status: pending approve/reject/cancel, approved apply/cancel, others none", async () => {
		const answer = async () => ({ status: "PENDING" as const });
		const view = await render(
			<ApprovalInbox
				governance={governance(
					[
						ok([
							request(),
							request({ requestId: "req_2", status: "APPROVED", commandKind: "changeRole" }),
							request({ requestId: "req_3", status: "APPLIED", commandKind: "revokeMember" }),
							request({ requestId: "req_4", status: "VOID", commandKind: "transferOwnership" }),
						]),
					],
					{ approve: answer, reject: answer, cancel: answer, apply: answer },
				)}
			/>,
		);
		const cards = [...view.querySelectorAll("[data-rolebook-quorum-request]")];
		const names = (card: Element) => [...card.querySelectorAll("button")].map((b) => b.textContent);
		expect(names(cards[0] as Element)).toEqual(["Approve", "Reject", "Cancel request"]);
		expect(names(cards[1] as Element)).toEqual(["Apply", "Cancel request"]);
		expect(names(cards[2] as Element)).toEqual([]);
		expect(names(cards[3] as Element)).toEqual([]);
		const approve = button(cards[0] as Element, "Approve");
		expect(approve.getAttribute("aria-describedby")).toBe(
			(cards[0] as Element).querySelector("h3")?.id ?? "",
		);
		expect(cards[1]?.querySelector("h3")?.textContent).toBe("Change role on project:p1");
		expect(cards[1]?.querySelector("[data-status]")?.textContent).toBe("Approved, not yet applied");
	});

	test("an action sends the request id, announces the new status and reloads", async () => {
		const sent: string[] = [];
		const transport = governance([ok([request()]), ok([request({ status: "APPROVED" })])], {
			approve: async (id) => {
				sent.push(id);
				return { status: "APPROVED" };
			},
		});
		const view = await render(<ApprovalInbox governance={transport} />);
		await click(button(view, "Approve"));
		expect(sent).toEqual(["req_1"]);
		expect(status(view)).toBe("The request is now: Approved, not yet applied.");
		expect(transport.calls).toHaveLength(2);
		// The approve button went away with the reload; focus is not left on the body.
		expect(document.activeElement).not.toBe(document.body);
	});

	test("refusals, unreadable answers and thrown actions are alerts, and one action at a time", async () => {
		const held = deferred<{ status: "REFUSED" }>();
		const transport = governance([ok([request(), request({ requestId: "req_2" })])], {
			reject: () => held.promise,
			cancel: async () => ({ status: "NOPE" }) as never,
			approve: async () => {
				throw new Error("server text that must never be shown");
			},
		});
		const view = await render(<ApprovalInbox governance={transport} />);
		await click(buttons(view, "Reject")[0] as HTMLButtonElement);
		// While one action runs, every action button refuses activation and keeps focus.
		const other = buttons(view, "Approve")[1] as HTMLButtonElement;
		expect(other.getAttribute("aria-disabled")).toBe("true");
		await click(other);
		held.resolve({ status: "REFUSED" });
		await click(view);
		expect(alertText(view)).toContain("Not done. The server answered: Refused.");
		expect(document.activeElement?.getAttribute("role")).toBe("alert");

		await click(buttons(view, "Cancel request")[0] as HTMLButtonElement);
		expect(alertText(view)).toContain("The action failed or its outcome is unknown.");
		await click(buttons(view, "Approve")[0] as HTMLButtonElement);
		expect(alertText(view)).toContain("The action failed or its outcome is unknown.");
		expect(view.textContent).not.toContain("server text");
		const nullish = governance([ok([request()])], { apply: async () => null as never });
		const second = await render(
			<ApprovalInbox
				governance={{
					...nullish,
					listRequests: async () => ok([request({ status: "APPROVED" })]) as never,
				}}
			/>,
		);
		await click(button(second, "Apply"));
		expect(alertText(second)).toContain("The action failed");
	});

	test("an action answered after unmount changes nothing", async () => {
		const held = deferred<{ status: "APPROVED" }>();
		const view = await render(
			<ApprovalInbox governance={governance([ok([request()])], { approve: () => held.promise })} />,
		);
		await click(button(view, "Approve"));
		await unmount();
		held.resolve({ status: "APPROVED" });
		await held.promise;
	});

	test("pagination continues from the cursor and appends; empty, incomplete and failed pages", async () => {
		const transport = governance([
			ok([request()], "cursor_1"),
			ok([request({ requestId: "req_2", commandKind: "revokeMember" })]),
		]);
		const view = await render(<ApprovalInbox governance={transport} />);
		await click(button(view, "Load more"));
		expect(transport.calls).toEqual([{ limit: 25 }, { cursor: "cursor_1", limit: 25 }]);
		expect(view.querySelectorAll("[data-rolebook-quorum-request]")).toHaveLength(2);
		expect(buttons(view, "Load more")).toHaveLength(0);

		const empty = await render(<ApprovalInbox governance={governance([ok([])])} pageSize={500} />);
		expect(empty.textContent).toContain("No quorum requests to show.");

		const incomplete = await render(
			<ApprovalInbox
				governance={governance([{ status: "OK", items: [], nextCursor: null, exhausted: false }])}
			/>,
		);
		expect(incomplete.textContent).toContain("More requests may exist");
		expect(incomplete.textContent).not.toContain("No quorum requests");

		for (const [more, text] of [
			[{ status: "UNAVAILABLE" }, "Quorum requests are unavailable"],
			[{ status: "OK" }, "could not be read"],
			[new Error("x"), "unavailable right now"],
		] as const) {
			const paged = governance([ok([request()], "c"), more, ok([request({ requestId: "r9" })])]);
			const failing = await render(<ApprovalInbox governance={paged} />);
			await click(button(failing, "Load more"));
			expect(alertText(failing)).toContain(text);
			// The rows already shown stay, and loading more can be tried again.
			expect(failing.querySelectorAll("[data-rolebook-quorum-request]")).toHaveLength(1);
			await click(button(failing, "Load more"));
			expect(failing.querySelectorAll("[data-rolebook-quorum-request]")).toHaveLength(2);
		}
	});

	test("a page loaded while a previous answer is pending wins; late answers are dropped", async () => {
		const first = deferred<unknown>();
		const second = deferred<unknown>();
		const answers = [first.promise, second.promise];
		const view = await render(
			<ApprovalInbox governance={{ listRequests: () => answers.shift() as Promise<never> }} />,
		);
		expect(view.querySelector("[aria-busy=true]")).not.toBeNull();
		expect(view.textContent).toContain("Loading…");
		first.reject(new Error("x"));
		await click(view);
		expect(alertText(view)).toContain("unavailable right now");
		await click(button(view, "Try again"));
		second.resolve(ok([request()]));
		await click(view);
		expect(view.querySelectorAll("[data-rolebook-quorum-request]")).toHaveLength(1);
		// Answers that arrive after the inbox is gone are dropped.
		for (const settleLate of [
			(held: ReturnType<typeof deferred<unknown>>) => held.resolve(ok([])),
			(held: ReturnType<typeof deferred<unknown>>) => held.reject(new Error("late")),
		]) {
			const held = deferred<unknown>();
			await render(<ApprovalInbox governance={{ listRequests: () => held.promise as never }} />);
			await unmount();
			settleLate(held);
			await held.promise.catch(() => undefined);
		}
	});

	test("unavailable, thrown and hostile pages render an explicit failure, never an empty inbox", async () => {
		const getter = { status: "OK", nextCursor: null, exhausted: true };
		Object.defineProperty(getter, "items", { get: () => [], enumerable: true });
		const hostile: unknown[] = [
			{ status: "UNAVAILABLE" },
			null,
			[],
			"OK",
			getter,
			{ status: "OK", items: [], nextCursor: null },
			{ status: "OK", items: "x", nextCursor: null, exhausted: true },
			{ status: "OK", items: [], nextCursor: 5, exhausted: false },
			{ status: "OK", items: [], nextCursor: "c", exhausted: true },
			ok([{ ...request(), status: "MAYBE" }]),
			ok([{ ...request(), commandKind: "deleteEverything" }]),
			ok([{ ...request(), threshold: 0 }]),
			ok([{ ...request(), approvalCount: -1 }]),
			ok([{ ...request(), createdAt: Number.NaN }]),
			ok([{ ...request(), expiresAt: 1e300 }]),
			ok([{ ...request(), requester: { type: "user" } }]),
			ok([{ ...request(), resource: null }]),
			ok([{ ...request(), requestId: "" }]),
			ok([null]),
			new Error("down"),
		];
		for (const page of hostile) {
			const view = await render(<ApprovalInbox governance={governance([page])} />);
			expect(view.querySelector("[data-rolebook-quorum-request]")).toBeNull();
			expect(view.textContent).not.toContain("No quorum requests");
			expect(alertText(view).length).toBeGreaterThan(0);
			expect(buttons(view, "Try again")).toHaveLength(1);
		}
	});
});

describe("ApprovalInbox guardrail holds", () => {
	function holds(
		answers: unknown[],
		extra: Partial<GuardrailHoldTransport> = {},
	): GuardrailHoldTransport {
		return {
			list: async () => {
				const answer = answers.length > 1 ? answers.shift() : answers[0];
				if (answer instanceof Error) throw answer;
				return answer as never;
			},
			...extra,
		};
	}

	test("a pending hold shows its own vocabulary, request expiry and its own actions", async () => {
		const sent: unknown[] = [];
		const transport = holds(
			[
				[hold({ field: "amount", reason: "large" })],
				[
					hold({
						status: "approved",
						resolution: {
							by: { type: "user", id: "carol" },
							at: "2030-01-01T01:00:00.000Z",
							comment: "ok",
							grantExpiresAt: "2030-01-01T02:00:00.000Z",
						},
					}),
				],
			],
			{
				approve: async (input) => {
					sent.push(input);
					return hold({
						status: "approved",
						resolution: {
							by: { type: "user", id: "carol" },
							at: "2030-01-01T01:00:00.000Z",
							grantExpiresAt: "2030-01-01T02:00:00.000Z",
						},
					});
				},
				reject: async (input) => {
					sent.push(input);
					return hold({
						status: "rejected",
						resolution: { by: { type: "user", id: "carol" }, at: "2030-01-01T01:00:00.000Z" },
					});
				},
				cancel: async (input) => {
					sent.push(input);
					return hold({ status: "cancelled" });
				},
			},
		);
		const view = await render(<ApprovalInbox holds={transport} initialTab="holds" />);
		const card = view.querySelector("[data-rolebook-guardrail-hold]") as HTMLElement;
		expect(card.querySelector("h3")?.textContent).toBe("invoice:approve on invoice:i1");
		expect(card.querySelector("[data-status]")?.textContent).toBe("Pending");
		expect(card.textContent).toContain("amount");
		expect(card.textContent).toContain("large");
		expect(card.textContent).toContain("user:carol");
		expect(card.textContent).toContain("Request expires");
		// No quorum vocabulary on a hold.
		expect(card.textContent).not.toContain("required");
		expect(buttons(card, "Apply")).toHaveLength(0);
		expect([...card.querySelectorAll("button")].map((b) => b.textContent)).toEqual([
			"Approve",
			"Reject",
			"Cancel hold",
		]);
		await setValue(labelled(card, "Comment (optional)") as HTMLInputElement, "looks fine");
		await click(button(card, "Approve"));
		expect(sent).toEqual([{ requestId: "hold_1", comment: "looks fine" }]);
		expect(status(view)).toBe("The hold is now: Approved.");
		// The reloaded approved hold shows a repeatable grant, never a single-use one.
		const approved = view.querySelector("[data-rolebook-guardrail-hold]") as HTMLElement;
		expect(approved.textContent).toContain("Grant usable until");
		expect(approved.textContent).toContain("not single-use");
		expect(approved.textContent).toContain("Answered by");
		expect(approved.textContent).toContain("ok");
		expect(approved.querySelectorAll("button")).toHaveLength(0);
	});

	test("reject sends the comment only when given; cancel never sends one", async () => {
		const sent: unknown[] = [];
		const answer = (status: GuardrailHold["status"]) => async (input: unknown) => {
			sent.push(input);
			return hold({
				status,
				...(status === "pending"
					? {}
					: { resolution: { by: { type: "user", id: "c" }, at: "2030-01-01T01:00:00.000Z" } }),
			});
		};
		const view = await render(
			<ApprovalInbox
				holds={holds([[hold()]], { reject: answer("rejected"), cancel: answer("cancelled") })}
				initialTab="holds"
			/>,
		);
		await click(button(view, "Reject"));
		await setValue(labelled(view, "Comment (optional)") as HTMLInputElement, "no");
		await click(button(view, "Cancel hold"));
		expect(sent).toEqual([{ requestId: "hold_1" }, { requestId: "hold_1" }]);
		expect(status(view)).toBe("The hold is now: Cancelled.");
		// Only cancel offered: no comment field.
		const cancelOnly = await render(
			<ApprovalInbox
				holds={holds([[hold()]], { cancel: answer("cancelled") })}
				initialTab="holds"
			/>,
		);
		expect(cancelOnly.querySelector("input")).toBeNull();
	});

	test("a hold answered for another id, unreadable or thrown is an alert", async () => {
		for (const approve of [
			async () => hold({ id: "other" }),
			async () => ({ id: "hold_1" }) as never,
			async () => {
				throw new Error("x");
			},
		]) {
			const view = await render(
				<ApprovalInbox holds={holds([[hold()]], { approve })} initialTab="holds" />,
			);
			await click(button(view, "Approve"));
			expect(alertText(view)).toContain("The action failed or its outcome is unknown.");
		}
		const held = deferred<GuardrailHold>();
		const view = await render(
			<ApprovalInbox
				holds={holds([[hold()]], { approve: () => held.promise })}
				initialTab="holds"
			/>,
		);
		await click(button(view, "Approve"));
		expect(button(view, "Approve").getAttribute("aria-disabled")).toBe("true");
		await unmount();
		held.resolve(hold());
		await held.promise;
	});

	test("empty, failed and hostile hold lists", async () => {
		const empty = await render(<ApprovalInbox holds={holds([[]])} initialTab="holds" />);
		expect(empty.textContent).toContain("No guardrail holds to show.");

		const late = deferred<readonly GuardrailHold[]>();
		const answers = [late.promise, Promise.resolve([hold()])];
		const reloaded = await render(
			<ApprovalInbox holds={{ list: () => answers.shift() as never }} initialTab="holds" />,
		);
		late.reject(new Error("x"));
		await click(reloaded);
		await click(button(reloaded, "Try again"));
		expect(reloaded.querySelectorAll("[data-rolebook-guardrail-hold]")).toHaveLength(1);

		const resolution = { by: { type: "user", id: "c" }, at: "2030-01-01T01:00:00.000Z" };
		const hostile: unknown[] = [
			new Error("down"),
			null,
			{ items: [] },
			[hold({ status: "approved", resolution })],
			[{ ...hold(), status: "PENDING" }],
			[{ ...hold(), expiresAt: "not a time" }],
			[{ ...hold(), createdAt: 5 }],
			[{ ...hold(), approvers: [{ type: "user" }] }],
			[{ ...hold(), ancestors: null }],
			[{ ...hold(), field: "" }],
			[{ ...hold(), reason: 7 }],
			[{ ...hold(), revision: -1 }],
			[{ ...hold(), grantTtlSeconds: 1.5 }],
			[{ ...hold(), resolution: { ...resolution, comment: 5 } }],
			[{ ...hold(), resolution: { ...resolution, grantExpiresAt: "never" } }],
			[{ ...hold(), resolution: { at: resolution.at } }],
			[{ ...hold(), resolution: { by: resolution.by, at: "x" } }],
			[{ ...hold(), id: undefined }],
			["hold"],
		];
		for (const answer of hostile) {
			const view = await render(<ApprovalInbox holds={holds([answer])} initialTab="holds" />);
			expect(view.querySelector("[data-rolebook-guardrail-hold]")).toBeNull();
			expect(view.textContent).not.toContain("No guardrail holds");
			expect(alertText(view).length).toBeGreaterThan(0);
		}
		// A well-formed hold with every optional part is read.
		const full = await render(
			<ApprovalInbox
				holds={holds([
					[
						hold({
							revision: 3,
							status: "rejected",
							resolution: { ...resolution, comment: "no" },
						}),
					],
				])}
				initialTab="holds"
			/>,
		);
		expect(full.querySelector("[data-status]")?.textContent).toBe("Rejected");
		expect(full.textContent).not.toContain("Grant usable until");
	});

	test("messages can be overridden", async () => {
		const view = await render(
			<ApprovalInbox messages={{ "inbox.title": "Freigaben" }} holds={holds([[]])} />,
		);
		expect(view.querySelector("h2")?.textContent).toBe("Freigaben");
	});
});
