# AI agent starter

A small agent that may rename a document only after a second person approves it. It uses the real
[Vercel AI SDK](https://ai-sdk.dev) 7 with `guardTools()` from `@rolebook/vercel-ai-sdk`, a session from
`@rolebook/ai`, and the in-memory approval queue of `@rolebook/guardrails`. The guide with the full pattern is
[Guard AI tools](https://rolebook.dev/docs/ai-tools).

It runs offline and gives the same result every time. A scripted model stands in for the LLM, so there is no key,
account, database or network call. The people and documents are fictional.

This is a starter for reading, running and changing on your own machine. **Do not deploy it.** It has no sign-in, and
it forgets everything when it stops.

## Run it

Run these commands from the repository root to build the packages that the starter imports. You need
[Bun](https://bun.sh) 1.4.3.

```sh
bun ci
bun run workspaces -- build --package @rolebook/example-ai-agent
```

Then, in `examples/ai-agent`:

```sh
bun run demo     # print the seven steps below
bun run test     # check each rule
bun run verify   # what CI runs: type-check, tests, then the demo
```

Nothing is stored, so run it again to start over.

## Allowed and refused

The agent acts for Maya, who is an editor of three documents. Ari approves renames and has no role on the documents.

| Step | Answer | Tool runs | Titles changed |
| --- | --- | --- | --- |
| 1. The agent asks to rename Atlas | Waiting for Ari | 0 | 0 |
| 2. The chat says yes, but Ari has not approved | Refused | 0 | 0 |
| 3. Ari approves, and the agent continues | Saved | 1 | 1 |
| 4. The same call is sent again | Saved, with the first result | 2 | 1 |
| 5. The same rename comes with a new call ID | Waiting for Ari | 2 | 1 |
| 6. The agent asks to rename a draft, Budget | Waiting for Ari | 2 | 1 |
| 7. Maya loses her role, and call 1 is sent again | Refused | 2 | 1 |

The two counts are totals so far.

## An approval does not make a call run once

Step 4 shows two separate protections:

- **The approval says who may run what, and until when.** It covers one exact call: the same person, tool, call ID and
  input. Until it expires after five minutes, that call may run again. The approval is not used up.
- **The application saves once.** `rename()` in `src/server.ts` remembers the result for each call ID. When the call
  comes back, it returns that result and leaves the title alone, also if someone has renamed the document since.

Without the second part, a repeated call would write twice with one valid approval. Without the first, a new call ID
would be enough to write.

## Make your first change

Let the agent rename drafts without a review. In `src/policy.ts`, add a second condition to the guardrail:

```diff
-			when: [{ field: "permission", operator: "isAnyOf", values: ["document:rename"] }],
+			when: [
+				{ field: "permission", operator: "isAnyOf", values: ["document:rename"] },
+				{ field: "resource.attributes.status", operator: "isAnyOf", values: ["published"] },
+			],
```

Run `bun run demo` again:

- Step 6 now saves the new title of Budget at once, because Budget is a draft.
- Step 1 still waits for Ari, because Atlas is published.
- Step 7 is still refused. The guardrail never gives access. Maya needs her role either way.

`tests/first-change.test.ts` checks the rule before and after this change, so `bun run test` passes with either one.

## How trust flows

1. **Person, organization and roles.** They come from `src/server.ts`, which stands in for your session and database.
   The model chooses only a document ID and a title.
2. **Document.** The binding looks it up by the organization of the session and the ID. Another organization also has a
   document called `atlas`, and this agent can never reach it.
3. **Access, then approval.** The guarded tool reads the roles again for each check. Someone without the role is
   refused and opens no request for Ari.
4. **The queue decides, not the chat.** The AI SDK continues a waiting call after an `approved: true` message. That
   message approves nothing. The tool looks for Ari's answer in the queue on the server.
5. **The write.** `rename()` checks the role once more, right beside the write.

## Take it into your app

- Replace `scriptedModel()` with your model. The provider then creates the call IDs. Store the messages, so a
  repeated call keeps its ID.
- Replace `maya` with the person from your verified session. Take the approver from the session of the person who
  presses "Approve", never from the request body.
- Keep approvals in your database with the SQL approval store in `@rolebook/sharing-postgres/guardrails` or
  `@rolebook/sharing-sqlite/guardrails`. The memory store is for one process.
- The memory in `rename()` works only because nothing can run between its check and its write. In a database, put the
  role check, the call ID and the write in one transaction.

For edits where Rolebook does that transaction, use an
[edit binding](https://rolebook.dev/docs/ai-tools#edits-that-commit-only-with-current-access).
[`examples/delegated-agent-sqlite`](../delegated-agent-sqlite/README.md) shows such transactions in SQLite: access is checked
inside the same transaction as the write, and a repeated edit returns its first receipt.
