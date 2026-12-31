import { createSharingHandler } from "../../packages/server/src/handler.ts";
import { createFixture } from "../../packages/server/tests/fixture.ts";

// Isolated, in-memory state per URL prefix. Fake credentials never leave loopback.
const cases = new Map<
	string,
	{ handler: (request: Request) => Promise<Response>; bodies: string[] }
>();
const server = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	async fetch(request) {
		const url = new URL(request.url);
		if (url.pathname === "/_stats") {
			return Response.json(
				Object.fromEntries(
					[...cases].map(([key, value]) => [
						key,
						{
							count: value.bodies.length,
							hashes: value.bodies.map((body) => Bun.hash(body).toString()),
						},
					]),
				),
			);
		}
		const name = url.pathname.split("/")[1] ?? "";
		if (!/^[a-zA-Z0-9_-]+$/.test(name)) return new Response(null, { status: 404 });
		let state = cases.get(name);
		if (!state) {
			// A prefix containing "inspect" enables sharing.explain; "-limited" makes the limiter refuse
			// and "-auditfail" makes the audit append reject. Every other prefix leaves it disabled.
			const inspection = name.includes("inspect")
				? {
						limiter: {
							acquire: async () =>
								name.includes("-limited")
									? { allowed: false as const }
									: { allowed: true as const, release: () => {} },
						},
						audit: {
							append: async () => {
								if (name.includes("-auditfail")) throw new Error("audit sink down");
							},
						},
					}
				: undefined;
			const fixture = createFixture({
				allowLeave: name.endsWith("-leave"),
				...(inspection === undefined ? {} : { inspection }),
			});
			// A prefix containing "nopages" serves an adapter without the strict listing capability, so
			// sharing.listAccessible answers the typed 503 ACCESS_LISTING_UNAVAILABLE capability_missing.
			if (name.includes("nopages"))
				(fixture.adapter as { runConsistentPage?: unknown }).runConsistentPage = undefined;
			state = {
				bodies: [],
				handler: createSharingHandler({
					basePath: `/${name}`,
					sharing: fixture.sharing,
					getContext: (req) => {
						const credential = req.headers.get("authorization") ?? "";
						const actor = /^Bearer token-(owner|editor|viewer|invitee|outsider)$/.exec(
							credential,
						)?.[1];
						return actor ? fixture.context({ type: "user", id: actor }) : undefined;
					},
				}),
			};
			cases.set(name, state);
		}
		state.bodies.push(await request.clone().text());
		if (name.includes("redirect")) {
			return Response.redirect(`${url.origin}/redirect-target/v1/sharing.authorize`, 307);
		}
		if (name.includes("malformed"))
			return new Response("{", { headers: { "content-type": "application/json" } });
		if (name.includes("unavailable")) return new Response("upstream unavailable", { status: 503 });
		const response = await state.handler(request);
		// Lose a successful response after commit: the retry must return ALREADY_APPLIED.
		if (name.includes("lost") && state.bodies.length === 1 && response.status === 200) {
			const payload = await response.clone().json();
			if (payload.code !== "APPLIED") throw new Error("Fault scenario did not commit");
			return new Response("lost response", { status: 502 });
		}
		return response;
	},
});
console.log(server.url.origin);
