# Rolebook Authoring Module - v1 (`ROLEBOOK-182`)

A module lets an author name a condition once and apply one rule to an ordered list of permissions.
`compilePolicyModule(input, schema)` in `tests/authoring-module/compiler.ts` expands it into an ordinary
1.x policy and runs the existing schema-aware compiler on the result.

**This compiler is test-only and is not part of `@rolebook/core`.** The pull request that adds its first
production caller moves what that caller uses into `src/internal/`. Every public function rejects a
module as a policy, and only the expanded 1.x policy may reach a runtime path.

| File | Role |
| --- | --- |
| `tests/authoring-module/compiler.ts` | `createModuleCompiler(core)`, which builds the compiler, its limits, set expansion and origin index on the Core internals it is given, and the result types |
| `tests/authoring-module/module-v1.json` | The worked conversion and the failing example below, as data |
| `tests/v4-authoring-module.test.ts` | Enforces the fixture and this contract against the source and the built Core, and keeps the compiler out of both |

Run the test after a build, because it also loads `dist/`:

```bash
bun run build && bun test tests/v4-authoring-module.test.ts
```

## Envelope

All five keys are required, and no other key is allowed. Empty definition maps are valid.

```json
{
	"format": "rolebook-module",
	"version": 1,
	"conditions": { "staff": { "fact": "subject.staff", "operator": "equals", "value": true } },
	"permissionSets": { "edit": ["doc:read", "doc:write"] },
	"policy": {
		"resources": { "doc": { "actions": ["read", "write"] } },
		"roles": {
			"editor": {
				"scope": "doc",
				"rules": [{ "effect": "allow", "permission": { "set": "edit" }, "where": { "ref": "staff" } }]
			}
		}
	}
}
```

- `{ "ref": name }` is a reference only where the 1.x grammar allows a condition: a rule's `where`, a
  definition, and the children of a well-formed `all`, `any`, `none` or `not`. Inside a comparison
  value it is ordinary data.
- `{ "set": name }` is a reference only as a rule's `permission`.
- Either object has exactly one key. Definition names follow the policy-name rule and contain no dot.
  Names inside the policy keep the 1.x rule.
- A permission set lists 1 to 64 unique concrete permissions. Wildcards stay available in rules that
  name their permission directly.

## Conversion

Roles and rules keep their order. A rule that uses a set becomes one rule per entry, in listed order,
at that rule's position. Each copy carries the same `effect`, `fields` and expanded `where`. Nothing is
merged, sorted or dropped, so the example above has the same canonical bytes as these two rules:

```json
[
	{
		"effect": "allow",
		"permission": "doc:read",
		"where": { "fact": "subject.staff", "operator": "equals", "value": true }
	},
	{
		"effect": "allow",
		"permission": "doc:write",
		"where": { "fact": "subject.staff", "operator": "equals", "value": true }
	}
]
```

## Result

Success is `{ ok: true, policy, diagnostics, truncated, origins }`. Failure is
`{ ok: false, diagnostics, truncated }` and never carries a partial policy. Both are deeply frozen, and
invalid input never throws.

## Phases and diagnostics

Each phase runs only when the one before it found nothing. Pointers are relative to the envelope.

| Phase | Code | Pointer |
| --- | --- | --- |
| Schema handle | `INVALID_SCHEMA` | Empty, and the only finding |
| Capture and shape | `MODULE_SHAPE` | The rejected key, entry, reference object or list |
| References | `REFERENCE` | The unresolved `ref` or `set` object |
| References | `CYCLE` | The `ref` that leads back to a definition being visited |
| Reachability | `UNUSED` | The definition no rule reaches |
| Cost | `EXPANSION_LIMIT` | The use that overflows, or the container that fails. Only the first is reported |
| 1.x compilation | The existing codes | Mapped as described below |

The new codes are errors with fixed messages. They are not part of the public `DiagnosticCode`, and
`toEditorDiagnostics` rejects them. At most 128 findings are kept; `truncated` says that some were
omitted, and an omitted error still fails.

### Order within a phase

Arrays are always visited by index. The order of object keys depends on the phase:

| Phase | Order |
| --- | --- |
| Capture | Keys as written. Capture stops at the first value it cannot copy, so it reports one finding |
| Shape | UTF-16 code-unit order, for envelope keys, definitions and roles |
| References | Definitions in UTF-16 code-unit order, each followed through its references as they are met. Then the rules, with roles in the same order and a rule's `permission` before its `where` |
| Reachability | Conditions, then permission sets, each in UTF-16 code-unit order |
| Cost | The definition count, then the reference count, in the order of the reference walk without following references. Then each condition definition after the ones it refers to. Last, the policy in the order it would be emitted: its keys, roles, role keys and rule keys as written, and one copy of a rule per set entry |
| 1.x compilation | The existing compiler's own order, with roles in UTF-16 code-unit order |

So writing two oversized roles the other way round moves an `EXPANSION_LIMIT` finding to the other role,
but does not change which `REFERENCE` or `UNUSED` findings come first.

The cost phase charges one emitted copy after another. When only some copies of a rule fit the rule
limits, those copies are charged first. The rule count is reported, at the `set` object, only if they
pass no other limit.

### References below a malformed condition

A logical condition with an extra key, or with a value of the wrong type, is not a condition position,
so a `ref` below it is not a reference. Two things follow:

- A definition used only there is reported as `UNUSED`, before the 1.x compiler can report the malformed
  condition.
- If no earlier phase finds anything, the 1.x compiler reports the malformed condition as
  `INVALID_POLICY`. A name below it that does not exist is not reported.

The module is refused in both cases.

## Limits

The cost phase computes the size of the expanded policy before any of it is built, and refuses a module
that passes one of these limits even if every expanded rule would deny.

| Limit | Value |
| --- | --- |
| Definitions, conditions and sets together | 128 |
| Condition references as written, each counted once | 256 |
| References followed on one path, aliases included | 16 |
| Condition depth, where an alias adds nothing | 16 |
| Condition nodes per rule | 256 |
| Rules per role | 256 |
| Direct rules in the policy | 4096 |
| Policy snapshot | 32,768 nodes and 54 levels |

The definition limit covers both maps together. A single map with 129 entries is an `EXPANSION_LIMIT`, but
one with 130 or more passes the snapshot's key bound and is refused during capture, as `MODULE_SHAPE` at
that map.

Capture has its own bound of 45,701 nodes for the module as written. That is the policy snapshot's 32,768
plus the most a module can write that its expansion does not contain:

| Written only in the module | Nodes |
| --- | --- |
| The envelope, `format`, `version` and the two definition maps | 5 |
| 128 permission sets of 64 entries, each a list and its entries | 8,320 |
| 256 `ref` objects, each an object and a name | 512 |
| One extra node for each of 4096 rules that use a `set` object | 4,096 |

Everything else in a used definition appears in the expansion at least once, so capture never refuses a
module for its node count when it is within the limits above. The expanded policy is still held to 32,768.

The limits in the first table apply to the whole expanded policy, so a rule or role that passes one without using any reference
is also reported as `EXPANSION_LIMIT`. Core checks everything else, such as inheritance and compiled
weight, on the bounded result.

## Mapping compiler findings back

`origins` records where the expanded policy came from. `expandedPointer` is relative to the expanded
policy; the other two are relative to the envelope.

| Expanded part | `sourcePointer` | `usePointer` |
| --- | --- | --- |
| Every rule | The original rule | The original rule |
| A permission from a set | The set entry | The rule's `permission` |
| A substituted condition | The definition | The `ref` that named it |

Origins are sorted by `expandedPointer`. Aliases share one expanded pointer and are kept outermost first.

A finding from the 1.x compiler maps through the longest matching origin, by whole pointer tokens, and
the innermost one when several share a pointer. The rest of its pointer is kept. `usePointer` is added
only when the finding landed in a definition. A pointer with no origin stays under `/policy`, and the
empty pointer stays empty. A finding is kept once per expanded rule, so one fault in a shared definition
can appear several times.

In the fixture's failing example, `resource.published` is declared for `doc:read` only. The set
applies the rule to `doc:write` as well, so the second expanded rule is wrong:

```json
{
	"severity": "error",
	"code": "UNKNOWN_FACT",
	"pointer": "/conditions/published/fact",
	"message": "The fact path is not declared in the fact schema.",
	"usePointer": "/conditions/visible/any/1"
}
```

The compiler reported that finding at `/roles/editor/rules/1/where/any/1/fact`.
