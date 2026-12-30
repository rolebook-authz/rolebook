# @rolebook/console-protocol

The wire contract between a Rolebook connector running in an application and Rolebook Console.
Applications use [`@rolebook/console-connector`](../console-connector); this package is for implementing or testing a
connector or a console.

This package was published as `@rolebook/connector-protocol` up to 1.1.0.

## Contents

- **Frames** (`Frame`, `parseFrame`): `hello`, `hello.ok`, `command`, `command.ack`,
  `command.result`, `audit.batch`, `audit.ack`, `audit.nack`, `primary`, `ping`, `pong`, `bye` and
  `schema`. Every frame is a strict schema at protocol version 1; an unknown frame type, field or
  version does not parse. A command's parameters schema refuses a member named `__proto__`
  anywhere in the decoded parameters, before `z.json()` would copy the value and drop it, so
  `Command` and `Frame` refuse it as `parseFrame` does. JSON keeps the last of a repeated member, so
  only that one is seen. Elsewhere such a member can be data: a tenant may be named so in a hello.
  Text frames are limited to `MAX_FRAME_BYTES` (1 MiB), and `parseFrame` bounds the nesting depth
  (`MAX_FRAME_DEPTH`, 64) and the number of JSON values (`MAX_FRAME_NODES`, 65,536) on the text
  (`withinJsonBounds`), before it is decoded or any schema runs.
- **Hello size**: a connector with many enabled tenants may cut `tenantRoles` to keep its hello
  within `MAX_FRAME_BYTES`, keeping tenants in ascending ID order, and then sends
  `tenantRolesTruncated: true`. A tenant left out may still hold its set; sending that set again is
  confirmed without a write.
- **Commands** (`commandSchemas`, `CommandName`, `CommandParams`, `CommandResult`,
  `parseCommandResult`): the parameters and result of each command.
- **Guardrails** (`GuardrailsDocument`, `guardrails.activate`, the `guardrails` capability): see
  [Guardrails](#guardrails).
- **Audit reads** (`audit.list`, `AuditEvent`, the `audit.read` capability): see
  [Audit reads](#audit-reads).
- **Decision events, deprecated** (`DecisionEventWire`, `DecisionBatch`, `DecisionAck`, `DecisionNack`,
  the `decision.events` capability): see [Decision events](#decision-events-deprecated).
- **Canonical encoding** (`canonicalJson`, `payloadHash`): RFC 8785 JSON over the frame without its
  `sig` field.
- **Signing** (`generateSigningKeyPair`, `signEnvelope`, `verifyEnvelope`, `keyIdFor`): Ed25519 over
  the canonical envelope. A key ID is `sk_` plus the first 16 hex digits of the SHA-256 of the raw
  public key. `verifyEnvelope` checks, in order, the key ID, the signature, the environment, expiry
  and clock skew.
- **Backoff** (`reconnectDelay`): full jitter over `min(60 s, 1 s × 2^attempt)`.
- **Constants**: timeouts, TTLs, batch and lookup limits, and `CLOSE_CODES`.

## Versioned reads

The frame version stays at 1. Deploy Console support before enabling `readDetails` on a connector.
An older console rejects `read.v2` in `hello`, and an older connector closes the connection on
an unknown command. Send a command below only when `hello.capabilities` includes **both**
`read.v2` and its original capability. The signed name selects the strict result schema.
Parameters and time limits stay the same as for the original command. The new results require
`version: 2` and the original schemas remain strict.

| Command | Original capability | Result |
| --- | --- | --- |
| `access.describe.v2` | `access.read` | `AccessViewV2` includes `access.inherited` and preserves `roleUnavailable: true` on direct members, inherited members and pending invitations |
| `access.forPerson.v2` | `access.read` | `PersonAccessPageV2` preserves `{ kind: "other" }` for access Sharing cannot attribute to a direct grant |
| `policy.preview.v2` | `policy.preview` | `ImpactReportV2` counts distinct sampled people separately from role memberships |
| `tenantRoles.preview.v2` | `tenantRoles` | `ImpactReportV2` counts affected role memberships with no sampled people |

Original access reads refuse a result that would lose those details. For the meaning of preview
counters and the legacy truncation flag, see [Access details and preview counts](https://rolebook.dev/docs/connect-to-rolebook-console#access-details-and-preview-counts).

## Guardrails

A connector that can run [`@rolebook/guardrails`](../guardrails) policies advertises the
`guardrails` capability. The console then sends the whole set with `guardrails.activate`. One set
applies to the whole environment: the command names no tenant.

### The command

- `params` are `{ number, hash, document }`, signed for at most `DESIRED_STATE_TTL_MS`. A
  connector refuses a longer window with `commandTtlMs()`; `verifyEnvelope` alone does not.
- `document` is a `GuardrailsDocument`. The set replaces the active one. A set with no policies
  turns guardrails off and is still a numbered set.
- `hash` is the SHA-256, in lowercase hex without a prefix, of `canonicalJson(document)` for the
  document as sent, as for `policy.activate`. A connector checks it against the document it
  received before it compiles anything, and stores and reports that hash.
- A success is `{ number, hash }`, and it is the pair that was asked for. `parseCommandResult`
  refuses any other pair.

How a connector that offers guardrails answers:

| The command | Answer |
| --- | --- |
| A `number` below the active one, or the active `number` with another `hash` | `STALE` |
| The active `number` and `hash` again | The same success: a repeat confirms |
| A `hash` that is not the hash of `document`, or a set `@rolebook/guardrails` refuses | `GUARDRAILS_INVALID` |
| A `document` outside `GuardrailsDocument` | None. The frame is malformed, and a connector closes the connection |

A command frame is at most `MAX_FRAME_BYTES` (1 MiB), which one policy at the grammar's limits
can exceed. A connector closes the connection on a larger frame and cannot answer it, so a console
checks that the signed frame fits before it publishes a set.

### The document

`GuardrailsDocument` repeats the grammar and limits of `defineGuardrails()`, with lengths counted
in UTF-16 code units as that function counts them. It does not replace that function: a connector
validates and compiles the document with `@rolebook/guardrails` before it activates anything. The
wire is stricter in two ways, so that every document on it can be signed and has one hash:

- A policy without exceptions leaves `except` out. An empty list is refused, because
  `defineGuardrails()` drops it before it digests.
- Text must be well-formed Unicode. Half of a surrogate pair is refused, because the canonical
  encoding refuses it.

With those, `hash` equals `guardrailsDigest()` of the same set without its `sha256:` prefix.

### The handshake

- `hello.activeGuardrails` is the `{ number, hash }` recorded as active, which the connector has
  checked it can run, or `null` when its store holds no record: no set was ever activated, or the
  record was lost. Other processes of the application
  may still run the previous set for a short time. It is present exactly when the hello advertises `guardrails`; a hello that has
  one without the other does not parse.
- `hello.ok.desiredGuardrails` is the `{ number, hash }` the console has published, or `null`
  when it has published none. A console sends it exactly in answer to a hello that advertised
  `guardrails`. It is not signed and changes nothing by itself: `null` leaves the active set in
  force, and only a signed `guardrails.activate` replaces or clears it.

### Compatibility

These additions keep protocol version 1, and every frame is still a strict schema.

- A connector that does not offer guardrails sends the same hello as before.
- A console must understand `guardrails` before any connector advertises it: an older console
  refuses a capability or a hello field it does not know.
- A console sends neither `desiredGuardrails` nor `guardrails.activate` to a connector that did
  not advertise `guardrails`. A connector built before this release knows neither and closes the
  connection. `@rolebook/console-connector` offers `guardrails` when the application passes a guardrails
  instance and an administration check; without them it answers `guardrails.activate` with
  `UNSUPPORTED_COMMAND`.
- `Hello` now carries a refinement, so `Hello.pick()`, `Hello.omit()`, `Hello.partial()`,
  `Hello.exactPartial()`, `Hello.merge()` and an `Hello.extend()` that replaces a field throw.
  Build a projection from `Hello.shape`, and use `Hello.safeExtend()` for a compatible override.
- **Version-skew and rollout policy:** Because frames use strict schemas, any new capability,
  frame, or field requires a Console-first rollout: deploy Console support first, gate new commands
  on advertised connector capabilities, and verify Console releases against both the oldest
  supported and latest published `@rolebook/console-connector` versions (including releases
  published as `@rolebook/connector`, up to 1.1.0) using
  `@rolebook/console-protocol/testing`.

## Audit reads

A connector that can read the application's Sharing audit history on request advertises the
`audit.read` capability. The console then asks for one page at a time with `audit.list`, a signed
read with `seq` 0 and a window of at most `READ_TTL_MS`. It is separate from `audit.outbox`, which
pushes `audit.batch` frames. `@rolebook/console-connector` advertises `audit.read` when the application sets
its `auditRead` option, and answers `audit.list` with `UNSUPPORTED_COMMAND` without it.

`commandId` must be null. An `audit.list` frame with any other `commandId` is malformed, and a
connector closes the connection with 4400 (`BAD_FRAME`). The other reads send null by convention, and
their frames still parse with an ID. `UnsignedEnvelope` does not apply this check, so a console should
parse its signed, outgoing frame with `Command` before it sends it.

### Parameters

| Field | Meaning |
| --- | --- |
| `tenantId`, `resourceType` | Required. One tenant and one resource type per request |
| `range` | Required `{ from, to }`, RFC 3339 timestamps with `Z` or an offset and any sub-second precision. An event is in range when `from <= occurredAt < to` |
| `order` | `"desc"` (newest first, the default) or `"asc"`, by time, then resource ID, then event ID |
| `resourceId` | Optional. Only this resource's events. It is the only filter |
| `authorizationId` | Optional. A reference for the application's own authorization check. It grants nothing by itself |
| `cursor` | Optional. The `nextCursor` of an earlier page, unchanged, with the same `tenantId`, `resourceType`, `range` (both strings exactly as first sent), `order` and `resourceId`. `limit` and `authorizationId` may differ from page to page. A connector answers a cursor sent with other values `INVALID_PARAMS`. 1 to 2,048 Unicode code points, well-formed. Left out of the first request |
| `limit` | 1 to 100, 100 when left out |

The signature covers the parameters as sent. `order` and `limit` get their defaults when a connector
parses them with `commandSchemas["audit.list"].params`, so use the parsed values, not the frame's.
`CommandParams` is the parsed type: parse `frame.params`, do not cast it.

The bounds are compared with `occurredAt` as instants, keeping all the sub-second digits: not as
strings, because offsets differ, and not as millisecond dates, which drop microseconds. The schema
does not compare `from` with `to` and sets no longest range. A connector answers a range it does not
accept with `INVALID_PARAMS`.

IDs are 1 to 128 Unicode code points on the wire. Sharing counts UTF-16 units, so an ID with
characters outside the Basic Multilingual Plane can parse here and still be too long for Sharing. The
connector enforces the stricter bound: a `resourceId` filter over it answers `INVALID_PARAMS`, and a
stored row over it fails the page.

### Result

A success is exactly `{ events, nextCursor, exhausted }`, without counts, in one of two forms:

| `exhausted` | `nextCursor` |
| --- | --- |
| `true`: this is the last page | `null` |
| `false`: ask again | A string of 1 to 2,048 Unicode code points, well-formed, that only the connector can read |

Any other combination does not parse. A connector may stop early, so a page with fewer than `limit`
events, or none, is the last one only when `exhausted` is `true`. Each page gives the cursor for the
next request:

```jsonc
// First request: no cursor
{ "events": [/* … */], "nextCursor": "c2VhbGVkLTE", "exhausted": false }
// Second request: "cursor": "c2VhbGVkLTE"
{ "events": [], "nextCursor": "c2VhbGVkLTI", "exhausted": false }
// Third request: "cursor": "c2VhbGVkLTI"
{ "events": [/* … */], "nextCursor": null, "exhausted": true }
```

`parseCommandResult` checks a page against the parameters of its request and refuses the whole page
when:

- it has more events than the requested `limit`;
- it is not the last page and its `nextCursor` is the requested `cursor`, which would have a console
  ask for the same page forever;
- an event has another `tenantId` or `resourceType` than the request, or another `resourceId` when the
  request has one;
- the parameters passed to it are not those of an `audit.list` request.

IDs are compared as exact strings, so a connector returns them exactly as requested. The range, the
order and a move's `fromTenantId` and `toTenantId` are not compared. The cursor check does not prove
progress: two different sealed strings can name the same position, so a connector must still make sure
that every `nextCursor` is past the position it was asked to continue from.

An event of any action that names another tenant than the requested one is withheld whole unless the
connector's host allows that tenant too. For `@rolebook/console-connector`, `isTenantEnabled` and
`auditRead.authorize` must both answer `true` for it. The result gives no count of withheld events, and the cursor advances past them.

A page of 100 events can be larger than a frame, because a timestamp may have any number of
fractional digits. The schema does not bound the size of a page in bytes. `@rolebook/console-connector`
enforces a page budget of 512 KiB and ends a page early, with a cursor, rather than pass it.

An `AuditEvent` has `id`, `tenantId`, `resourceType`, `resourceId`, `actor`, `action` and
`occurredAt`, and, where the action has them, `subject`, `invitationId`, `fromTenantId` and
`toTenantId`. `action` is any of the 11 Sharing audit actions. `id` is the ID
`accessChangeDeliveryId()` in `@rolebook/sharing` gives (`evt_` and 32 lowercase hex digits), the same
one an access-change webhook carries. The schema checks only that format, not that the ID was computed
that way. It refuses every other field, so an event has no field for idempotency keys, invitation
tokens, email recipients, stored event IDs or incarnation and lineage data.

### Compatibility

These additions keep protocol version 1 and add no frame and no `hello` or `hello.ok` field.

- Deploy console support first: an older console refuses a hello with a capability it does not know.
- A console sends `audit.list` only to a connector that advertised `audit.read`. A connector built
  before this release does not know the command and closes the connection with 4400 (`BAD_FRAME`).
- The parameters, the result and the event are strict. A filter, parameter or event field added
  later is refused by a peer that predates it, and an unknown parameter closes the connection rather
  than answering an error. Such an addition is a compatibility event and needs its own capability or
  another way to tell that the peer knows it.

## Decision events (deprecated)

The frames `decision.batch`, `decision.ack` and `decision.nack` send Core decision events from an
application to a console. They are deprecated, together with the `decision.events` capability and the
`decisionEvents` field of `hello.ok`. Nothing on the wire replaces them: applications keep decision
events in their own database.

- The schemas are unchanged, so peers that use these frames still work with each other.
- `@rolebook/console-connector` advertises `decision.events` only with `enableDecisionEvents: true`.
- A console need not support them. A connector sends no `decision.batch` unless `hello.ok` has
  `decisionEvents: true`.
- TypeScript marks the four exported schemas as deprecated. It cannot mark the capability, which is one
  value of `Capability`, or the `hello.ok` field.

## Testing (`@rolebook/console-protocol/testing`)

Bun-only test tooling, built on `bun:test` and `Bun.serve`:

- `FakeCloud`: an in-process console that answers `hello`, signs and sends commands, and records
  every frame it receives.
- `FakeConnector`: a minimal connector peer for console-side tests.
- `runConnectorConformance({ start })`: the conformance suite. `start(cloud, key)` must return a
  fixture backed by a persistent state store and an injected clock. A connector that advertises
  `guardrails` also gives the fixture a `guardrails` set with at least one policy. One that does
  not advertise it must still answer `guardrails.activate` with `UNSUPPORTED_COMMAND`; only the
  activation tests assert nothing for it.

```ts
import { runConnectorConformance } from "@rolebook/console-protocol/testing";

runConnectorConformance({
	async start(cloud, key) {
		// Start your connector against cloud.url with [key] as its signing keys, then return the fixture.
		throw new Error("not implemented");
	},
});
```

## License

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
