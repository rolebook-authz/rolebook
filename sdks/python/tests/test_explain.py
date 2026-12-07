import copy
import io
import json
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.error import URLError

from rolebook import (
    InvalidCursorError,
    ProtocolError,
    SharingClient,
    SharingHTTPError,
    TransportError,
)
from rolebook._validation import SCHEMAS, valid

ROOT = Path(__file__).resolve().parents[3]
WIRE = json.loads((ROOT / "packages/http/tests/fixtures/explain-wire.json").read_text())
PROJECT = {"type": "project", "id": "project_1"}
VIEWER = {"type": "user", "id": "viewer"}
NOT_FOUND = WIRE["fixedBodies"]["NOT_FOUND_OR_DENIED"]["text"].encode()
UNAVAILABLE = WIRE["fixedBodies"]["INSPECTION_UNAVAILABLE"]["text"].encode()


def case_text(case):
    """The response body of a fixture case, built exactly as the TypeScript client tests build it."""
    if "rawBody" in case:
        return case["rawBody"].encode()
    if "body" in case:
        return json.dumps(case["body"], separators=(",", ":")).encode()
    value = copy.deepcopy(WIRE["explained"][case["explained"]])
    for change in case.get("patch", []):
        target = value
        for key in change["path"][:-1]:
            target = target[key]
        target[change["path"][-1]] = change["value"]
    return json.dumps(value, separators=(",", ":")).encode()


class Response(io.BytesIO):
    def __init__(self, raw, status):
        super().__init__(raw)
        self.code = status


class ExplainTests(unittest.TestCase):
    def setUp(self):
        self.patcher = patch("rolebook.client.build_opener")
        self.opener = self.patcher.start().return_value
        self.addCleanup(self.patcher.stop)
        self.client = SharingClient("https://example.test/api", retry_delay=0)

    def answer(self, raw, status):
        self.opener.open.return_value = Response(raw, status)

    def test_every_canonical_wire_case(self):
        self.assertGreater(len(WIRE["cases"]), 40)
        for case in WIRE["cases"]:
            with self.subTest(case["name"]):
                self.answer(case_text(case), case["status"])
                expected = case["expect"]
                if expected["kind"] == "result":
                    want = (
                        WIRE["explained"][expected["explained"]]
                        if "explained" in expected
                        else expected["result"]
                    )
                    self.assertEqual(self.client.explain(PROJECT, "read", subject=VIEWER), want)
                elif expected["status"] == 200:
                    # The Python SDK's existing exception for a 200 that is not the contract.
                    with self.assertRaises(ProtocolError):
                        self.client.explain(PROJECT, "read", subject=VIEWER)
                else:
                    with self.assertRaises(SharingHTTPError) as raised:
                        self.client.explain(PROJECT, "read", subject=VIEWER)
                    self.assertIs(type(raised.exception), SharingHTTPError)
                    self.assertEqual(raised.exception.status, expected["status"])
                    self.assertEqual(raised.exception.code, expected["code"])

    def test_failure_result_is_only_ok_and_code(self):
        self.answer(WIRE["fixedBodies"]["RATE_LIMITED"]["text"].encode(), 429)
        result = self.client.explain(PROJECT, "read")
        self.assertEqual(result, {"ok": False, "code": "RATE_LIMITED"})
        self.assertEqual(list(result), ["ok", "code"])

    def test_request_is_exactly_the_input(self):
        self.answer(NOT_FOUND, 404)
        self.client.explain(PROJECT, "read", subject=VIEWER, field="metadata.title")
        request = self.opener.open.call_args.args[0]
        self.assertEqual(request.full_url, "https://example.test/api/v1/sharing.explain")
        self.assertEqual(request.get_method(), "POST")
        self.assertEqual(
            json.loads(request.data),
            {"resource": PROJECT, "action": "read", "subject": VIEWER, "field": "metadata.title"},
        )
        self.answer(NOT_FOUND, 404)
        self.client.explain(PROJECT, "read")
        self.assertEqual(
            json.loads(self.opener.open.call_args.args[0].data),
            {"resource": PROJECT, "action": "read"},
        )

    def test_invalid_requests_fail_before_transport(self):
        for arguments in [
            ({"type": "project"}, "read", {}),
            (PROJECT, 1, {}),
            (PROJECT, "read", {"subject": {"type": "user", "id": ""}}),
            (PROJECT, "read", {"field": 1}),
            ({"type": "project", "id": "p", "tenantId": "t"}, "read", {}),
        ]:
            with self.subTest(arguments=arguments):
                with self.assertRaises(ValueError):
                    self.client.explain(arguments[0], arguments[1], **arguments[2])
        self.opener.open.assert_not_called()
        self.assertTrue(valid({"resource": PROJECT, "action": "read"}, SCHEMAS["ExplainRequest"]))
        self.assertFalse(
            valid(
                {"resource": PROJECT, "action": "read", "actor": VIEWER}, SCHEMAS["ExplainRequest"]
            )
        )

    def test_never_retried_even_when_retries_are_enabled(self):
        client = SharingClient("https://example.test/api", max_attempts=5, retry_delay=0)
        self.opener.open.side_effect = [Response(UNAVAILABLE, 503), Response(NOT_FOUND, 404)]
        self.assertEqual(
            client.explain(PROJECT, "read"), {"ok": False, "code": "INSPECTION_UNAVAILABLE"}
        )
        self.assertEqual(self.opener.open.call_count, 1)
        self.opener.open.side_effect = [Response(b"bad gateway", 502), Response(NOT_FOUND, 404)]
        with self.assertRaises(SharingHTTPError) as raised:
            client.explain(PROJECT, "read")
        self.assertEqual(
            (raised.exception.status, raised.exception.code), (502, "UNEXPECTED_RESPONSE")
        )
        self.assertEqual(self.opener.open.call_count, 2)
        self.opener.open.side_effect = URLError("network down")
        with self.assertRaises(TransportError):
            client.explain(PROJECT, "read")
        self.assertEqual(self.opener.open.call_count, 3)
        # Other operations keep their configured retries.
        self.opener.open.side_effect = [
            Response(b"{}", 503),
            Response(b'{"allowed":true,"code":"ALLOWED"}', 200),
        ]
        self.assertTrue(client.authorize(PROJECT, "read")["allowed"])
        self.assertEqual(self.opener.open.call_count, 5)

    def test_existing_errors_keep_their_classes(self):
        self.answer(b'{"error":{"code":"INVALID_CURSOR","message":"Invalid cursor"}}', 400)
        with self.assertRaises(InvalidCursorError):
            self.client.explain(PROJECT, "read")
        client = SharingClient("https://example.test/api", max_response_bytes=16)
        self.answer(NOT_FOUND, 404)
        with self.assertRaises(ProtocolError):
            client.explain(PROJECT, "read")

    def test_contract_schemas_are_bundled(self):
        for name in [
            "ExplainRequest",
            "ExplainResult",
            "ExplainInvalidRequest",
            "ExplainNotFoundOrDenied",
            "ExplainRateLimited",
            "ExplainUnavailable",
            "InspectionEnvelope",
            "InspectionConditionNode",
        ]:
            self.assertIn(name, SCHEMAS)
        for sample in WIRE["explained"].values():
            self.assertTrue(valid(sample, SCHEMAS["ExplainResult"]))


if __name__ == "__main__":
    unittest.main()
