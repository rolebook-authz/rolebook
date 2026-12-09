import io
import json
import socket
import threading
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
from typing import get_args, get_type_hints
from unittest.mock import MagicMock, patch
from urllib.error import URLError

from rolebook import (
    AccessibleListingError,
    AccessListingUnavailableError,
    AuditUnavailableError,
    HierarchyUnavailableError,
    InvalidCursorError,
    ProtocolError,
    SharingClient,
    SharingHTTPError,
    TransportError,
)
from rolebook._validation import SCHEMAS, valid
from rolebook.types import InheritedAccessMember, MutationDenied

REF = {"type": "project", "id": "p1"}
USER = {"type": "user", "id": "alice"}
APPLIED = {"ok": True, "code": "APPLIED", "sharingRevision": "1"}


class Response(io.BytesIO):
    def __init__(self, value, status=200):
        super().__init__(value if isinstance(value, bytes) else json.dumps(value).encode())
        self.code = status
        self.read_size = None

    def read(self, size=-1):
        self.read_size = size
        return super().read(size)


class ClientTests(unittest.TestCase):
    def setUp(self):
        self.patcher = patch("rolebook.client.build_opener")
        self.build_opener = self.patcher.start()
        self.opener = self.build_opener.return_value
        self.addCleanup(self.patcher.stop)
        self.client = SharingClient("https://example.test/api", retry_delay=0)

    def response(self, value, status=200):
        self.opener.open.return_value = Response(value, status)

    def body(self):
        return json.loads(self.opener.open.call_args.args[0].data)

    def test_narrow_transport_failure_is_never_retried(self):
        client = SharingClient("https://example.test", max_attempts=3, retry_delay=0)
        cases = (
            Path(__file__).resolve().parents[3] / "packages/http/tests/fixtures/delegated-wire.json"
        )
        self.opener.open.side_effect = URLError("response lost")
        with self.assertRaises(TransportError):
            client.delegated_narrow(json.loads(cases.read_text())["narrow"]["request"])
        self.opener.open.assert_called_once()

    def test_delegated_wire(self):
        cases = json.loads(
            (
                Path(__file__).resolve().parents[3]
                / "packages/http/tests/fixtures/delegated-wire.json"
            ).read_text()
        )
        for name, case in cases.items():
            method = getattr(
                self.client,
                "delegated_" + "".join("_" + c.lower() if c.isupper() else c for c in name),
            )
            for status, answer, error in [
                *((200, value, None) for value in case["responses"]),
                (200, dict(case["responses"][0], extra=True), ProtocolError),
                (
                    404,
                    {"error": {"code": "UNKNOWN_OPERATION", "message": "Unknown operation"}},
                    SharingHTTPError,
                ),
                (
                    404,
                    {
                        "error": {
                            "code": "UNKNOWN_OPERATION",
                            "message": "Unknown operation",
                            "extra": 1,
                        }
                    },
                    SharingHTTPError,
                ),
            ]:
                with self.subTest(operation=name, status=status):
                    self.opener.open.reset_mock()
                    self.response(answer, status)
                    if error:
                        with self.assertRaises(error) as caught:
                            method(case["request"])
                        if error is SharingHTTPError:
                            self.assertEqual(
                                caught.exception.code,
                                "UNEXPECTED_RESPONSE"
                                if "extra" in answer["error"]
                                else "UNKNOWN_OPERATION",
                            )
                    else:
                        self.assertEqual(method(case["request"]), answer)
                    self.opener.open.assert_called_once()
                    self.assertEqual(self.body(), case["request"])
                    self.assertTrue(
                        self.opener.open.call_args.args[0].full_url.endswith(
                            "/sharing.delegated." + name
                        )
                    )

    def test_describe_access_details(self):
        at = "2025-01-01T00:00:00.000Z"
        owner = {"subject": USER, "createdAt": at, "createdBy": USER}
        details = {
            "ok": True,
            "code": "DESCRIBED",
            "access": {
                "direct": {
                    "resource": REF,
                    "sharingRevision": "7",
                    "owner": owner,
                    "members": [
                        {"subject": USER, "role": "editor", "createdAt": at, "createdBy": USER},
                        {
                            "subject": USER,
                            "role": "legacy",
                            "roleUnavailable": True,
                            "createdAt": at,
                            "createdBy": USER,
                            "expiresAt": at,
                        },
                    ],
                    "invitations": [
                        {
                            "id": "inv_1",
                            "recipient": {"type": "email", "email": "a@example.test"},
                            "role": "legacy",
                            "roleUnavailable": True,
                            "expiresAt": at,
                            "createdAt": at,
                            "createdBy": USER,
                        }
                    ],
                },
                "inherited": [
                    {
                        "from": {"type": "folder", "id": "folder_1"},
                        "depth": 1,
                        "subject": USER,
                        "role": "viewer",
                    }
                ],
            },
        }
        self.response(details)
        self.assertEqual(self.client.describe_access_details(REF), details)
        self.assertTrue(
            self.opener.open.call_args.args[0].full_url.endswith("/sharing.describeAccessDetails")
        )
        self.assertEqual(self.body(), {"resource": REF})
        # A flat resource has an empty inherited list; a denial is a result, not an error.
        flat = {
            "ok": True,
            "code": "DESCRIBED",
            "access": {
                "direct": {
                    "resource": REF,
                    "sharingRevision": "7",
                    "owner": owner,
                    "members": [],
                },
                "inherited": [],
            },
        }
        self.response(flat)
        self.assertEqual(self.client.describe_access_details(REF), flat)
        self.response({"ok": False, "code": "NOT_FOUND_OR_DENIED"})
        self.assertEqual(
            self.client.describe_access_details(REF),
            {"ok": False, "code": "NOT_FOUND_OR_DENIED"},
        )
        # The flag is closed: `roleUnavailable: false` is not a valid details row, and a direct
        # flag is never valid on the older operation's payload.
        dirty = json.loads(json.dumps(details))
        dirty["access"]["direct"]["members"][0]["roleUnavailable"] = False
        self.response(dirty)
        with self.assertRaises(ProtocolError):
            self.client.describe_access_details(REF)
        legacy = {
            "ok": True,
            "code": "DESCRIBED",
            "access": {
                "resource": REF,
                "sharingRevision": "7",
                "owner": owner,
                "members": [
                    {
                        "subject": USER,
                        "role": "legacy",
                        "roleUnavailable": True,
                        "createdAt": at,
                        "createdBy": USER,
                    }
                ],
            },
        }
        self.response(legacy)
        with self.assertRaises(ProtocolError):
            self.client.describe_access(REF)
        # An older server's 404 is the typed UNKNOWN_OPERATION error.
        self.response({"error": {"code": "UNKNOWN_OPERATION", "message": "Unknown operation"}}, 404)
        with self.assertRaises(SharingHTTPError) as caught:
            self.client.describe_access_details(REF)
        self.assertEqual(caught.exception.code, "UNKNOWN_OPERATION")

    def test_no_retry_by_default_and_transport_uncertainty(self):
        self.opener.open.side_effect = URLError("secret data must not escape")
        with self.assertRaises(TransportError) as error:
            self.client.authorize(REF, "read")
        self.assertNotIn("secret", str(error.exception))
        self.assertIsInstance(error.exception.cause, URLError)
        self.assertEqual(self.opener.open.call_count, 1)

    def test_retry_captures_payload_and_auth_once(self):
        source = dict(USER)
        calls = []

        def headers():
            calls.append(1)
            source["id"] = "changed"
            return {"Authorization": "Bearer test", "content-type": "wrong"}

        client = SharingClient(
            "https://example.test/api/", headers=headers, max_attempts=3, retry_delay=0
        )
        self.opener.open.side_effect = [
            Response({}, 502),
            Response({"ok": True, "code": "ALREADY_APPLIED", "sharingRevision": "1"}),
        ]
        result = client.grant_role(REF, source, "viewer", idempotency_key="saved")
        self.assertEqual(result["code"], "ALREADY_APPLIED")
        requests = [call.args[0] for call in self.opener.open.call_args_list]
        self.assertEqual(requests[0].data, requests[1].data)
        self.assertEqual(json.loads(requests[0].data)["command"]["subject"]["id"], "alice")
        self.assertEqual(requests[0].get_header("Authorization"), "Bearer test")
        self.assertEqual(requests[0].get_header("Content-type"), "application/json")
        self.assertEqual(calls, [1])

    def test_conditional_command_contract(self):
        client = SharingClient("https://example.test", max_attempts=3, retry_delay=0)
        command = {"kind": "revokeMember", "resource": REF, "subject": USER, "idempotencyKey": "k"}
        for revision in ["", "1" * 129, "😀" * 65, "\ud800", None, 1]:
            with self.subTest(revision=revision), self.assertRaises(ValueError):
                client.execute_if_unchanged(command, revision)
        self.opener.open.assert_not_called()
        for revision, result in [
            ("0", APPLIED),
            ("12", dict(APPLIED, code="ALREADY_APPLIED")),
            ("r1", {"ok": False, "code": "SHARING_REVISION_CHANGED"}),
            ("rev-abc_1", APPLIED),
            ("0042", APPLIED),
            ("😀" * 64, APPLIED),
        ]:
            self.opener.open.reset_mock()
            self.response(result)
            self.assertEqual(client.execute_if_unchanged(command, revision), result)
            self.opener.open.assert_called_once()
            self.assertEqual(self.body(), {"command": command, "expectedSharingRevision": revision})
            request = self.opener.open.call_args.args[0]
            self.assertTrue(request.full_url.endswith("/v1/sharing.executeIfUnchanged"))
        self.response(dict(APPLIED, invitation={"id": "i", "token": "secret"}))
        with self.assertRaises(ProtocolError):
            client.execute_if_unchanged(command, "r1")
        self.opener.open.reset_mock()
        self.response({"error": {"code": "UNKNOWN_OPERATION", "message": "Unavailable"}}, 404)
        with self.assertRaises(SharingHTTPError) as raised:
            client.execute_if_unchanged(command, "12")
        self.assertEqual(
            (raised.exception.status, raised.exception.code), (404, "UNKNOWN_OPERATION")
        )
        self.opener.open.assert_called_once()

    def test_domain_denials_never_retry(self):
        self.client = SharingClient("https://example.test", max_attempts=3, retry_delay=0)
        self.response({"allowed": False, "code": "FORBIDDEN"})
        self.assertFalse(self.client.authorize(REF, "read")["allowed"])
        self.assertEqual(self.opener.open.call_count, 1)

    def test_malformed_allow_fails_closed(self):
        values = [
            b'{"allowed":true,"allowed":false,"code":"ALLOWED"}',
            {"allowed": 1, "code": "ALLOWED"},
            {"allowed": True},
            {"allowed": True, "code": "FORBIDDEN"},
            None,
            [],
            b"NaN",
        ]
        for value in values:
            with self.subTest(value=value):
                self.response(value)
                with self.assertRaises(ProtocolError):
                    self.client.authorize(REF, "read")

    def test_http_errors_typed_and_no_body_in_default_logs(self):
        self.response({"error": {"code": "UNAUTHENTICATED", "message": "secret"}}, 401)
        with self.assertRaises(SharingHTTPError) as raised:
            self.client.authorize(REF, "read")
        self.assertEqual(raised.exception.status, 401)
        self.assertEqual(raised.exception.message, "secret")
        self.assertNotIn("secret", str(raised.exception))
        self.response({"error": {"code": "INVALID_CURSOR", "message": "bad"}}, 400)
        with self.assertRaises(InvalidCursorError):
            self.client.list_accessible("project", "read", cursor="bad")
        self.response({"error": {"code": "TOO_MANY_ASSIGNMENTS", "message": "bad"}}, 400)
        with self.assertRaises(AccessibleListingError):
            self.client.list_accessible("project", "read")

    def test_listing_unavailability_is_typed_and_malformed_envelopes_stay_closed(self):
        self.response(
            {
                "error": {
                    "code": "ACCESS_LISTING_UNAVAILABLE",
                    "message": "Access listing unavailable",
                    "reason": "changed",
                }
            },
            503,
        )
        with self.assertRaises(AccessListingUnavailableError) as raised:
            self.client.list_accessible("project", "read")
        self.assertEqual(raised.exception.status, 503)
        self.assertEqual(raised.exception.code, "ACCESS_LISTING_UNAVAILABLE")
        self.assertEqual(raised.exception.reason, "changed")
        for body in (
            {"error": {"code": "ACCESS_LISTING_UNAVAILABLE", "message": "x"}},
            {"error": {"code": "ACCESS_LISTING_UNAVAILABLE", "message": "x", "reason": "later"}},
            {"error": {"code": "INTERNAL", "message": "x", "reason": "changed"}},
        ):
            self.response(body, 503)
            with self.assertRaises(SharingHTTPError) as malformed:
                self.client.list_accessible("project", "read")
            self.assertNotIsInstance(malformed.exception, AccessListingUnavailableError)
            self.assertEqual(malformed.exception.code, "UNEXPECTED_RESPONSE")

    def test_strict_audit_failure(self):
        self.response(
            {"error": {"code": "AUDIT_UNAVAILABLE", "message": "Decision audit unavailable"}}, 503
        )
        with self.assertRaises(AuditUnavailableError) as raised:
            self.client.authorize(REF, "read")
        self.assertEqual(raised.exception.status, 503)

    def test_hierarchy_unavailability_is_typed_on_every_operation(self):
        hierarchy = {
            "error": {
                "code": "HIERARCHY_UNAVAILABLE",
                "message": "Hierarchy unavailable",
                "reason": "quarantined",
            }
        }
        calls = [
            ("authorize", lambda: self.client.authorize(REF, "read")),
            ("list_accessible", lambda: self.client.list_accessible("project", "read")),
            (
                "grant_role",
                lambda: self.client.grant_role(REF, USER, "viewer", idempotency_key="k"),
            ),
        ]
        for name, call in calls:
            with self.subTest(operation=name):
                self.response(hierarchy, 503)
                with self.assertRaises(HierarchyUnavailableError) as raised:
                    call()
                self.assertEqual(raised.exception.status, 503)
                self.assertEqual(raised.exception.code, "HIERARCHY_UNAVAILABLE")
                self.assertEqual(raised.exception.reason, "quarantined")
                self.assertEqual(raised.exception.message, "Hierarchy unavailable")
                self.assertNotIn("Hierarchy unavailable", str(raised.exception))
                self.assertNotIsInstance(raised.exception, AccessListingUnavailableError)

    def test_hierarchy_unavailability_keeps_the_existing_retry(self):
        client = SharingClient("https://example.test", max_attempts=2, retry_delay=0)
        self.opener.open.side_effect = [
            Response(
                {
                    "error": {
                        "code": "HIERARCHY_UNAVAILABLE",
                        "message": "x",
                        "reason": "budget_exhausted",
                    }
                },
                503,
            ),
            Response({"allowed": True, "code": "ALLOWED"}),
        ]
        self.assertTrue(client.authorize(REF, "read")["allowed"])
        self.assertEqual(self.opener.open.call_count, 2)

    def test_malformed_hierarchy_envelopes_stay_closed(self):
        cases = [
            ({"error": {"code": "HIERARCHY_UNAVAILABLE", "message": "x"}}, 503),
            (
                {"error": {"code": "HIERARCHY_UNAVAILABLE", "message": "x", "reason": "later"}},
                503,
            ),
            (
                {"error": {"code": "HIERARCHY_UNAVAILABLE", "message": "x", "reason": "changed"}},
                503,
            ),
            ({"error": {"code": "INTERNAL", "message": "x", "reason": "quarantined"}}, 503),
            (
                {
                    "error": {
                        "code": "HIERARCHY_UNAVAILABLE",
                        "message": "x",
                        "reason": "quarantined",
                        "issues": [],
                    }
                },
                503,
            ),
            (
                {
                    "error": {
                        "code": "HIERARCHY_UNAVAILABLE",
                        "message": "x",
                        "reason": "quarantined",
                    },
                    "extra": True,
                },
                503,
            ),
            (
                {"error": {"code": "HIERARCHY_UNAVAILABLE", "message": "x", "reason": "corrupt"}},
                500,
            ),
            (
                {"error": {"code": "HIERARCHY_UNAVAILABLE", "message": "x", "reason": "corrupt"}},
                400,
            ),
        ]
        for body, status in cases:
            for name, call in (
                ("authorize", lambda: self.client.authorize(REF, "read")),
                (
                    "grant_role",
                    lambda: self.client.grant_role(REF, USER, "viewer", idempotency_key="k"),
                ),
            ):
                with self.subTest(body=body, status=status, operation=name):
                    self.response(body, status)
                    with self.assertRaises(SharingHTTPError) as malformed:
                        call()
                    self.assertNotIsInstance(malformed.exception, HierarchyUnavailableError)
                    self.assertEqual(malformed.exception.code, "UNEXPECTED_RESPONSE")
                    self.assertEqual(malformed.exception.status, status)

    def test_inherited_member_required_keys_match_the_wire_schema(self):
        access = SCHEMAS["DescribeInheritedAccessResult"]["oneOf"][0]["properties"]["access"]
        row = access["properties"]["inherited"]["items"]
        self.assertEqual(InheritedAccessMember.__required_keys__, set(row["required"]))
        self.assertEqual(
            InheritedAccessMember.__optional_keys__, set(row["properties"]) - set(row["required"])
        )

    def test_hierarchy_domain_refusals_are_results_not_errors(self):
        canonical = SCHEMAS["ExecuteResult"]["oneOf"][2]["properties"]["code"]["enum"]
        self.assertEqual(
            set(get_args(get_type_hints(MutationDenied)["code"])),
            set(canonical),
        )
        for code in (
            "GOVERNANCE_REQUIRED",
            "HIERARCHY_UNAVAILABLE",
            "DELEGATION_UNAVAILABLE",
            "INHERITED_SCOPE_UNSUPPORTED",
            "POLICY_GENERATION_CHANGED",
            "TENANT_ROLES_CHANGED",
            "POLICY_UNAVAILABLE",
            "SHARING_REVISION_CHANGED",
        ):
            with self.subTest(code=code):
                self.assertIn(code, canonical)
                self.response({"ok": False, "code": code})
                result = self.client.grant_role(REF, USER, "viewer", idempotency_key="k")
                self.assertEqual(result, {"ok": False, "code": code})
        self.response({"ok": False, "code": "HIERARCHY_UNAVAILABLE", "reason": "quarantined"})
        with self.assertRaises(ProtocolError):
            self.client.grant_role(REF, USER, "viewer", idempotency_key="k")
        self.response({"ok": False, "code": "SOMETHING_ELSE"})
        with self.assertRaises(ProtocolError):
            self.client.grant_role(REF, USER, "viewer", idempotency_key="k")

    def test_non_json_error_retains_http_status(self):
        self.response(b"<html>gateway</html>", 503)
        with self.assertRaises(SharingHTTPError) as error:
            self.client.authorize(REF, "read")
        self.assertEqual(error.exception.status, 503)
        self.assertEqual(error.exception.code, "UNEXPECTED_RESPONSE")

    def test_response_bound(self):
        client = SharingClient("https://example.test", max_response_bytes=10)
        self.response(b"x" * 100)
        with self.assertRaises(ProtocolError):
            client.authorize(REF, "read")
        self.assertEqual(self.opener.open.return_value.read_size, 11)

    def test_opener_is_built_once_per_client(self):
        self.build_opener.reset_mock()
        client = SharingClient("https://example.test", retry_delay=0)
        for _ in range(3):
            self.response({"allowed": True, "code": "ALLOWED"})
            client.authorize(REF, "read")
        self.assertEqual(self.build_opener.call_count, 1)
        self.assertEqual(self.opener.open.call_count, 3)

    def test_total_timeout_bounds_retries_and_backoff(self):
        def slow_failure(*args, **kwargs):
            time.sleep(0.15)
            raise URLError("offline")

        self.opener.open.side_effect = slow_failure
        client = SharingClient(
            "https://example.test", max_attempts=5, retry_delay=0, total_timeout=0.35
        )
        started = time.monotonic()
        with self.assertRaises(TransportError):
            client.authorize(REF, "read")
        self.assertLess(time.monotonic() - started, 0.6)
        self.assertLessEqual(self.opener.open.call_count, 3)
        # Backoff that would end past the deadline is not slept.
        self.opener.open.reset_mock()
        self.opener.open.side_effect = URLError("offline")
        client = SharingClient(
            "https://example.test", max_attempts=3, retry_delay=5, total_timeout=0.2
        )
        started = time.monotonic()
        with self.assertRaises(TransportError):
            client.authorize(REF, "read")
        self.assertLess(time.monotonic() - started, 0.5)
        self.assertEqual(self.opener.open.call_count, 1)

    def test_default_response_bound_matches_other_sdks(self):
        # Go and Rust default to 4 MiB; the SDKs share one documented default.
        self.response({"allowed": True, "code": "ALLOWED"})
        self.client.authorize(REF, "read")
        self.assertEqual(self.opener.open.return_value.read_size, 4 * 1024 * 1024 + 1)

    def test_missing_key_rejected_before_network(self):
        for key in [None, "", "x" * 129, "😀" * 65]:
            with self.assertRaises(ValueError):
                self.client.execute(
                    {
                        "kind": "revokeMember",
                        "resource": REF,
                        "subject": USER,
                        "idempotencyKey": key,
                    }
                )
        self.opener.open.assert_not_called()

    def test_omitted_clear_and_aware_date(self):
        for kwargs, expected in [
            ({}, "absent"),
            ({"expires_at": None}, None),
            ({"expires_at": datetime(2025, 1, 2, tzinfo=timezone.utc)}, "2025-01-02T00:00:00.000Z"),
        ]:
            self.response(APPLIED)
            self.client.change_role(REF, USER, "viewer", idempotency_key="key", **kwargs)
            self.assertEqual(self.body()["command"].get("expiresAt", "absent"), expected)
        with self.assertRaises(ValueError):
            self.client.grant_role(
                REF, USER, "viewer", idempotency_key="key", expires_at=datetime(2025, 1, 2)
            )

    def test_mutation_helpers_and_replay_token_contract(self):
        calls = [
            (lambda: self.client.revoke_member(REF, USER, idempotency_key="key"), "revokeMember"),
            (
                lambda: self.client.transfer_ownership(
                    REF, USER, idempotency_key="key", former_owner_role="viewer"
                ),
                "transferOwnership",
            ),
            (
                lambda: self.client.accept_invitation(REF, "secret", idempotency_key="key"),
                "acceptInvitation",
            ),
            (
                lambda: self.client.revoke_invitation(REF, "invite1", idempotency_key="key"),
                "revokeInvitation",
            ),
        ]
        for invoke, kind in calls:
            self.response(APPLIED)
            invoke()
            self.assertEqual(self.body()["command"]["kind"], kind)
        self.response(APPLIED)
        with self.assertRaises(ProtocolError):
            self.client.issue_invitation(
                REF,
                {"type": "subject", "subject": USER},
                "viewer",
                expires_at="2025-01-02T00:00:00.000Z",
                idempotency_key="key",
            )
        self.response(
            {
                "ok": True,
                "code": "ALREADY_APPLIED",
                "sharingRevision": "1",
                "invitation": {"id": "i", "token": "secret"},
            }
        )
        with self.assertRaises(ProtocolError):
            self.client.accept_invitation(REF, "secret", idempotency_key="key")

    def test_nested_permissions_boolean_validation(self):
        self.response(
            {
                "ok": True,
                "code": "EVALUATED",
                "permissions": {
                    "resource": REF,
                    "sharingRevision": "1",
                    "allowed": {"read": "false"},
                    "decisions": {"read": {"allowed": False}},
                },
            }
        )
        with self.assertRaises(ProtocolError):
            self.client.permissions(REF)

    def test_configuration_validation(self):
        for url in [
            "/relative",
            "https://user:password@example.test",
            "https://example.test?q=1",
            "https://example.test#fragment",
            "ftp://example.test",
        ]:
            with self.assertRaises(ValueError):
                SharingClient(url)
        for kwargs in [
            {"max_attempts": 0},
            {"max_attempts": True},
            {"timeout": float("nan")},
            {"timeout": 0},
            {"retry_delay": -1},
            {"max_response_bytes": 0},
            {"total_timeout": 0},
            {"total_timeout": True},
            {"total_timeout": float("inf")},
        ]:
            with self.assertRaises(ValueError):
                SharingClient("https://example.test", **kwargs)

    def test_no_redirect_handler(self):
        from rolebook.client import _NoRedirect

        self.assertIsNone(
            _NoRedirect().redirect_request(None, None, 307, "", {}, "https://other.test")
        )

    def test_timestamp_string_precision_matches_server(self):
        for fraction in ["", ".1", ".12", ".123"]:
            self.response(APPLIED)
            timestamp = "2025-01-02T00:00:00" + fraction + "Z"
            self.client.grant_role(
                REF, USER, "viewer", idempotency_key="date", expires_at=timestamp
            )
            self.assertEqual(self.body()["command"]["expiresAt"], timestamp)
        self.opener.open.reset_mock()
        for fraction in [".1234", ".123456", "."]:
            with self.assertRaises(ValueError):
                self.client.grant_role(
                    REF,
                    USER,
                    "viewer",
                    idempotency_key="date",
                    expires_at="2025-01-02T00:00:00" + fraction + "Z",
                )
        self.opener.open.assert_not_called()
        self.response(APPLIED)
        self.client.grant_role(
            REF,
            USER,
            "viewer",
            idempotency_key="date",
            expires_at=datetime(2025, 1, 2, microsecond=123456, tzinfo=timezone.utc),
        )
        self.assertEqual(self.body()["command"]["expiresAt"], "2025-01-02T00:00:00.123Z")

    def test_string_bounds_use_utf16_units(self):
        schema = {"type": "string", "minLength": 2, "maxLength": 128}
        self.assertTrue(valid("😀", schema))
        self.assertTrue(valid("😀" * 64, schema))
        self.assertFalse(valid("😀" * 65, schema))
        with self.assertRaises(ValueError):
            self.client.authorize({"type": "project", "id": "😀" * 65}, "read")
        with self.assertRaises(ValueError):
            self.client.grant_role(REF, USER, "😀" * 65, idempotency_key="key")
        with self.assertRaises(ValueError):
            self.client.accept_invitation(REF, "😀" * 257, idempotency_key="key")
        self.opener.open.assert_not_called()

    def test_lone_surrogates_fail_before_transport(self):
        for invalid in ["\ud800", "\udfff", "value\ud800tail"]:
            self.assertFalse(valid(invalid, {"type": "string"}))
            with self.assertRaises(ValueError):
                self.client.authorize({"type": "project", "id": invalid}, "read")
        self.opener.open.assert_not_called()

    def test_bundled_contract_is_current(self):
        root = Path(__file__).resolve().parents[3]
        schema = json.loads((root / "packages/http/openapi.json").read_text())["components"][
            "schemas"
        ]
        self.assertEqual(SCHEMAS, schema)


ALLOW_BODY = b'{"allowed":true,"code":"ALLOWED"}'


class DripServer:
    """Loopback server that answers each connection by sending `chunks` with a delay between them."""

    def __init__(self, chunks, delay):
        self.chunks = chunks
        self.delay = delay
        self.connections = 0
        self.stopped = threading.Event()
        self.listener = socket.create_server(("127.0.0.1", 0))
        self.listener.settimeout(0.05)
        self.url = "http://127.0.0.1:%d" % self.listener.getsockname()[1]
        self.thread = threading.Thread(target=self.serve, daemon=True)
        self.thread.start()

    def serve(self):
        while not self.stopped.is_set():
            try:
                connection, _ = self.listener.accept()
            except socket.timeout:
                continue
            except OSError:
                return
            connection.settimeout(5)
            self.connections += 1
            with connection:
                try:
                    connection.recv(65536)
                    for chunk in self.chunks:
                        if self.stopped.is_set():
                            break
                        connection.sendall(chunk)
                        time.sleep(self.delay)
                except OSError:
                    pass

    def close(self):
        self.stopped.set()
        self.thread.join(5)
        self.listener.close()


class DeadlineTests(unittest.TestCase):
    """A slow upstream cannot hold a caller past the configured timeout, and never allows."""

    def run_drip(self, chunks, delay, **options):
        server = DripServer(chunks, delay)
        self.addCleanup(server.close)
        client = SharingClient(server.url, retry_delay=0, **options)
        started = time.monotonic()
        with self.assertRaises(TransportError) as raised:
            client.authorize(REF, "read")
        return time.monotonic() - started, raised.exception, server

    def test_slow_body_drip_hits_attempt_deadline(self):
        head = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
        head += b"Content-Length: %d\r\n\r\n" % len(ALLOW_BODY)
        chunks = [head] + [ALLOW_BODY[i : i + 1] for i in range(len(ALLOW_BODY))]
        elapsed, error, _ = self.run_drip(chunks, 0.05, timeout=0.3)
        self.assertLess(elapsed, 1.0)
        self.assertIsInstance(error.cause, TimeoutError)

    def test_deadline_never_returns_a_partial_body(self):
        # Once the deadline has fired, the result is a TransportError even if the aborted
        # attempt then finishes quickly with whatever bytes it had read.
        from rolebook.client import _Request

        client = SharingClient("http://127.0.0.1:9", timeout=0.2)
        client._opener = MagicMock()
        client._opener.open.return_value = Response(b'{"allowed":tr')

        class Finishing:
            """Alive when the deadline is checked, then finishes with a partial body."""

            def __init__(self, target, **kwargs):
                self.target = target
                self.finished = False

            def start(self):
                pass

            def join(self, timeout=None):
                pass

            def is_alive(self):
                if self.finished:
                    return False
                self.finished = True
                self.target()
                return True

        with patch("rolebook.client.threading.Thread", Finishing):
            with self.assertRaises(TimeoutError):
                client._exchange(_Request("http://127.0.0.1:9/v1/x", data=b"{}"), 0.2)

    def test_body_shorter_than_content_length_is_a_transport_error(self):
        head = b"HTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n" % (len(ALLOW_BODY) + 20)
        _, error, _ = self.run_drip([head + ALLOW_BODY], 0, timeout=2)
        self.assertIsNotNone(error.cause)

    def test_slow_header_drip_hits_attempt_deadline(self):
        head = b"HTTP/1.1 200 OK\r\nX-Slow: " + b"a" * 40 + b"\r\n\r\n"
        chunks = [head[i : i + 1] for i in range(len(head))] + [ALLOW_BODY]
        elapsed, _, _ = self.run_drip(chunks, 0.05, timeout=0.3)
        self.assertLess(elapsed, 1.0)

    def test_total_timeout_spans_attempts(self):
        head = b"HTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n" % len(ALLOW_BODY)
        chunks = [head] + [ALLOW_BODY[i : i + 1] for i in range(len(ALLOW_BODY))]
        elapsed, _, server = self.run_drip(
            chunks, 0.05, timeout=0.25, max_attempts=5, total_timeout=0.6
        )
        self.assertLess(elapsed, 1.1)
        self.assertLessEqual(server.connections, 3)

    def test_fast_response_within_deadline_still_succeeds(self):
        head = b"HTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n" % len(ALLOW_BODY)
        server = DripServer([head + ALLOW_BODY], 0)
        self.addCleanup(server.close)
        client = SharingClient(server.url, timeout=2, total_timeout=3)
        self.assertEqual(client.authorize(REF, "read"), {"allowed": True, "code": "ALLOWED"})


class DelegatedDataTests(unittest.TestCase):
    def test_delegated_wildcards_require_json_data(self):
        from rolebook._validation import valid

        for value in ["\ud800", {"\udfff": True}, [float("nan")], object(), {1: "x"}]:
            assert not valid(value, {})
        assert valid({"text": ["😀", None, True, 2.5]}, {})


if __name__ == "__main__":
    unittest.main()
