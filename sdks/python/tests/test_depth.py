"""Deeply nested responses end in the SDK's documented exceptions, never RecursionError.

The deep shapes follow the recipe in packages/http/tests/fixtures/explain-wire.json under
"deepCases", which the TypeScript client tests build the same way.
"""

import copy
import inspect
import io
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

from rolebook import ProtocolError, SharingClient, SharingHTTPError
from rolebook._validation import (
    MAX_RESPONSE_DEPTH,
    MAX_VALIDATION_CALLS,
    SCHEMAS,
    _valid,
    nesting_within,
    valid,
)

ROOT = Path(__file__).resolve().parents[3]
WIRE = json.loads((ROOT / "packages/http/tests/fixtures/explain-wire.json").read_text())
DEEP = WIRE["deepCases"]
PROJECT = {"type": "project", "id": "project_1"}


def leaf():
    return copy.deepcopy(DEEP["leaf"])


def nested_tree(levels):
    """`levels` logical "not" nodes around one leaf: the recipe of deepCases.logicalWrapper."""
    node = leaf()
    for _ in range(levels):
        wrapper = copy.deepcopy(DEEP["logicalWrapper"])
        wrapper["children"] = [node]
        node = wrapper
    return node


def explained_with_tree(levels):
    """The "denied" sample with trace[0]'s condition tree replaced by `nested_tree(levels)`."""
    value = copy.deepcopy(WIRE["explained"][DEEP["sample"]])
    target = value
    for key in DEEP["treePath"][:-1]:
        target = target[key]
    target[DEEP["treePath"][-1]] = nested_tree(levels)
    return value


def encode(value):
    return json.dumps(value, separators=(",", ":")).encode()


def json_depth(value):
    deepest = 0
    stack = [(value, 1)]
    while stack:
        item, depth = stack.pop()
        if isinstance(item, (dict, list)):
            deepest = max(deepest, depth)
            children = item.values() if isinstance(item, dict) else item
            stack.extend((child, depth + 1) for child in children)
    return deepest


class Response(io.BytesIO):
    def __init__(self, raw, status):
        super().__init__(raw)
        self.code = status


class DepthTests(unittest.TestCase):
    def setUp(self):
        self.patcher = patch("rolebook.client.build_opener")
        self.opener = self.patcher.start().return_value
        self.addCleanup(self.patcher.stop)
        self.client = SharingClient("https://example.test/api")

    def answer(self, raw, status=200):
        self.opener.open.return_value = Response(raw, status)

    def test_hostile_explain_tree_is_a_protocol_error(self):
        raw = encode(explained_with_tree(DEEP["hostileLevels"]))
        # About 29 KB: well inside the response size limit, so only the depth bound refuses it.
        self.assertLess(len(raw), 40_000)
        self.assertGreater(len(raw), 20_000)
        self.answer(raw)
        with self.assertRaises(ProtocolError) as raised:
            self.client.explain(PROJECT, "read")
        self.assertEqual(str(raised.exception), "response nesting exceeds 64 levels")
        self.assertNotIn("logical", str(raised.exception))

    def test_core_maximum_condition_depth_is_accepted(self):
        value = explained_with_tree(DEEP["coreMaximumLevels"])
        self.assertLessEqual(json_depth(value), MAX_RESPONSE_DEPTH)
        self.assertEqual(json_depth(value), DEEP["coreMaximumJsonDepth"])
        self.answer(encode(value))
        self.assertEqual(self.client.explain(PROJECT, "read"), value)

    def test_bound_is_exactly_64_levels_for_every_operation(self):
        for depth, accepted in [(MAX_RESPONSE_DEPTH, True), (MAX_RESPONSE_DEPTH + 1, False)]:
            nested = "[" * (depth - 1) + "]" * (depth - 1)
            body = '{"allowed":true,"code":"ALLOWED","x":' + nested + "}"
            self.assertEqual(json_depth(json.loads(body)), depth)
            self.assertEqual(nesting_within(json.loads(body), MAX_RESPONSE_DEPTH), accepted)
            self.answer(body.encode())
            with self.assertRaises(ProtocolError) as raised:
                self.client.authorize(PROJECT, "read")
            # Within the bound the schema refuses the extra key; beyond it the depth bound does.
            message = (
                "response does not match the Rolebook HTTP contract"
                if accepted
                else "response nesting exceeds 64 levels"
            )
            self.assertEqual(str(raised.exception), message)

    def test_deep_error_bodies_keep_their_status(self):
        for status in [400, 404, 429, 500, 503]:
            with self.subTest(status=status):
                self.answer(encode({"error": nested_tree(DEEP["hostileLevels"])}), status)
                with self.assertRaises(SharingHTTPError) as raised:
                    self.client.explain(PROJECT, "read")
                self.assertEqual(
                    (raised.exception.status, raised.exception.code),
                    (status, "UNEXPECTED_RESPONSE"),
                )

    def test_json_parser_recursion_is_contained(self):
        levels = DEEP["parserLevels"]
        raw = ("[" * levels + "]" * levels).encode()
        self.assertLess(len(raw), 4_194_304)
        self.answer(raw)
        with self.assertRaises(ProtocolError):
            self.client.explain(PROJECT, "read")
        self.answer(raw, 404)
        with self.assertRaises(SharingHTTPError) as raised:
            self.client.explain(PROJECT, "read")
        self.assertEqual(raised.exception.code, "UNEXPECTED_RESPONSE")
        objects = ('{"a":' * levels + "1" + "}" * levels).encode()
        self.answer(objects)
        with self.assertRaises(ProtocolError):
            self.client.authorize(PROJECT, "read")

    def test_validator_itself_cannot_recurse_without_bound(self):
        # A $ref chain that never consumes input, and a deep value checked directly.
        SCHEMAS["_Loop"] = {"$ref": "#/components/schemas/_Loop"}
        self.addCleanup(SCHEMAS.pop, "_Loop")
        self.assertFalse(valid({}, SCHEMAS["_Loop"]))
        tree = nested_tree(DEEP["hostileLevels"])
        self.assertFalse(valid(tree, SCHEMAS["InspectionConditionNode"]))
        self.assertTrue(
            valid(nested_tree(DEEP["coreMaximumLevels"]), SCHEMAS["InspectionConditionNode"])
        )

    def test_call_cap_ends_a_walk_on_its_own(self):
        # The cap alone, without the RecursionError guard around it, ends a non-consuming $ref
        # chain and a deep value.
        SCHEMAS["_Loop"] = {"$ref": "#/components/schemas/_Loop"}
        self.addCleanup(SCHEMAS.pop, "_Loop")
        self.assertFalse(_valid({}, SCHEMAS["_Loop"], 0))
        tree = nested_tree(DEEP["hostileLevels"])
        self.assertFalse(_valid(tree, SCHEMAS["InspectionConditionNode"], 0))
        self.assertEqual(MAX_VALIDATION_CALLS, 256)

    def test_a_nearly_exhausted_stack_is_a_mismatch_not_a_recursion_error(self):
        # Validation started with little stack left: the interpreter's own limit is met inside the
        # walk, before the cap, and valid() reports a mismatch.
        value = explained_with_tree(DEEP["coreMaximumLevels"])
        headroom = 40

        def descend(levels):
            if levels == 0:
                return valid(value, SCHEMAS["ExplainResult"])
            return descend(levels - 1)

        levels = sys.getrecursionlimit() - len(inspect.stack()) - headroom
        self.assertFalse(descend(levels))
        self.assertTrue(valid(value, SCHEMAS["ExplainResult"]))


def nested_list(levels):
    """`levels` lists, each the only item of the one around it, built without recursion."""
    value = []
    for _ in range(levels - 1):
        value = [value]
    return value


class RequestDepthTests(unittest.TestCase):
    """A request nested too deeply is a ValueError before anything is sent, never RecursionError."""

    def setUp(self):
        self.patcher = patch("rolebook.client.build_opener")
        self.opener = self.patcher.start().return_value
        self.addCleanup(self.patcher.stop)
        self.header_calls = 0

        def headers():
            self.header_calls += 1
            return {}

        self.client = SharingClient("https://example.test/api", headers=headers)

    def assert_refused_before_sending(self, call, message):
        with self.assertRaises(ValueError) as raised:
            call()
        self.assertEqual(str(raised.exception), message)
        self.assertFalse(self.opener.open.called)
        self.assertEqual(self.header_calls, 0)

    def test_every_method_refuses_a_deep_request_before_sending(self):
        # Far beyond the interpreter's recursion limit, where json.dumps raises RecursionError.
        deep = nested_list(100_000)
        user = {"type": "user", "id": "alice"}
        calls = {
            "authorize": lambda: self.client.authorize(deep, "read"),
            "permissions": lambda: self.client.permissions(PROJECT | {"id": deep}),
            "describe_access": lambda: self.client.describe_access({"a": deep}),
            "list_accessible": lambda: self.client.list_accessible("project", "read", cursor=deep),
            "audit_history": lambda: self.client.audit_history(deep),
            "execute": lambda: self.client.execute(
                {
                    "kind": "revokeMember",
                    "resource": PROJECT,
                    "subject": deep,
                    "idempotencyKey": "k",
                }
            ),
            "explain": lambda: self.client.explain(PROJECT, "read", subject=(deep,)),
            "grant_role": lambda: self.client.grant_role(PROJECT, user, deep, idempotency_key="k"),
            "change_role": lambda: self.client.change_role(PROJECT, deep, "v", idempotency_key="k"),
            "revoke_member": lambda: self.client.revoke_member(deep, user, idempotency_key="k"),
            "transfer_ownership": lambda: self.client.transfer_ownership(
                PROJECT, deep, idempotency_key="k"
            ),
            "issue_invitation": lambda: self.client.issue_invitation(
                PROJECT, deep, "v", expires_at="2030-01-01T00:00:00Z", idempotency_key="k"
            ),
            "accept_invitation": lambda: self.client.accept_invitation(
                PROJECT, deep, idempotency_key="k"
            ),
            "revoke_invitation": lambda: self.client.revoke_invitation(
                PROJECT, deep, idempotency_key="k"
            ),
        }
        for name, call in calls.items():
            with self.subTest(method=name):
                self.assert_refused_before_sending(call, "request nesting exceeds 64 levels")

    def test_request_bound_is_exactly_64_levels(self):
        # The body object is level 1, so the resource holds the other 63 or 64 levels.
        for levels, message in [
            (63, "request does not match the Rolebook HTTP contract"),
            (64, "request nesting exceeds 64 levels"),
        ]:
            with self.subTest(levels=levels + 1):
                self.assert_refused_before_sending(
                    lambda: self.client.authorize(nested_list(levels), "read"), message
                )
                self.assert_refused_before_sending(
                    lambda: self.client.authorize(tuple(nested_list(levels)), "read"), message
                )


if __name__ == "__main__":
    unittest.main()
