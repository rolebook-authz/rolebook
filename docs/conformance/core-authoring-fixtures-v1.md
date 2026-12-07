# Rolebook Authoring Fixtures - v1 (`ROLEBOOK-87` / `ROLEBOOK-66`)

Authoring unit fixtures for the optional `@rolebook/core/authoring` export, kept beside the shared Core
decision suite and keyed by its own ids. The file records what `analyzePolicy`, `compilePolicy`
and `validateFacts` return for every shared policy and case under one fact schema, so that the
schema and its expected diagnostics are data rather than code repeated in tests.

## Files and Ownership

| File | Owner | Role |
| --- | --- | --- |
| `packages/sharing-testkit/fixtures/core-decision-suite-v1.json` | `ROLEBOOK-66` cases, `ROLEBOOK-11` format | Shared Core decision suite (`rolebook-core-fixtures` v1). Read, never copied or changed |
| `packages/sharing-testkit/fixtures/core-decision-suite-v1.authoring.json` | `ROLEBOOK-87` | Authoring expectations for that suite (`rolebook-authoring-fixtures` v1) |
| `packages/sharing-testkit/tests/authoring-fixtures.test.ts` | `ROLEBOOK-87` | Enforces the authoring file against the built `@rolebook/core` and `@rolebook/core/authoring` |

The authoring file references the shared suite by `suiteId` and by policy and case `id`. It never
holds a copy of a policy, binding, resource, request or expected decision. The `ROLEBOOK-11`
runner (`bun .github/scripts/rolebook-cli.ts test`) does not read it, and its `format` is not
`rolebook-core-fixtures`, so passing it to the runner fails preflight with `INPUT_INVALID`. The
runner's parser, report contract and `rolebook-core-fixtures` v1 schema are unchanged.

Run the enforcing test after `bun run build` at the repository root:

```bash
cd packages/sharing-testkit && bun test tests/authoring-fixtures.test.ts
```

## File Schema (`rolebook-authoring-fixtures` v1)

```json
{
	"format": "rolebook-authoring-fixtures",
	"version": 1,
	"suiteId": "core-authoring-v1",
	"schema": {
		"format": "rolebook-fact-schema",
		"version": 1,
		"id": "core-decision-suite-v1",
		"facts": { "resource.ownerId": { "types": ["string"] } }
	},
	"policies": [{ "id": "workspace-projects", "analysis": { "ok": true, "diagnostics": [] } }],
	"cases": [
		{
			"id": "code-invalid-subject",
			"validateFacts": {
				"ok": false,
				"diagnostics": [{ "severity": "error", "code": "INVALID_FACTS", "pointer": "" }]
			}
		}
	]
}
```

Every object is closed: no other keys are allowed.

| Object | Keys | Constraints |
| --- | --- | --- |
| Root | `format`, `version`, `suiteId`, `schema`, `policies`, `cases` | `format === "rolebook-authoring-fixtures"`; `version === 1`; `suiteId` equals the shared suite's `suiteId` |
| `schema` | Exactly the `defineFactSchema` input | Must be accepted by `defineFactSchema`. Declares every fact path the shared policies read, except the implicit `subject.type`, `subject.id`, `resource.type` and `resource.id` |
| `policies[i]` | `id`, `analysis` | `id` list equals the shared suite's policy ids, in suite order (no missing, extra or repeated id) |
| `cases[i]` | `id`, `validateFacts` | `id` list equals the shared suite's case ids, in suite order |
| Expectation (`analysis`, `validateFacts`) | `ok`, `diagnostics` | `ok` is boolean; `diagnostics` is the ordered list of expected diagnostics |
| Expected diagnostic | `severity`, `code`, `pointer` | A public `DiagnosticCode`, its severity and its RFC 6901 pointer. No `message` |

## What Each Expectation Means

- **`policies[i].analysis`**: `analyzePolicy(policy, schema)` and `compilePolicy(policy, schema)`
  for the shared policy with that id both return exactly this `ok` and this ordered
  `severity`/`code`/`pointer` list, with `truncated: false`. v1 requires `ok: true` for every
  shared policy (warnings are allowed), and the compiled policy must have the same
  `canonicalPolicyJson` as `definePolicy` of the same input.
- **`cases[i].validateFacts`**: `validateFacts(schema, facts)` returns exactly this `ok` and list,
  with `truncated: false`, where `facts` is mapped from the shared case as follows: `subject` is
  `binding.subject`; `resource` is `trustedResource(resource.ref, resource.ancestors,
  resource.attributes)`, the same construction the runner performs in preflight; `context` is
  `request.context` when present and is otherwise omitted. Every case of a valid shared suite maps
  this way, so v1 has no marker for an unmappable case.
- **Decision parity** (no file field): for every case, `check()` and default `explain()` on a fresh
  authorizer bound with the case's `binding`, on the compiled policy, equal the same calls on the
  `definePolicy` policy, and their `allowed` and `code` equal the shared case's `expect`. No
  `onInternalError` call is allowed.

`validateFacts` sees only the subject, resource and context. Permissions, fields, assignments and
the policy's resource hierarchy are outside it, so shared cases that Core rejects for those reasons
(for example `code-invalid-request`, `code-invalid-assignment`, `code-unknown-role`,
`code-resource-mismatch`) expect `ok: true`. Cases with a malformed subject identity or an unsafe
context key expect one `INVALID_FACTS` error at the empty pointer.

## Limitations

- **Messages are not a contract**: diagnostic `message` wording may change between versions and is
  never recorded. Consumers key on `code`, `severity` and `pointer`.
- **Authoring evidence only**: passing these fixtures shows what the authoring checks report for
  the supplied JSON. It is never proof that a request is authorized, and `validateFacts` cannot
  prove that facts are fresh or where they came from. A passing result is never a grant; Core
  remains the sole evaluator.
- **Declared types are not exercised by this suite**: the v1 shared cases supply no value for
  `resource.ownerId` or `context.region`, and they supply `resource.nested` and `resource.tags` only
  as parents of paths that are deliberately not facts. These fixtures therefore show that every
  path the shared policies read is declared, and that the reported results match. They do not show
  that a declared type is correct: declaring `resource.ownerId` as a number leaves every
  expectation here unchanged. Type checking is covered by the authoring module's own tests.
- **No change to the shared suite**: new or changed shared cases are owned by `ROLEBOOK-66` and
  coordinated with `ROLEBOOK-11`. When the shared suite gains a case or policy, this file must gain
  a matching entry or the enforcing test fails.
- **No secrets**: like the shared suite, the schema and ids are public test data. Never commit
  production facts, policies or schema paths here.
