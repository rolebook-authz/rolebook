# Changed permissions across Workflow pauses and retries

A durable workflow can check access, wait for days, and then write. It can also run a step again after
the write has committed. This experiment runs Rolebook's [agent runs](../../docs/site/sharing/agent-runs.mdx)
inside Vercel's [Workflow SDK](https://workflow-sdk.dev) and changes access at those moments.

**The existing API handled the tested cases.** A resumed edit failed when the caller lost access during
the pause. Retrying a committed edit never wrote twice. With an active run and its credential, the
retry returned the original receipt. After a stop, a separate step recovered the receipt when storage
was available. Losing the credential after commit left one edit and a failed workflow.

This experiment is unpublished. No Rolebook package depends on Workflow.

## Run it

It needs Bun 1.4.3 and the npm registry for the installation. It uses no account, credential, hosted
service or open port. From the repository root:

```bash
bun ci
bun .github/scripts/workspaces.ts build --package @rolebook/example-sharing-hono-sqlite
cd experiments/workflow-authorization
bun ci
bun run verify
```

Verification first repeats the control with `WORKFLOW_QUEUE_NAMESPACE=demo` and an unreachable
HTTP destination. Local World delivers the namespaced queue directly to the in-process handler.
The full suite then runs with the caller's queue namespace or the default.

Two workflows fail intentionally. The tests remove a credential before the write and after the commit.

## What is real

| Part | In this experiment |
| --- | --- |
| Workflow | `workflow` 5.13.2 with its compiler, event log, hooks, retries and recovery, on the Local World 5.7.3 |
| Rolebook | The stack of [`examples/sharing-hono-sqlite`](../../examples/sharing-hono-sqlite/README.md): its jobs, run credentials, `rename_page` handler, policy and SQLite adapter |
| Access changes | The example's own operations: stop a run, revoke a role and remove a member over HTTP handlers, disable an agent |
| Data | Two synthetic organizations and random secrets in a temporary directory, removed at the end |
| Staged | The failures: an answer that is thrown away, a database lock, a competing page update, failed receipt lookups and a process kill |

The workflow in [`workflows/rename-page.ts`](./workflows/rename-page.ts) checks a page in one step, waits
for a hook, then tries to rename the page. A separate step settles uncertain outcomes. [`host.ts`](./host.ts) connects the steps to Rolebook.

## Results

Recorded on 2026-12-28 with Bun 1.4.3 on macOS (Apple silicon): 23 tests passed.

| Access changes | What happens | Workflow result | Edits |
| --- | --- | --- | --- |
| not at all | the workflow resumes | `committed` | 1 |
| while paused: the run is stopped, the owner loses the role on the page or leaves the organization, or the agent is disabled | the workflow resumes | `REFUSED` | 0 |
| while paused: the owner loses one of two pages | two workflows of one run resume | `REFUSED` for that page, `committed` for the other | 0 and 1 |
| while paused, with no process running | a new process recovers the workflow and resumes it | `REFUSED` | 0 |
| in one organization | a workflow of another organization resumes, for an agent with the same ID | `committed` | 1 |
| after an attempt that could not write | Workflow retries the step | `REFUSED`, settled as `void` | 0 |
| not at all | the answer to a committed edit is lost, and Workflow retries | `replayed`, same receipt | 1 |
| after the commit: the owner loses the role | the same retry, then a second workflow resumes from its pause | `replayed`, same receipt, then `REFUSED` | 1 |
| after the commit: the owner loses the role | the process is killed before Workflow records the answer, and a new process recovers | `replayed`, same receipt | 1 |
| after the commit: the run is stopped | the answer is lost, and Workflow retries | `REFUSED`, settled as `receipt` | 1 |
| after the commit, the run stops inside the first step attempt | the handler receives `UNAVAILABLE` with the attempt handle | `REFUSED`, settled with the original receipt | 1 |
| after the same commit and stop | the handler receives `UNAVAILABLE` without the handle | `REFUSED`, settlement `unavailable` | 1 |
| before the first tool call, the run stops | the interrupted step retries without a saved invocation | `REFUSED`, settlement `unavailable` | 0 |
| after the commit: the agent is disabled | Workflow retries | `replayed`, same receipt | 1 |
| after the commit: the run stops | the first receipt lookup fails | settlement retries and recovers the original receipt | 1 |
| after the commit: the run stops | all four receipt lookups fail | `REFUSED`, settlement `unavailable` | 1 |
| not at all | another writer advances the saved page version while the database is busy | write retries exhausted, settled as `void` | 0 by the workflow |
| before the write, the credential disappears | the step cannot bind the run | workflow fails | 0 |
| after the commit, the credential disappears | the answer is lost and the retry cannot bind the run | workflow fails before settlement | 1 |

A run that names another organization's page is refused too.

To confirm that the tests can fail, two temporary changes were made. With a new tool call ID in each
attempt, the test of the original receipt failed. With a revocation that did nothing, the three tests of a
lost role that were run failed.

## What an integration has to do

1. **Do not use a recorded check as authority.** Workflow does not run a completed step again. After the
   pause, the first step still says `ALLOWED`, although access is gone. Bind the run and call `update()` in
   the step that writes.
2. **Use `stepId` as the tool call ID.** It is the same in every attempt of a step, and the example saves
   the exact update under it before it writes. That is what makes a retry a replay.
3. **Retry an uncertain write under the same ID.** On `UNAVAILABLE`, throw a `RetryableError` while
   `attempt < maxAttempts`. If the last attempt returns `UNAVAILABLE`, settle the invocation.
4. **Settle a refusal after an uncertain update.** Even the first Workflow attempt can include several
   calls to `update()`. A job can stop after an edit commits and before the handler receives an answer.
   A separate step calls `settle` with the original tool call ID. It retries only the lookup when storage
   is unavailable. A receipt proves the edit committed. A void prevents it from ever committing.
   A missing attempt handle, persistent unavailability, `unknown` or `conflict` leaves the outcome
   unresolved. Without a handle, settlement cannot distinguish a committed edit from an interruption
   before the invocation was saved. Investigate the original call before issuing another edit.
5. **Keep the run credential out of the workflow.** Workflow stores every step argument and result. The
   input here is a reference, and the step reads the credential from the application's own storage.
   Authenticate the starter and select that reference server-side for the authorized tenant and job.
   Protect access to the event history, which contains page titles and identifiers.
6. **Give the run enough time.** An agent run has a fixed end. The example allows 20 minutes, so a workflow
   that waits longer is refused, and somebody has to delegate a new run.

## Limits

- **A failed workflow can leave a committed edit.** If the write step throws on its last attempt,
  the workflow can fail before it reaches settlement. Check the original invocation before issuing
  another edit. The lost-credential test confirmed the receipt in the database.
- **Attempt numbers depend on when the runtime records the start.** With
  [optimistic inline starts](https://workflow-sdk.dev/docs/configuration/runtime-tuning#workflow_optimistic_inline_start),
  a crash can leave a committed edit without a recorded step start. A retry could then look like
  attempt one and skip settlement on refusal. Before repeating this experiment on a hosted World,
  set `WORKFLOW_OPTIMISTIC_INLINE_START=0` or check the saved invocation on refusal.
- **The Vercel World was not run.** It needs a hosted project. Its queue, encryption, duplicate deliveries
  and version changes during a pause are not covered.
- **Workflow functions ran on the QuickJS engine.** The default engine failed under Bun 1.4.3 while it
  created its `node:vm` context (`Attempted to assign to readonly property`). `runtime: "quickjs"` is a
  documented option of `start()`, and steps run the same way with both. The example needs Bun, so the
  default engine was not tested on Node.js.
- **SQLite only.** Concurrent attempts of one step, and PostgreSQL, were not tested here. The
  [concurrency rules](../../docs/site/sharing/agent-runs.mdx#concurrent-calls) of agent runs still apply.
- **One effect per step, not per request.** A second workflow run has other step IDs, so it is a new edit
  with a new decision. Workflow's `start({ hook })` can refuse a duplicate start.
- **Speculative decisions were off.** Workflow documents that with them, two different steps can have the
  same `stepId`. The key then has to name the operation too.
- The hook is resumed by the test itself. `resumeHook()` does not authenticate its caller, so an application
  has to.
- An expired run was not tested here.

## Is more integration justified?

We recommend keeping this integration in the application. The example's handler hides the receipt
and can retry an update internally. This experiment wraps `bind()` and `update()` to observe both
the receipt and uncertain writes. The application still controls credential storage, settlement
and who may resume the hook. If users ask for a recipe, first repeat the tests on Node.js with the
default engine and PostgreSQL, and on a hosted project.

## Sources

Read for `workflow` 5.13.2, from the documentation inside the npm package:

- [Errors and retries](https://workflow-sdk.dev/docs/foundations/errors-and-retries): three retries by
  default, `FatalError` and `RetryableError`
- [Idempotency](https://workflow-sdk.dev/docs/foundations/idempotency): a stable `stepId`, and duplicate starts
- [Hooks](https://workflow-sdk.dev/docs/foundations/hooks) and
  [`resumeHook()`](https://workflow-sdk.dev/docs/api-reference/workflow-api/resume-hook)
- [Event sourcing](https://workflow-sdk.dev/docs/how-it-works/event-sourcing): replay from recorded results
- [Local World](https://workflow-sdk.dev/worlds/local) for storage and recovery after a restart
- [Queue namespaces](https://workflow-sdk.dev/docs/configuration/runtime-tuning#workflow_queue_namespace) for matching the build and runtime
- [QuickJS runtime](https://workflow-sdk.dev/docs/advanced/quickjs-runtime)
- [Speculative decisions](https://workflow-sdk.dev/docs/advanced/speculative-decisions)

## Remove it

Delete this directory, the `experiment-workflow` job with its output and gate lines in
`.github/workflows/ci.yml`, the `experiment_workflow` entries and tests in `.github/ci/`, its exclusions in
`bunfig.toml` and `tsconfig.tests.json`, and its lines in `docs/MAINTAINING.md`.
