# @rolebook/console-connector

Connects an application to Rolebook Console. The connector dials out to the console,
verifies each signed command, and runs it through the application's own Sharing instance in the
application's database. That database stays authoritative for memberships; audit copies you map
from your outbox do tell the console who gained or lost access to what.

This package was published as `@rolebook/connector` up to 1.1.0. See
[how to upgrade](https://rolebook.dev/docs/connect-to-rolebook-console#upgrade-from-rolebookconnector)
before migrating (do not mix old and new packages in one application or run them side by side against
the same state store). Without a `connector` option, `hello.connector.name` defaults to
`"@rolebook/console-connector"`; pass `connector: { name: "@rolebook/connector", version: "1.0.0" }`
to keep the previous identifier.

The guide is [Connect to Rolebook Console](https://rolebook.dev/docs/connect-to-rolebook-console).

```ts
import {
	connectorStateMigrations,
	createConsoleConnector,
	createSqlConnectorStateStore,
} from "@rolebook/console-connector";

for (const sql of connectorStateMigrations({ dialect: "sqlite" })) await executor.query(sql);

const connector = createConsoleConnector({
	url: "wss://console.example/v1/connector",
	environmentId,
	serviceKey,
	signingKeys, // [{ kid, publicKey }]
	sharing, // createVersionedSharing() for policy and custom-role commands
	consolePrincipal: { type: "service", id: "rolebook-console" },
	isTenantEnabled: (tenantId) => consoleEnabledFor(tenantId),
	schema,
	state: createSqlConnectorStateStore({ executor, dialect: "sqlite", environmentId }),
	// Needed for policy.activate, guardrails.activate and tenantRoles.set: nothing else
	// authorizes them. Each operation is named, so a new one is refused until you allow it.
	authorizeAdministration: (request) => {
		switch (request.operation) {
			case "policy.activate":
				return mayPublishPolicy();
			case "guardrails.activate":
				return mayPublishGuardrails();
			case "tenantRoles.set":
				return mayManageRoles(request.tenantId);
			default:
				return false;
		}
	},
});
await connector.start();
```

`startConsoleConnector()` reads the four `ROLEBOOK_` settings instead, and builds the state store
only when they are all set. Invitation tokens are not sent to the console unless you pass
`exportInvitationTokens: true`; without it `issueInvitation` is refused before Sharing runs.

Each change is admitted in your database before it runs, in sequence order across every process
that shares the database. Sharing is called at most once per change. A lost outcome is read from
Sharing's idempotency record (`lookupExecution`), never by running the change again; when that
record cannot prove the outcome the connector answers `Outcome unknown`. A custom-role set is one
atomic `customRoles.set` call. The guide lists what remains outside the connector's control under
"Limits".

## Capabilities

| Capability | Advertised when | Commands |
| --- | --- | --- |
| `sharing.execute`, `command.lookup` | always | `sharing.execute`, `command.lookup` |
| `directory` | `directory` handlers are passed | `directory.*` |
| `access.read` | `accessRead: true` and `authorizeAdministration` is passed | `access.describe`, `access.forPerson`, `access.previewChange`, `governance.listRequests`, `delegation.listGrants` |
| `policy.preview` | `policyPreview: true`, versioned Sharing, `previewSample` and `authorizeAdministration` | `policy.preview` |
| `read.v2` | `readDetails: true` and at least one of `access.read`, `policy.preview` or `tenantRoles` | The [versioned reads](https://rolebook.dev/docs/connect-to-rolebook-console#access-details-and-preview-counts) for those capabilities |
| `access.explain` | `inspection: true` and `sharing.inspectionEnabled` | `access.explain` |
| `policy.console` | `schema.policySource` is `"console"`, Sharing is versioned, and `authorizeAdministration` is passed | `policy.activate` |
| `tenantRoles` | Sharing has `customRoles.set` and `authorizeAdministration` is passed | `tenantRoles.set`, `tenantRoles.preview`, `tenantRoles.usage` |
| `guardrails` | `guardrails` and `authorizeAdministration` are passed | `guardrails.activate` |
| `audit.outbox` | `audit` is passed | audit batches |
| `audit.read` | `auditRead` is passed | `audit.list` |
| `decision.events` (deprecated) | `enableDecisionEvents: true` | decision batches |

Every other command answers `UNSUPPORTED_COMMAND`.

Upgrade Console before enabling `readDetails`. Older consoles reject the new capability.
Original access reads return `UNSUPPORTED_COMMAND` when they would omit an inherited grant,
an unavailable role or an indirect access reason. Preview people counts cover distinct sampled
subjects. Use the versioned previews for separate counts of affected role memberships.

`auditRead` lets the console read the Sharing audit history in your database, one page per request, when
your `authorize` answers `true`. It needs the original Sharing instance, a first-party PostgreSQL or
SQLite adapter for every resource type, and a UTF-8 database: the internal audit reader refuses any
other encoding. See
[Audit reads](https://rolebook.dev/docs/connect-to-rolebook-console#audit-reads).

`access.previewChange` answers with the application's own Sharing `previewCommand()`, so its answers
follow the installed `@rolebook/sharing` version, which may be 1.x or 2.x. For example, Sharing 1.0
did not preview a missing or already-revoked invitation as `INVITATION_UNAVAILABLE`; 1.1.0 and later
do, as `@rolebook/sharing-testkit`'s `sharingPreviewContract()` requires.

## Decision events (deprecated)

`enableDecisionEvents` and `sendDecisionEvents()` are deprecated. They are off unless you turn them on,
and they still work as before for applications that use them. Do not turn them on in a new
application:

- Core records its event before [guardrails](../guardrails) decide, so a check that a guardrail then
  refuses can be sent as `ALLOWED`.
- Only the primary connection can send, one call at a time. Calls on other replicas reject.
- Each event copies the tenant, actor, resource and operation of a decision out of your application.

Keep decision events in your own database instead: pass `createPostgresDecisionEventStore()` from
`@rolebook/sharing-postgres` or `createSqliteDecisionEventStore()` from `@rolebook/sharing-sqlite` as
the `sink` of Core's `decisionTelemetry` option. To record what guardrails decided, use `onDecision` of
`createGuardedAuthorizer()`. Those stay supported, and so do `audit` and `auditRead`. See
[Decision events](https://rolebook.dev/docs/connect-to-rolebook-console#decision-events-deprecated).

For applications that still use it: `enableDecisionEvents: true` advertises `decision.events`. Once a primary
Console session acknowledges the capability, call
`sendDecisionEvents(tenantId, events, droppedSinceLastBatch)` with one tenant's events.
The promise resolves after every batch is acknowledged. A negative acknowledgement,
disconnect, or acknowledgement timeout rejects the promise. Event IDs are stable across
delivery retries. The default handshake omits the capability for existing Consoles.
Tenant approval is checked before each batch leaves the connector.

## Guardrails

The console can publish one [`@rolebook/guardrails`](../guardrails) set for the whole environment.
`createConsoleGuardrails()` is the set a process runs; pass it to the connector and to your guarded
authorizer:

```ts
import { createConsoleGuardrails } from "@rolebook/console-connector";
import { createGuardedAuthorizer, createGuardrails } from "@rolebook/guardrails";

const guardrails = createConsoleGuardrails({ compile: createGuardrails, state });
await guardrails.load();
guardrails.start();

const guarded = createGuardedAuthorizer(authorizer, guardrails.current);
const connector = createConsoleConnector({ ...options, state, guardrails, authorizeAdministration });
```

Pass both the same `state` object; the connector refuses an instance that reads another store.
`guardrails.activate` checks the document against its signed hash, compiles a copy with `compile`
(which must answer synchronously), and replaces the one record in the state store with a
compare-and-set; `authorizeAdministration` is asked with `operation: "guardrails.activate"` at the
start and again before the write. The process that took the command runs the set at once, dated
from just before the write (or before the read, for a repeat). If it loaded a newer set meanwhile,
it keeps that one and the command answers `STALE`. Every
other process on the same store, with or without a connector, runs it from its next successful
read: a started instance reads again `refreshMs` (5 seconds by default) after each read ends.

`guardrails.current()` throws until a read succeeded and when the store last agreed with the
running set more than `maxStaleMs` ago (60 seconds by default, or three times `refreshMs` when that
is larger; never less than three times `refreshMs`).
A check the roles allow then answers `GUARDRAIL_ERROR`, a denial, instead of running a set that
may have been replaced. Before any set is published the set has no policies. A process never runs
an older set than the one it runs: if the store's record goes back, it denies after `maxStaleMs`
until the set is published again or the process restarts. The guide covers a record that cannot be
run.

## Tests

`bun test tests` runs the protocol conformance suite and the connector scenarios against a real
SQLite database. The PostgreSQL state-store test runs when `ROLEBOOK_POSTGRES_TEST_URL` is set.

## License

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
