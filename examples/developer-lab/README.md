# Developer lab

One offline HTML page with five tools over fictional data: an AI playground, a permission debugger, an access
review, a policy graph and a package picker. It runs the real `@rolebook/core` and AI tool guards. It has no
server, model, storage or network access.

[The developer lab guide](https://rolebook.dev/docs/developer-lab) explains each tool.

## Build and open it

Run this from the repository root with Bun 1.4.3. It builds the packages the lab uses, builds the page and runs
its tests:

```bash
bun ci
bun run workspaces -- verify --package @rolebook/example-developer-lab
```

Open `examples/developer-lab/dist/rolebook-developer-lab.html` in a browser. Git ignores `dist/`.

After that, `bun run build` in this folder rebuilds only the page. To run the browser tests, which use Chromium only:

```bash
bunx --no-install playwright install chromium
bun run test:e2e
```

## How it is built

| File | Contents |
| --- | --- |
| `src/policy.ts`, `src/fixture.ts` | The policy, people, teams, grants and documents |
| `src/scenario.ts` | The clock, grants, documents and the one waiting rename |
| `src/tools.ts` | One direct call through each AI guard |
| `src/graph.ts` | The graph, derived from the policy |
| `src/packages.ts`, `scripts/releases.ts` | The picker's choices, and the release data it reads from the repository |
| `src/lab.ts`, `src/views/`, `src/app.ts` | The actions, the markup and the page |

`scripts/build.ts` puts the script, styles, logo, release data and licence into `src/page.html`. The page's
content security policy allows only that script and those styles.

## This is a simulation

The controls that approve a call, revoke a grant or move the clock exist for the demo and give no authority. The
guards run in a browser here only because every fact is made up. In an application, run them on your server, take
the user from a verified session, and check access in the same transaction as the write.
