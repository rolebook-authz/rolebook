<div align="center">
  <picture>
    <source srcset="./docs/assets/rolebook-mark-on-dark.svg" media="(prefers-color-scheme: dark)"/>
    <source srcset="./docs/assets/rolebook-mark-on-light.svg" media="(prefers-color-scheme: light)"/>
    <img src="./docs/assets/rolebook-mark-on-light.svg" alt="Rolebook logo" width="72" height="72"/>
  </picture>

  <h1>Rolebook</h1>

  <p>Open-source authorization for TypeScript applications.</p>

  <p>
    <a href="https://rolebook.dev">Website</a>
    ·
    <a href="https://rolebook.dev/docs">Docs</a>
    ·
    <a href="https://github.com/rolebook-authz/rolebook/issues">Issues</a>
    ·
    <a href="https://rolebook.dev/sponsors">Sponsor</a>
  </p>
</div>

Can Alice read this project? Can she edit it too?
Rolebook checks your policy against the facts your app supplies and gives a reason for each decision.

- **Keep checks local.** Core runs in your process with zero runtime dependencies, no network calls and no telemetry.
- **Explain access.** Get a decision code from `check()` or trace the rules Rolebook evaluated with `explain()`.
- **Share individual resources.** Optional packages store memberships, invitations and audit history in your own PostgreSQL or SQLite database.

## Quick start

Install the scoped package. The unscoped npm package `rolebook` is an unrelated project.

```sh
npm install @rolebook/core
```

Core uses ES modules. With Node.js 24 or later, save the example as `quickstart.mts`
and run `node quickstart.mts`.

Alice is a viewer of one project, `atlas`. Her role lets her read it.
When she tries to edit it, the check returns `NOT_GRANTED`.

```ts
import { createAuthorizer, definePolicy, trustedResource } from "@rolebook/core";

const policy = definePolicy({
  resources: {
    project: { actions: ["read", "update"] },
  },
  roles: {
    viewer: {
      scope: "project",
      rules: [{ effect: "allow", permission: "project:read" }],
    },
  },
});

// Sample data. In your app, load it with queries scoped to the signed-in user's tenant.
const alice = { type: "user", id: "alice" } as const;
const atlas = { type: "project", id: "atlas" } as const;

const authorization = createAuthorizer(policy).bind({
  subject: alice,
  assignments: [{
    subject: alice,
    role: "viewer",
    scope: { resource: atlas, appliesTo: "self" },
  }],
});

const project = trustedResource(atlas);
const read = authorization.check({ permission: "project:read", resource: project });
const edit = authorization.check({ permission: "project:update", resource: project });

console.log(read.code); // ALLOWED
console.log(edit.code); // NOT_GRANTED
```

> [!WARNING]
> **Rolebook cannot tell where your data came from.** In production, authenticate the caller, then load
> their assignments and the project through queries scoped to their tenant. Never build either from IDs in
> the request alone. `trustedResource()` checks the shape of the facts you supply, not their origin.

Rolebook fails closed on invalid input. Only perform the operation if its check returns `allowed: true`.
To check several requests for the same person, reuse the binding: `requests.map((r) => authorization.check(r))`.

### What to try next

- **See a decision change.** Switch roles in the [permission playground](https://rolebook.dev/playground). It runs in your browser.
- **Run a working app.** Pick a [starter app](https://rolebook.dev/docs/starter-apps) for Next.js, Better Auth, TanStack Start or an AI agent.
- **Build on this example.** Follow the [quick start](https://rolebook.dev/docs/getting-started) to add workspaces and organizations above the project.
- **Set up your own project.** Run `npx @rolebook/cli init` to preview the files and dependencies for your stack.

## What you can build

| If you need to… | Start here |
| --- | --- |
| Give someone different roles in different workspaces | [Scoped roles and conditions (RBAC and ABAC)](https://rolebook.dev/docs/access-models) |
| Show a customer record while hiding billing fields | [Field-level permissions](https://rolebook.dev/docs/conditions-and-fields) |
| Carry folder access down to documents | [Bounded relationships and inheritance](https://rolebook.dev/docs/relationship-patterns) |
| Invite a collaborator to one project and expire their access | [Resource sharing](https://rolebook.dev/docs/adding-sharing) |
| Limit what an AI agent can do on a user's behalf | [Delegated authority](https://rolebook.dev/docs/sharing/delegated-authority) |
| Check an AI agent's tool calls and hide fields from the model | [Guard AI tools](https://rolebook.dev/docs/ai-tools) |
| Require approval for sensitive actions | [Guardrails](https://rolebook.dev/docs/guardrails) |
| Review the impact of a policy change before release | [Policy tests and comparisons](https://rolebook.dev/docs/cli) |

A matching deny overrides an allow. Rolebook supports bounded relationships such as nested
folders. Each resource type can have at most one parent type, which rules out arbitrary relationship graphs.

## Integrations

- **HTTP routes** — Use Core middleware with [Hono](https://rolebook.dev/docs/hono), [Express](https://rolebook.dev/docs/express) or [Fastify](https://rolebook.dev/docs/fastify).
- **Web apps** — Check access on the server in [Next.js](https://rolebook.dev/docs/nextjs) or [TanStack Start](https://rolebook.dev/docs/tanstack-start) and build sharing controls with [React](https://rolebook.dev/docs/react).
- **Identity** — Connect [Better Auth](https://rolebook.dev/docs/better-auth), [Clerk](https://rolebook.dev/docs/sharing-clerk) or [WorkOS](https://rolebook.dev/docs/sharing-workos) to Sharing. Your identity provider handles sign-in.
- **Other languages** — The [Go, Python and Rust SDKs](https://rolebook.dev/docs/sdks) call your Sharing API or Decision Service. Your server evaluates the policy.
- **Coding assistants** — Use the [Rolebook skills](https://rolebook.dev/docs/agents/skills) for setup and integration guidance.

[Choose your packages](https://rolebook.dev/docs/choosing) ·
[Installation and compatibility](https://rolebook.dev/docs/installation) ·
[All documentation](https://rolebook.dev/docs)

## Optional deployment

Core needs no separate service. If other applications need to request decisions over HTTP,
try the [Decision Service demo on Railway](https://rolebook.dev/docs/decision-service-deployment#try-a-private-railway-sandbox).
It uses sample data and fixed permissions. Railway charges for hosting, and Rolebook may earn a share of eligible usage.

## Security and contributions

Read the [security model](docs/SECURITY_MODEL.md) for the trust assumptions behind each check.
Report vulnerabilities privately using [SECURITY.md](SECURITY.md).

To run the examples or contribute, see the [contributing guide](CONTRIBUTING.md)
and [development commands](docs/MAINTAINING.md).

## Licence

Rolebook is licensed under the [Apache License 2.0](LICENSE).
See [LICENSING.md](LICENSING.md) for the scope of each licence.
