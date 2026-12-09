import json
import os
import unittest
import uuid
from urllib.request import urlopen

from rolebook import (
    AccessListingUnavailableError,
    ProtocolError,
    SharingClient,
    SharingHTTPError,
)

BASE = os.environ.get("ROLEBOOK_TEST_URL")
REF = {"type": "project", "id": "project_2"}
VIEWER = {"type": "user", "id": "viewer"}
INVITEE = {"type": "user", "id": "invitee"}


@unittest.skipUnless(BASE, "run sdks/tests/run.py --language python for real-handler tests")
class IntegrationTests(unittest.TestCase):
    def client(self, name, actor="owner", attempts=1):
        return SharingClient(
            BASE + "/python-" + name,
            headers={"Authorization": "Bearer token-" + actor},
            max_attempts=attempts,
            retry_delay=0,
        )

    def test_all_operations_and_mutation_helpers(self):
        name = uuid.uuid4().hex
        owner = self.client(name)
        self.assertTrue(owner.authorize(REF, "read")["allowed"])
        self.assertTrue(owner.permissions(REF)["ok"])
        self.assertTrue(owner.describe_access(REF)["ok"])
        details = owner.describe_access_details(REF)
        self.assertTrue(details["ok"])
        self.assertEqual(details["access"]["inherited"], [])
        self.assertEqual(
            details["access"]["direct"]["sharingRevision"],
            owner.describe_access(REF)["access"]["sharingRevision"],
        )
        self.assertGreater(len(owner.list_accessible("project", "read")["resources"]), 0)
        self.assertEqual(
            owner.grant_role(REF, VIEWER, "viewer", idempotency_key="grant")["code"], "APPLIED"
        )
        self.assertEqual(
            owner.grant_role(REF, VIEWER, "viewer", idempotency_key="grant")["code"],
            "ALREADY_APPLIED",
        )
        self.assertTrue(
            owner.change_role(REF, VIEWER, "editor", idempotency_key="change", expires_at=None)[
                "ok"
            ]
        )
        self.assertTrue(owner.revoke_member(REF, VIEWER, idempotency_key="revoke")["ok"])
        issued = owner.issue_invitation(
            REF,
            {"type": "subject", "subject": INVITEE},
            "viewer",
            expires_at="2025-01-02T00:00:00.000Z",
            idempotency_key="invite",
        )
        self.assertEqual(issued["code"], "APPLIED")
        recipient = self.client(name, "invitee")
        self.assertTrue(
            recipient.accept_invitation(
                REF, issued["invitation"]["token"], idempotency_key="accept"
            )["ok"]
        )
        self.assertTrue(recipient.authorize(REF, "read")["allowed"])
        other = owner.issue_invitation(
            REF,
            {"type": "subject", "subject": VIEWER},
            "viewer",
            expires_at="2025-01-02T00:00:00.000Z",
            idempotency_key="invite2",
        )
        self.assertTrue(
            owner.revoke_invitation(
                REF, other["invitation"]["id"], idempotency_key="revoke-invite"
            )["ok"]
        )
        self.assertTrue(owner.audit_history(REF)["ok"])
        self.assertTrue(
            owner.transfer_ownership(
                REF, INVITEE, idempotency_key="transfer", former_owner_role="viewer"
            )["ok"]
        )

    def test_conditional_replay_after_revision_changes(self):
        owner = self.client(uuid.uuid4().hex)
        revision = owner.permissions(REF)["permissions"]["sharingRevision"]
        command = {
            "kind": "grantRole",
            "resource": REF,
            "subject": VIEWER,
            "role": "viewer",
            "idempotencyKey": "grant",
        }
        applied = owner.execute_if_unchanged(command, revision)
        self.assertEqual(applied["code"], "APPLIED")
        self.assertNotEqual(applied["sharingRevision"], revision)
        replay = owner.execute_if_unchanged(command, revision)
        self.assertEqual(replay, dict(applied, code="ALREADY_APPLIED"))
        stale = owner.execute_if_unchanged(
            dict(command, idempotencyKey="new", subject=INVITEE), revision
        )
        self.assertEqual(stale, {"ok": False, "code": "SHARING_REVISION_CHANGED"})

    def test_denials_and_http_errors(self):
        name = uuid.uuid4().hex
        self.assertFalse(self.client(name, "outsider").authorize(REF, "read")["allowed"])
        self.assertFalse(
            self.client(name, "outsider").grant_role(
                REF, VIEWER, "viewer", idempotency_key="grant"
            )["ok"]
        )
        with self.assertRaises(SharingHTTPError) as error:
            self.client(name, "invalid").authorize(REF, "read")
        self.assertEqual(error.exception.status, 401)

    def test_explain_against_the_real_handler(self):
        project = {"type": "project", "id": "project_1"}
        name = "inspect-" + uuid.uuid4().hex
        result = self.client(name).explain(project, "read", subject=VIEWER)
        self.assertTrue(result["ok"])
        self.assertEqual(result["code"], "EXPLAINED")
        self.assertEqual(result["explanation"]["target"], VIEWER)
        self.assertEqual(result["explanation"]["decision"]["code"], "ALLOWED")
        hidden = {"ok": False, "code": "NOT_FOUND_OR_DENIED"}
        # A denied inspector, an unavailable target, and a disabled instance answer alike.
        self.assertEqual(self.client(name, "editor").explain(project, "read"), hidden)
        self.assertEqual(
            self.client(name).explain(project, "read", subject={"type": "user", "id": "outsider"}),
            hidden,
        )
        self.assertEqual(self.client(uuid.uuid4().hex).explain(project, "read"), hidden)
        self.assertEqual(
            self.client(name).explain(project, "delete"), {"ok": False, "code": "INVALID_REQUEST"}
        )
        self.assertEqual(
            self.client("inspect-limited-" + uuid.uuid4().hex).explain(project, "read"),
            {"ok": False, "code": "RATE_LIMITED"},
        )
        failing = "inspect-auditfail-" + uuid.uuid4().hex
        self.assertEqual(
            self.client(failing, attempts=3).explain(project, "read"),
            {"ok": False, "code": "INSPECTION_UNAVAILABLE"},
        )
        with self.assertRaises(SharingHTTPError) as large:
            self.client(name).explain(project, "read", field="a" * 9000)
        self.assertEqual((large.exception.status, large.exception.code), (413, "PAYLOAD_TOO_LARGE"))
        with self.assertRaises(SharingHTTPError) as unauthenticated:
            self.client(name, "invalid").explain(project, "read")
        self.assertEqual(unauthenticated.exception.status, 401)
        with urlopen(BASE + "/_stats", timeout=10) as response:
            stats = json.load(response)
        # The 503 was not retried although the client allows three attempts.
        self.assertEqual(stats["python-" + failing]["count"], 1)

    def test_lost_committed_responses(self):
        grant = self.client("lost-grant-" + uuid.uuid4().hex, attempts=3)
        self.assertEqual(
            grant.grant_role(REF, VIEWER, "viewer", idempotency_key="grant")["code"],
            "ALREADY_APPLIED",
        )
        invite = self.client("lost-invite-" + uuid.uuid4().hex, attempts=3)
        result = invite.issue_invitation(
            REF,
            {"type": "subject", "subject": INVITEE},
            "viewer",
            expires_at="2025-01-02T00:00:00.000Z",
            idempotency_key="invite",
        )
        self.assertEqual(result["code"], "ALREADY_APPLIED")
        self.assertNotIn("invitation", result)

    def test_real_handler_listing_unavailability_is_typed(self):
        name = "nopages-" + uuid.uuid4().hex
        with self.assertRaises(AccessListingUnavailableError) as refused:
            self.client(name, attempts=1).list_accessible("project", "read")
        self.assertEqual(refused.exception.status, 503)
        self.assertEqual(refused.exception.code, "ACCESS_LISTING_UNAVAILABLE")
        self.assertEqual(refused.exception.reason, "capability_missing")
        page = self.client("pages-" + uuid.uuid4().hex, attempts=1).list_accessible(
            "project", "read"
        )
        self.assertTrue(page["exhausted"])

    def test_real_transport_rejects_redirect_and_malformed_and_bounds_retries(self):
        names = {
            kind: kind + "-" + uuid.uuid4().hex for kind in ["redirect", "malformed", "unavailable"]
        }
        with self.assertRaises(SharingHTTPError) as redirect:
            self.client(names["redirect"], attempts=3).authorize(REF, "read")
        self.assertEqual(redirect.exception.status, 307)
        with self.assertRaises(ProtocolError):
            self.client(names["malformed"], attempts=3).authorize(REF, "read")
        with self.assertRaises(SharingHTTPError) as unavailable:
            self.client(names["unavailable"], attempts=3).grant_role(
                REF, VIEWER, "viewer", idempotency_key="retry"
            )
        self.assertEqual(unavailable.exception.status, 503)
        with urlopen(BASE + "/_stats", timeout=10) as response:
            stats = json.load(response)
        for kind, expected_count in [("redirect", 1), ("malformed", 1), ("unavailable", 3)]:
            sample = stats["python-" + names[kind]]
            self.assertEqual(sample["count"], expected_count)
            self.assertEqual(len(set(sample["hashes"])), 1)
        self.assertNotIn("redirect-target", stats)
