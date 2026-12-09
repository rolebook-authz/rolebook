import { describe, expect, test } from "bun:test";
import {
	sharingInheritanceContractSubjects,
	sharingInheritanceContractTenants,
} from "@rolebook/sharing-testkit";
import { createFixture } from "./inheritance-contract-fixture.js";

/**
 * The missing verified-email fence diagnostic on the enrolled route. The adapter's
 * hierarchy entry warns after an enrolled commit only for a genuinely applied fresh email
 * issue — and today the enrolled writer refuses a non-subject (email) recipient with
 * `INHERITED_SCOPE_UNSUPPORTED` before any effect, so no enrolled email issue can commit
 * and the warning cannot fire there. This pins both halves: a committed enrolled
 * subject-recipient issue warns never, and the refused email issue warns never either. If
 * the enrolled writer later supports email recipients, the second half must be revisited:
 * the applied issue would then be expected to warn exactly once, as the flat route does.
 */
describe("enrolled email invitation diagnosis (SQLite)", () => {
	test("no warning for a committed subject issue or a refused email issue", async () => {
		const fixture = await createFixture();
		const { primary: tenantId } = sharingInheritanceContractTenants;
		const { operator, alice } = sharingInheritanceContractSubjects;
		const parent = { type: "folder", id: "parent" };
		const resource = { type: "document", id: "child" };
		const warnings: string[] = [];
		const originalWarn = console.warn;
		console.warn = (message: unknown) => {
			warnings.push(String(message));
		};
		try {
			await fixture.create(tenantId, parent, null);
			await fixture.create(tenantId, resource, parent);
			const tenant = fixture.sharing.forTenant({ tenantId, actor: operator });
			const expiresAt = () => new Date(Date.now() + 60 * 60 * 1_000);
			// A subject-recipient invitation commits on the enrolled route; it is not an
			// email issue, so the post-commit diagnostic stays silent.
			const subjectResult = await tenant.execute({
				kind: "issueInvitation",
				resource,
				recipient: { type: "subject", subject: alice },
				role: "viewer",
				expiresAt: expiresAt(),
				idempotencyKey: "enrolled-subject-issue-1",
			});
			expect(subjectResult).toMatchObject({ ok: true, code: "APPLIED" });
			expect(warnings).toEqual([]);
			// An email recipient is refused by the enrolled writer before any effect:
			// nothing committed, so the missing-fence diagnostic must not fire either.
			const emailResult = await tenant.execute({
				kind: "issueInvitation",
				resource,
				recipient: { type: "email", email: "invitee@example.test" },
				role: "viewer",
				expiresAt: expiresAt(),
				idempotencyKey: "enrolled-email-issue-1",
			});
			expect(emailResult).toEqual({ ok: false, code: "INHERITED_SCOPE_UNSUPPORTED" });
			expect(warnings).toEqual([]);
		} finally {
			console.warn = originalWarn;
			await fixture.close();
		}
	}, 60_000);
});
