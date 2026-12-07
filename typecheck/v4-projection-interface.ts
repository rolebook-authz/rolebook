import {
	type BoundAuthorizer,
	createAuthorizer,
	definePolicy,
	type FieldProjectionResult,
	type PermittedFieldsResult,
	permittedFieldsOf,
	projectAllowedFields,
	trustedResource,
} from "../src/index.js";

const policy = definePolicy({
	resources: { invoice: { actions: ["read", "update"] } },
	roles: {
		clerk: { scope: "invoice", rules: [{ effect: "allow", permission: "invoice:*" }] },
	},
});
const resource = trustedResource({ type: "invoice", id: "invoice_1" });
const subject = { type: "user", id: "user_1" } as const;
const assignments = [
	{
		subject,
		role: "clerk" as const,
		scope: { resource: { type: "invoice", id: "invoice_1" }, appliesTo: "self" as const },
	},
];
const authorizer = createAuthorizer(policy);
const bound = authorizer.bind({ subject, assignments });

interface InvoiceRow {
	id: string;
	bank: { iban: string };
}
const row: InvoiceRow = { id: "invoice_1", bank: { iban: "DE00" } };

// A named interface without an index signature is accepted as a record.
const projected: FieldProjectionResult = projectAllowedFields(bound, {
	permission: "invoice:read",
	resource,
	fields: ["id", "bank.iban"],
	record: row,
});
if (projected.valid) projected.projected satisfies Readonly<Record<string, unknown>>;
else projected.projected satisfies undefined;

const narrow: BoundAuthorizer<"invoice:read"> = bound;
permittedFieldsOf(narrow, { permission: "invoice:read", resource, fields: ["id"] });
// @ts-expect-error NoInfer keeps the bound authorizer's permission authoritative
permittedFieldsOf(narrow, { permission: "invoice:no", resource, fields: ["id"] });

// @ts-expect-error an unbound authorizer needs a binding
permittedFieldsOf(authorizer, { permission: "invoice:read", resource, fields: ["id"] });
const ghost = [
	{
		subject,
		role: "ghost" as const,
		scope: { resource: { type: "invoice", id: "invoice_1" }, appliesTo: "self" as const },
	},
];
// @ts-expect-error the binding's role must be declared by the authorizer's policy
permittedFieldsOf(authorizer, {
	subject,
	assignments: ghost,
	permission: "invoice:read",
	resource,
	fields: ["id"],
});
// @ts-expect-error a bound authorizer does not accept binding keys
permittedFieldsOf(bound, {
	subject,
	assignments,
	permission: "invoice:read",
	resource,
	fields: [],
});

// A wildcard rule derives the concrete request permissions from the policy's resources.
const result: PermittedFieldsResult = permittedFieldsOf(policy, {
	subject,
	assignments,
	permission: "invoice:update",
	resource,
	fields: ["id"],
});
result.decisions satisfies Readonly<Record<string, unknown>>;
// @ts-expect-error a wildcard is not a concrete request permission
permittedFieldsOf(policy, { subject, assignments, permission: "invoice:*", resource, fields: [] });
projectAllowedFields(policy, {
	subject,
	assignments,
	// @ts-expect-error the permission must name a declared action
	permission: "invoice:delete",
	resource,
	fields: ["id"],
	record: row,
});
