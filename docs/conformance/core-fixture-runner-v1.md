# Rolebook Core Decision-Fixture Runner — v1 (`ROLEBOOK-11` / `ROLEBOOK-66`)

Repository-local runner for declarative Core (`@rolebook/core`) authorization decision fixtures.
Evaluates versioned JSON suites sequentially through public Core APIs (`definePolicy`,
`trustedResource`, `createAuthorizer`, `bind`, `check`) without a replacement policy oracle.

## Prerequisites and Command Example

Build matching Core declarations and artifacts (`bun run build`) and invoke the runner from the
repository root using the pinned `bun@1.4.3` runtime:

```bash
bun .github/scripts/rolebook-cli.ts test packages/sharing-testkit/fixtures/core-decision-suite-v1.json
```

## CLI Grammar and Options

Accepted invocation forms:

- `bun .github/scripts/rolebook-cli.ts --help`
- `bun .github/scripts/rolebook-cli.ts test --help`
- `bun .github/scripts/rolebook-cli.ts test [options] <FILE> [options]`

Options (space-separated only; `--key=value` and repeated flags are rejected as `CLI_INVALID`):

| Option | Allowed values | Default | Description |
| --- | --- | --- | --- |
| `--format <VALUE>` | `text` \| `json` | `text` | Output format on `stdout` for normal and post-CLI error reports |
| `--timeout-ms <VALUE>` | `[1-9][0-9]{0,4}` with numeric value `1..60000` | `30000` | Monotonic parent wall deadline in milliseconds |
| `--` | Option terminator | — | Terminates option parsing; requires one remaining `FILE` operand |

- Exactly one explicit regular `FILE` path (relative to invocation `cwd` or absolute) is required.
- Dash-prefixed file paths require `--` before the path or an explicit `./` prefix.
- No file discovery, globs, `stdin`, remote URLs, config files, or environment policy defaults are supported.
- If CLI validation fails, the runner emits a `CLI_INVALID` report in `text` format on `stdout` regardless of any partially parsed `--format` flag and exits `2`.
- `--help` and `test --help` write bounded human usage text to `stdout`, exit `0`, and do not launch a worker.

## Suite Schema (`rolebook-core-fixtures` v1)

Input files must be valid UTF-8 JSON without a UTF-8 BOM or trailing tokens, containing a single
top-level plain object with no duplicate property names at any depth (compared after JSON escape
decoding using exact UTF-16 code-unit equality without Unicode normalization) and no unpaired
UTF-16 surrogates.

```json
{
	"format": "rolebook-core-fixtures",
	"version": 1,
	"suiteId": "core-authoring-v1",
	"policies": [
		{
			"id": "workspace-projects",
			"policy": {
				"version": "4.0.0",
				"resources": {
					"project": { "actions": ["read", "update"] }
				},
				"roles": {
					"viewer": {
						"scope": "project",
						"rules": [{ "effect": "allow", "permission": "project:read" }]
					}
				}
			}
		}
	],
	"cases": [
		{
			"id": "allow-project-viewer",
			"policyId": "workspace-projects",
			"binding": {
				"subject": { "type": "user", "id": "alice" },
				"assignments": [
					{
						"subject": { "type": "user", "id": "alice" },
						"role": "viewer",
						"scope": {
							"resource": { "type": "project", "id": "proj_1" },
							"appliesTo": "self"
						}
					}
				]
			},
			"resource": {
				"ref": { "type": "project", "id": "proj_1" },
				"ancestors": [],
				"attributes": {}
			},
			"request": {
				"permission": "project:read"
			},
			"expect": {
				"allowed": true,
				"code": "ALLOWED"
			}
		}
	]
}
```

### Envelope Field Contract

| Object | Required keys | Optional keys | Constraints |
| --- | --- | --- | --- |
| Suite root | `format`, `version`, `suiteId`, `policies`, `cases` | None | Closed envelope; `format === "rolebook-core-fixtures"`; `version` must use exact numeric token `1` (`1.0` and `1e0` are `INPUT_INVALID`; safe integer `!= 1` is `VERSION_UNSUPPORTED`) |
| Policy entry (`policies[i]`) | `id`, `policy` | None | Closed envelope; `id` matches `^[A-Za-z0-9_-]{1,64}$` and is unique across `policies`; `policy` is a plain JSON object validated by `definePolicy(policy)` |
| Case entry (`cases[i]`) | `id`, `policyId`, `binding`, `resource`, `request`, `expect` | None | Closed envelope; `id` matches `^[A-Za-z0-9_-]{1,64}$` and is unique across `cases` (separate namespace from `policies`); `policyId` references a declared `policies[i].id` |
| Resource wrapper (`cases[i].resource`) | `ref`, `ancestors` | `attributes` | Closed envelope; validated via `trustedResource(ref, ancestors, attributes)` during preflight |
| Request (`cases[i].request`) | Core check fields excluding `resource` | `field`, `context`, `preState`, `postState` | Plain JSON object; presence of `request.resource` (even `null`) is always `INPUT_INVALID` |
| Expectation (`cases[i].expect`) | `allowed`, `code` | None | Closed envelope; `allowed` is boolean and `code` is a public `DecisionCode` matching the table below |

### Public `DecisionCode` Contract

| `DecisionCode` | Required `allowed` boolean | Meaning |
| --- | --- | --- |
| `ALLOWED` | `true` | Grant matched and no applicable deny rule blocked access |
| `EXPLICIT_DENY` | `false` | Applicable deny rule (or fail-closed conditional deny) blocked access |
| `NOT_GRANTED` | `false` | No applicable allow rule matched the request |
| `INVALID_REQUEST` | `false` | Core rejected the runtime check request payload |
| `INVALID_SUBJECT` | `false` | Core rejected the runtime subject payload |
| `INVALID_ASSIGNMENT` | `false` | Core rejected one or more runtime role assignments |
| `UNKNOWN_ROLE` | `false` | Assignment referenced a role absent from the compiled policy |
| `RESOURCE_MISMATCH` | `false` | Resource or ancestry did not conform to the policy hierarchy |

## Two-Pass Validation and Error Precedence

Validation and preflight complete for the entire suite before any case is evaluated:

1. **CLI validation**: Grammar, flags, and `--timeout-ms` range (`CLI_INVALID`, always `text`).
2. **Input file classification and single read**: Component-by-component `lstat`, non-blocking/no-follow `open`, regular-file `fstat`, and single streaming read under the `4 MiB` cap (`INPUT_IO` on filesystem/special-file failure; `INPUT_INVALID` if bytes exceed `4 MiB`).
3. **Parser and lexical bounds**: Fatal UTF-8, BOM rejection, container depth `<= 32`, total JSON values `<= 100,000`, duplicate key rejection after escape decoding, unpaired surrogate rejection, and safe numeric token rules (`INPUT_INVALID`).
4. **Top-level envelope and version selection**: Exact top-level keys, `format === "rolebook-core-fixtures"`, exact integer token for `version`, safe `suiteId`, and array type checks for `policies` and `cases` (`INPUT_INVALID`), followed by `version === 1` check (`VERSION_UNSUPPORTED` if safe integer `!= 1`).
5. **v1 Pass 1 (Global ID & Array Bounds — never carries `caseId`)**: Validate `policies` length (`1..64`) and `cases` length (`1..1000`), verify every entry is a plain JSON object, and validate `id` syntax and uniqueness for all `policies` in declared order followed by all `cases` in declared order (`INPUT_INVALID` without `caseId`).
6. **v1 Pass 2 (Entry Fields — case errors always carry `caseId`)**: Validate remaining policy entry fields in declared order (`INPUT_INVALID` without `caseId`), then validate each case's fields in schema order (`policyId`, `binding`, `resource`, `request`, `expect`, closed keys) (`INPUT_INVALID` with `caseId`).
7. **Constructor preflight**: Construct all policies in declared order via `definePolicy(policy)` (`INPUT_INVALID` without `caseId`), then construct one independent `trustedResource` per case in declared order (`INPUT_INVALID` with `caseId`).
8. **Sequential evaluation**: Evaluate cases in declared order with fresh `createAuthorizer(policy, { onInternalError })`, fresh `bind(binding)`, and `check({ ...request, resource })`. Any `onInternalError` invocation yields `CORE_INTERNAL` (with `caseId`), taking precedence over any returned decision or thrown error. Any other unexpected throw or malformed decision yields `RUNTIME_ERROR` (with `caseId`).

## Report Schemas

### Normal Report (`status: "passed" | "failed"`)

Keys are serialized in the exact order shown below as compact single-line JSON terminated by `\n`:

```json
{
	"schema": "rolebook-fixture-report",
	"version": 1,
	"suiteId": "core-authoring-v1",
	"suiteDigest": "dc2269c60bad4c0963dd650b038198716c57a786d7a6d31ebdb9e2727c69773f",
	"coreVersion": "4.0.0",
	"sourceRevision": "3cfce682c999cea9b32b6b41776084004ebc0a17",
	"sourceDirty": false,
	"status": "passed",
	"counts": {
		"total": 1,
		"passed": 1,
		"failed": 0
	},
	"cases": [
		{
			"id": "allow-project-viewer",
			"status": "passed",
			"expected": { "allowed": true, "code": "ALLOWED" },
			"actual": { "allowed": true, "code": "ALLOWED" },
			"mismatch": []
		}
	]
}
```

- `mismatch` is `[]` when `status === "passed"`, or `["allowed"]`, `["code"]`, or `["allowed", "code"]` in that exact order when `status === "failed"`.
- `sourceRevision` (`40` or `64` lowercase hex SHA, or `null`) and `sourceDirty` (`boolean` or `null`) are collected by the parent supervisor from fixed Git commands when running inside the repository checkout, or `null` when unavailable.

### Error Report (`status: "error"`)

```json
{
	"schema": "rolebook-fixture-report",
	"version": 1,
	"status": "error",
	"error": {
		"code": "INPUT_INVALID",
		"caseId": "allow-project-viewer"
	}
}
```

- Error reports never include `suiteId`, `suiteDigest`, `coreVersion`, `sourceRevision`, `sourceDirty`, `counts`, or `cases`.
- `error.caseId` is present only for Pass 2, resource preflight, `CORE_INTERNAL`, or `RUNTIME_ERROR` failures attributable to a specific case after Pass 1 global ID validation succeeded.

## Exit Codes and Error Codes

| Exit code | Report `status` | Error `code` | Condition |
| --- | --- | --- | --- |
| `0` | `"passed"` (or `--help` usage) | — | Every declared case ran once and matched `expected.allowed` and `expected.code`, or `--help` / `test --help` succeeded |
| `1` | `"failed"` | — | All declared cases completed evaluation and at least one case had an `allowed` or `code` mismatch |
| `2` | `"error"` | `CLI_INVALID` | Invalid CLI flags, extra/missing operands, invalid `--timeout-ms`, or unsupported subcommand |
| `2` | `"error"` | `INPUT_IO` | Missing file, directory, symlink file or symlink path component, FIFO/socket/device, or open/read failure |
| `2` | `"error"` | `INPUT_INVALID` | Byte/depth/node/UTF-8/BOM/JSON/numeric/duplicate-key error, envelope error, duplicate ID, missing `policyId`, `request.resource` presence, or `definePolicy` / `trustedResource` validation error |
| `2` | `"error"` | `VERSION_UNSUPPORTED` | Valid top-level `rolebook-core-fixtures` envelope with safe integer `version !== 1` |
| `2` | `"error"` | `CORE_INTERNAL` | Core invoked `onInternalError` during case evaluation |
| `2` | `"error"` | `RUNTIME_ERROR` | Unsupported Bun runtime, invalid root manifest, unexpected evaluator throw, malformed decision, worker crash/stdio overflow/IPC violation, or unreaped child process |
| `2` | `"error"` | `TIMEOUT` | Parent monotonic wall deadline expired before completion |
| `130` | `"error"` | `CANCELLED` | Parent received `SIGINT` |
| `143` | `"error"` | `CANCELLED` | Parent received `SIGTERM` |

If writing the final report to `stdout` fails or exceeds the `1000 ms` flush deadline, the parent abandons `stdout`, attempts a short sanitized diagnostic on `stderr`, and exits `2`. Machine consumers must check both the process exit code and the parsed JSON report `status`.

## Bounds Summary

| Resource / Parameter | Bound | Enforcement |
| --- | --- | --- |
| Input file size | `<= 4,194,304` bytes (`4 MiB`) | Stream-read in `<= 64 KiB` chunks; rejected as `INPUT_INVALID` before unbounded buffering |
| JSON container depth | `<= 32` | Root object is depth `1`; each nested object/array increments depth; scalars do not |
| JSON node count | `<= 100,000` | Every object, array, string, number, boolean, and `null` value counts as `1` node; keys do not |
| Numeric literals | Safe integer / binary64 rules | Rejects non-finite numbers, nonzero decimal underflow to `0`, and any token whose mathematical or converted value is an integer outside `[-9007199254740991, 9007199254740991]` |
| `policies` array length | `1..64` | Pass 1 envelope check (`INPUT_INVALID`) |
| `cases` array length | `1..1,000` | Pass 1 envelope check (`INPUT_INVALID`) |
| Identifier (`suiteId`, `policy.id`, `case.id`) | `^[A-Za-z0-9_-]{1,64}$` | ASCII safe ID check (`INPUT_INVALID`) |
| `--timeout-ms` | `1..60,000` ms (default `30,000` ms) | Parent wall deadline starting before metadata and worker launch |
| Git metadata collection | `<= min(1000 ms, remaining deadline)`, `<= 1 MiB` stdio | Timeout or failure degrades `sourceRevision` and `sourceDirty` to `null` |
| Worker combined `stdout`/`stderr` | `<= 65,536` bytes (`64 KiB`) | Never forwarded; overflow terminates worker and fails with `RUNTIME_ERROR` |
| Worker IPC payload | `<= 2,097,152` bytes (`2 MiB`) | Validated before acceptance; overflow or duplicate message fails with `RUNTIME_ERROR` |
| Child termination / reap | `100 ms` `SIGTERM` -> `SIGKILL` + `900 ms` reap | Unreaped process fails with `RUNTIME_ERROR` (exit `2`) |
| Report output flush | `<= 1,000` ms | Blocked or broken `stdout` forces exit `2` |

## Security Boundaries and Limitations

- **Local authoring tool only**: This slice is a local Core decision-fixture runner, not SQL adapter certification, policy preview/diff, schema compilation, or remote authorization verification.
- **No secrets in identifiers or committed fixtures**: `suiteId`, `policies[i].id`, and `cases[i].id` are public test identifiers that may appear in reports. Never place secrets, tokens, or PII in identifiers, and do not commit production subject/resource facts to fixture files. Output minimization is not anonymization.
- **Offline deterministic evaluation**: The runner evaluates caller-supplied JSON facts sequentially without network calls, database queries, or wall-clock injection (`Date.now()` is never injected into policy facts). Passing a fixture proves Core's decision on the supplied JSON inputs, not the provenance or transactional freshness of those facts in production.
- **Build synchronization**: `coreVersion`, `sourceRevision`, and `sourceDirty` describe the working tree and root `package.json`, not cryptographic proof of built artifacts or ignored dependencies. Always run `bun run build` before invoking the runner after source changes.
- **Filesystem expectations**: Component `lstat`, `O_NOFOLLOW`, and `fstat` checks guard against accidental symlinks, directories, FIFOs, and special files on a trusted local filesystem; they are not an OS sandbox against concurrent hostile directory-replacement races.
