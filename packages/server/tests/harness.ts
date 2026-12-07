import { createSharingHandler, type SharingHandlerOptions } from "../src/index.js";
import { type createFixture, editor, invitee, outsider, owner, viewer } from "./fixture.js";

type Fixture = ReturnType<typeof createFixture>;

export function actorsOf(fixture: Fixture): Map<string, ReturnType<Fixture["context"]>> {
	return new Map([
		["owner", fixture.context(owner)],
		["editor", fixture.context(editor)],
		["viewer", fixture.context(viewer)],
		["invitee", fixture.context(invitee)],
		["outsider", fixture.context(outsider)],
	]);
}

export function handlerFor(
	fixture: Fixture,
	options: Partial<SharingHandlerOptions> = {},
): (request: Request) => Promise<Response> {
	const actors = actorsOf(fixture);
	return createSharingHandler({
		sharing: fixture.sharing,
		basePath: "/api/sharing",
		getContext: (request) => actors.get(request.headers.get("x-test-actor") ?? ""),
		...options,
	});
}

export function operationUrl(operation: string): string {
	return `http://app.test/api/sharing/v1/${operation}`;
}

export async function post(
	handler: (request: Request) => Promise<Response>,
	actor: string,
	operation: string,
	body: unknown,
	headers: Record<string, string> = {},
): Promise<Response> {
	return handler(
		new Request(operationUrl(operation), {
			method: "POST",
			headers: { "content-type": "application/json", "x-test-actor": actor, ...headers },
			body: typeof body === "string" ? body : JSON.stringify(body),
		}),
	);
}

export async function jsonBody(response: Response): Promise<Record<string, unknown>> {
	return (await response.json()) as Record<string, unknown>;
}
