import { afterEach, describe, expect, test } from "bun:test";
import {
	AccessExplainer,
	ApprovalInbox,
	type GovernanceRequestSummary,
	type GuardrailHold,
	PersonAccessView,
} from "../src/admin.js";
import { alertText, button, buttons, cleanup, click, render, status } from "./admin-helpers.js";

afterEach(cleanup);

const request: GovernanceRequestSummary = {
	requestId: "req_1",
	commandKind: "grantRole",
	resource: { type: "project", id: "p1" },
	status: "PENDING",
	createdAt: Date.UTC(2030, 0, 1),
	expiresAt: Date.UTC(2030, 0, 8),
	requester: { type: "user", id: "alice" },
	approvalCount: 1,
	threshold: 2,
};
const page = (items: unknown) => ({ status: "OK", items, nextCursor: null, exhausted: true });
const hold: GuardrailHold = {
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
	approvers: [],
	createdAt: "2030-01-01T00:00:00.000Z",
	expiresAt: "2030-01-02T00:00:00.000Z",
	grantTtlSeconds: 60,
};
const subject = { type: "user", id: "dana" };
const accessPage = (items: unknown[] = []) => ({
	subject,
	subjectEligible: true,
	items,
	exhausted: true,
});
const item = (extra: Record<string, unknown> = {}) => ({
	resource: { type: "project", id: "p1" },
	sharingRevision: "1",
	allowed: { read: true },
	reasons: [{ kind: "owner" }],
	...extra,
});

function withGetter<T extends object>(target: T, key: string, value: unknown): T {
	Object.defineProperty(target, key, { get: () => value, enumerable: true });
	return target;
}

const throwingProxy = (target: object) =>
	new Proxy(target, {
		ownKeys() {
			throw new Error("trap");
		},
		getOwnPropertyDescriptor() {
			throw new Error("trap");
		},
		getPrototypeOf() {
			throw new Error("trap");
		},
	});

class Model {
	readonly status = "OK";
	readonly items = [];
	readonly nextCursor = null;
	readonly exhausted = true;
}

async function expectQuorumFailure(answer: unknown): Promise<void> {
	const view = await render(
		<ApprovalInbox governance={{ listRequests: async () => answer as never }} />,
	);
	expect(view.querySelector("[data-rolebook-quorum-request]")).toBeNull();
	expect(view.textContent).not.toContain("No quorum requests");
	expect(alertText(view)).toContain("could not be read");
}

async function expectPersonFailure(answer: unknown): Promise<void> {
	const view = await render(
		<PersonAccessView
			transport={{ forPerson: async () => answer as never }}
			subject={subject}
			type="project"
		/>,
	);
	expect(view.querySelector("table")).toBeNull();
	expect(view.querySelector("[data-eligibility]")).toBeNull();
	expect(alertText(view)).toContain("could not be read");
}

describe("prototype spoofing and hostile descriptors", () => {
	test("a page smuggled under an own __proto__ key is unreadable, never an empty inbox", async () => {
		await expectQuorumFailure(
			JSON.parse('{"__proto__":{"status":"OK","items":[],"nextCursor":null,"exhausted":true}}'),
		);
		await expectQuorumFailure(
			JSON.parse('{"status":"OK","items":[],"nextCursor":null,"exhausted":true,"__proto__":{}}'),
		);
		await expectQuorumFailure(Object.create(page([])));
		await expectQuorumFailure(new Model());
		await expectQuorumFailure(throwingProxy(page([])));
		const hidden = page([]);
		Object.defineProperty(hidden, "exhausted", { value: true, enumerable: false });
		await expectQuorumFailure(hidden);
		// A null-prototype record is a plain record.
		const bare = Object.assign(Object.create(null), page([request]));
		const view = await render(<ApprovalInbox governance={{ listRequests: async () => bare }} />);
		expect(view.querySelectorAll("[data-rolebook-quorum-request]")).toHaveLength(1);
	});

	test("array elements are read as own data properties: getters, holes and traps are unreadable", async () => {
		await expectQuorumFailure(page(withGetter([] as unknown[], "0", request)));
		const getterArray: unknown[] = [];
		Object.defineProperty(getterArray, "0", {
			get: () => request,
			enumerable: true,
			configurable: true,
		});
		await expectQuorumFailure(page(getterArray));
		const holey: unknown[] = [request];
		holey.length = 2;
		await expectQuorumFailure(page(holey));
		await expectQuorumFailure(page(throwingProxy([request])));
		await expectQuorumFailure(
			page(
				new Proxy([request], {
					getOwnPropertyDescriptor(target, key) {
						return key === "length"
							? { value: 1.5, writable: true }
							: Reflect.getOwnPropertyDescriptor(target, key);
					},
				}),
			),
		);
	});

	test("a person page under __proto__, and __proto__ in allowed, are unreadable", async () => {
		await expectPersonFailure(
			JSON.parse(
				'{"__proto__":{"subject":{"type":"user","id":"dana"},"subjectEligible":true,"items":[],"exhausted":true}}',
			),
		);
		await expectPersonFailure(
			accessPage([item({ allowed: JSON.parse('{"read":true,"__proto__":{"write":true}}') })]),
		);
		await expectPersonFailure(accessPage([item({ allowed: Object.create({ write: true }) })]));
	});

	test("member end dates are read through the intrinsic Date: Proxies and fakes are unreadable", async () => {
		const reason = (expiresAt: unknown) =>
			accessPage([item({ reasons: [{ kind: "member", role: "viewer", expiresAt }] })]);
		await expectPersonFailure(reason(new Proxy(new Date(), {})));
		await expectPersonFailure(reason({ getTime: () => 0 }));
		await expectPersonFailure(reason(new Date(Number.NaN)));
		class Lying extends Date {
			override getTime(): number {
				throw new Error("hostile");
			}
		}
		const lying = new Lying("2031-01-01T00:00:00.000Z");
		const view = await render(
			<PersonAccessView
				transport={{ forPerson: async () => reason(lying) as never }}
				subject={subject}
				type="project"
			/>,
		);
		expect(view.querySelector("tbody td:last-child")?.textContent).toContain(
			"Member as viewer until",
		);
	});

	test("a quorum action answer with a getter or an inherited status is an alert", async () => {
		for (const answer of [
			withGetter({}, "status", "APPROVED"),
			Object.create({ status: "APPROVED" }),
		]) {
			const view = await render(
				<ApprovalInbox
					governance={{
						listRequests: async () => page([request]) as never,
						approve: async () => answer,
					}}
				/>,
			);
			await click(button(view, "Approve"));
			expect(alertText(view)).toContain("The action failed or its outcome is unknown.");
			expect(status(view)).toBe("");
		}
	});
});

describe("synchronous throws and non-promise transports", () => {
	const boom = () => {
		throw new Error("sync");
	};

	test("ApprovalInbox: quorum and hold loads and actions", async () => {
		const syncList = await render(
			<ApprovalInbox governance={{ listRequests: boom }} holds={{ list: boom }} />,
		);
		expect(alertText(syncList)).toContain("unavailable right now");
		await click(button(syncList, "Guardrail holds"));
		expect(buttons(syncList, "Try again")).toHaveLength(2);

		const plain = await render(
			<ApprovalInbox
				governance={{
					listRequests: (() => page([request])) as never,
					approve: boom,
					reject: (() => ({ status: "REJECTED" })) as never,
				}}
				holds={{
					list: (() => [hold]) as never,
					approve: boom,
					reject: (() => ({
						...hold,
						status: "rejected",
						resolution: { by: subject, at: hold.createdAt },
					})) as never,
				}}
			/>,
		);
		expect(plain.querySelectorAll("[data-rolebook-quorum-request]")).toHaveLength(1);
		await click(button(plain, "Approve"));
		expect(alertText(plain)).toContain("The action failed");
		// Not wedged: the buttons accept activation again.
		expect(button(plain, "Reject").getAttribute("aria-disabled")).toBeNull();
		await click(button(plain, "Reject"));
		expect(status(plain)).toBe("The request is now: Rejected.");

		const holdCard = plain.querySelector("[data-rolebook-guardrail-hold]") as HTMLElement;
		await click(button(holdCard, "Approve"));
		expect(alertText(plain)).toContain("The action failed");
		const again = plain.querySelector("[data-rolebook-guardrail-hold]") as HTMLElement;
		expect(button(again, "Reject").getAttribute("aria-disabled")).toBeNull();
		const holdsPanel = again.closest("[role=tabpanel]") as HTMLElement;
		await click(button(again, "Reject"));
		expect(status(holdsPanel)).toBe("The hold is now: Rejected.");

		const pagedSync = await render(
			<ApprovalInbox
				governance={{
					listRequests: ((query: { cursor?: string }) => {
						if (query.cursor !== undefined) throw new Error("sync");
						return { status: "OK", items: [request], nextCursor: "c", exhausted: false };
					}) as never,
				}}
			/>,
		);
		await click(button(pagedSync, "Load more"));
		expect(alertText(pagedSync)).toContain("unavailable right now");
		expect(button(pagedSync, "Load more").getAttribute("aria-disabled")).toBeNull();
	});

	test("PersonAccessView: load and load more", async () => {
		const sync = await render(
			<PersonAccessView transport={{ forPerson: boom }} subject={subject} type="project" />,
		);
		expect(alertText(sync)).toContain("unavailable right now");
		const plain = await render(
			<PersonAccessView
				transport={{
					forPerson: ((input: { cursor?: string }) => {
						if (input.cursor !== undefined) throw new Error("sync");
						return {
							subject,
							subjectEligible: true,
							items: [item()],
							nextCursor: "c",
							exhausted: false,
						};
					}) as never,
				}}
				subject={subject}
				type="project"
			/>,
		);
		expect(plain.querySelectorAll("tbody tr")).toHaveLength(1);
		await click(button(plain, "Load more"));
		expect(alertText(plain)).toContain("unavailable right now");
		expect(button(plain, "Load more").getAttribute("aria-disabled")).toBeNull();
	});

	test("AccessExplainer: sync throw and a non-promise answer", async () => {
		const request = { resource: { type: "project", id: "p1" }, action: "read" };
		const sync = await render(<AccessExplainer transport={{ explain: boom }} request={request} />);
		expect(alertText(sync)).toContain("unavailable right now");
		const plain = await render(
			<AccessExplainer
				transport={{ explain: (() => ({ ok: false, code: "RATE_LIMITED" })) as never }}
				request={request}
			/>,
		);
		expect(alertText(plain)).toContain("Too many");
	});
});
