import type { PruneSettledRecordsInput } from "../src/index.js";

/*
 * Compile-time contract of PruneSettledRecordsInput, checked by `typecheck:tests`. Each
 * `@ts-expect-error` fails the check if the type stops refusing that shape.
 */

const DAY = 86_400_000;
const accept = (input: PruneSettledRecordsInput) => input;
const base = { scope: { allTenants: true }, limit: 10 } as const;

// Accepted shapes.
accept(base);
accept({ scope: { tenantId: "tenant_a" }, limit: 10 });
accept({ ...base, kinds: ["idempotency"], idempotencyRetentionMs: DAY });
accept({ ...base, kinds: ["invitations"], invitationRetentionMs: DAY });
accept({
	...base,
	kinds: ["idempotency", "invitations"],
	idempotencyRetentionMs: DAY,
	invitationRetentionMs: DAY,
});
accept({
	...base,
	kinds: ["invitations", "idempotency"],
	idempotencyRetentionMs: DAY,
	invitationRetentionMs: DAY,
});

// A retention without kinds.
// @ts-expect-error
accept({ ...base, idempotencyRetentionMs: DAY });
// @ts-expect-error
accept({ ...base, invitationRetentionMs: DAY });

// A named kind without its retention.
// @ts-expect-error
accept({ ...base, kinds: ["idempotency"] });
// @ts-expect-error
accept({ ...base, kinds: ["idempotency", "invitations"], idempotencyRetentionMs: DAY });

// A retention for a kind that is not named.
// @ts-expect-error
accept({ ...base, kinds: ["idempotency"], invitationRetentionMs: DAY });
// @ts-expect-error
accept({
	...base,
	kinds: ["invitations"],
	invitationRetentionMs: DAY,
	idempotencyRetentionMs: DAY,
});

// Malformed kinds, with both retentions so the shape of kinds is the only fault.
// @ts-expect-error
accept({ ...base, kinds: [], idempotencyRetentionMs: DAY, invitationRetentionMs: DAY });
accept({
	...base,
	// @ts-expect-error
	kinds: ["idempotency", "idempotency"],
	idempotencyRetentionMs: DAY,
	invitationRetentionMs: DAY,
});
accept({
	...base,
	// @ts-expect-error
	kinds: ["audit"],
	idempotencyRetentionMs: DAY,
	invitationRetentionMs: DAY,
});

// The same refusals for a value built before the call, which the excess-property check does not
// cover: only the union's own `never` guards and tuple types refuse these.
const idempotencyWithInvitationRetention = {
	...base,
	kinds: ["idempotency"],
	idempotencyRetentionMs: DAY,
	invitationRetentionMs: DAY,
} as const;
// @ts-expect-error
accept(idempotencyWithInvitationRetention);
const invitationsWithIdempotencyRetention = {
	...base,
	kinds: ["invitations"],
	idempotencyRetentionMs: DAY,
	invitationRetentionMs: DAY,
} as const;
// @ts-expect-error
accept(invitationsWithIdempotencyRetention);
const duplicateKinds = {
	...base,
	kinds: ["idempotency", "idempotency"],
	idempotencyRetentionMs: DAY,
	invitationRetentionMs: DAY,
} as const;
// @ts-expect-error
accept(duplicateKinds);
const retentionWithoutKinds = { ...base, idempotencyRetentionMs: DAY } as const;
// @ts-expect-error
accept(retentionWithoutKinds);

// Explicit undefined (refused under exactOptionalPropertyTypes, and always at run time).
// @ts-expect-error
accept({ ...base, kinds: undefined });
// @ts-expect-error
accept({ ...base, idempotencyRetentionMs: undefined });

// A scope naming both forms.
// @ts-expect-error
accept({ scope: { tenantId: "tenant_a", allTenants: true }, limit: 10 });
