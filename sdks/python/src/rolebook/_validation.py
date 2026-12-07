"""Validate the bounded subset of JSON Schema used by the committed wire contract."""

import json
import math
import re
from datetime import datetime
from importlib.resources import files
from typing import Any, Dict

SCHEMAS = json.loads(files("rolebook").joinpath("_schemas.json").read_text())

# The deepest nesting of arrays and objects a response may have, the top-level value counting as
# one. It is the limit of @rolebook/http's parseStrictJson and of the Go and Rust SDKs, and the
# server's own copy of an inspection result stops at the same depth, so no response the server
# sends is deeper. Core's deepest condition tree is JSON depth 40 in an explanation.
MAX_RESPONSE_DEPTH = 64

# The deepest nesting of arrays and objects a request may have, counted the same way. The deepest
# valid request nests 4 levels; the bound is checked before json.dumps, which recurses.
MAX_REQUEST_DEPTH = 64

# How deeply one validation may nest its calls. The deepest valid response, a condition tree that
# fills all of MAX_RESPONSE_DEPTH, needs 130 (Core's deepest tree needs 82). The cap only stops a
# walk that would not end, such as a $ref chain that never consumes input, and keeps the walk well
# inside CPython's default recursion limit of 1000.
MAX_VALIDATION_CALLS = 256


def nesting_within(value: Any, limit: int) -> bool:
    """True when no array or object in `value` is nested deeper than `limit` levels.

    Iterative, so a value of any depth is measured without recursion. A tuple counts as an array,
    as json.dumps encodes it as one.
    """
    stack = [(value, 1)]
    while stack:
        item, depth = stack.pop()
        if isinstance(item, (dict, list, tuple)):
            if depth > limit:
                return False
            children = item.values() if isinstance(item, dict) else item
            stack.extend((child, depth + 1) for child in children)
    return True


def valid(value: Any, schema: Dict[str, Any]) -> bool:
    """True when `value` matches `schema`. Never raises RecursionError: a walk deeper than
    MAX_VALIDATION_CALLS, or one that meets the interpreter's own limit, is a mismatch."""
    try:
        return _valid(value, schema, 0)
    except RecursionError:
        return False


def _valid(value: Any, schema: Dict[str, Any], depth: int) -> bool:
    if depth > MAX_VALIDATION_CALLS:
        return False
    if not schema:
        if isinstance(value, dict):
            return all(
                _valid(k, {"type": "string"}, depth + 1) and _valid(v, {}, depth + 1)
                for k, v in value.items()
            )
        if isinstance(value, list):
            return all(_valid(v, {}, depth + 1) for v in value)
        if isinstance(value, str):
            return _valid(value, {"type": "string"}, depth + 1)
        return (
            value is None
            or type(value) in (bool, int)
            or (type(value) is float and math.isfinite(value))
        )
    if "$ref" in schema:
        return _valid(value, SCHEMAS[schema["$ref"].split("/")[-1]], depth + 1)
    if "oneOf" in schema:
        return sum(_valid(value, variant, depth + 1) for variant in schema["oneOf"]) == 1
    if "const" in schema and (type(value) is not type(schema["const"]) or value != schema["const"]):
        return False
    if "enum" in schema and not any(type(value) is type(v) and value == v for v in schema["enum"]):
        return False
    kind = schema.get("type")
    if kind == "object":
        if not isinstance(value, dict) or any(
            key not in value for key in schema.get("required", [])
        ):
            return False
        if len(value) < schema.get("minProperties", 0):
            return False
        properties = schema.get("properties", {})
        extra = schema.get("additionalProperties", True)
        for key, child in value.items():
            if key in properties:
                if not _valid(child, properties[key], depth + 1):
                    return False
            elif extra is False or (
                isinstance(extra, dict) and not _valid(child, extra, depth + 1)
            ):
                return False
    elif kind == "array":
        return (
            isinstance(value, list)
            and schema.get("minItems", 0) <= len(value) <= schema.get("maxItems", math.inf)
            and all(_valid(item, schema["items"], depth + 1) for item in value)
        )
    elif kind == "string":
        if not isinstance(value, str):
            return False
        try:
            # The TypeScript server measures strings in UTF-16 code units.
            length = len(value.encode("utf-16-le")) // 2
        except UnicodeEncodeError:
            return False
        if not schema.get("minLength", 0) <= length <= schema.get("maxLength", math.inf):
            return False
        if schema.get("format") == "date-time":
            if not re.fullmatch(
                r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})", value
            ):
                return False
            try:
                # Python 3.9/3.10 require three or six fractional digits.
                normalized = re.sub(
                    r"\.(\d{1,3})(?=Z|[+-])", lambda m: "." + m[1].ljust(3, "0"), value
                )
                date = datetime.fromisoformat(normalized.replace("Z", "+00:00"))
                if date.tzinfo is None or "T" not in value:
                    return False
            except ValueError:
                return False
    elif kind == "boolean":
        return type(value) is bool
    elif kind == "integer":
        return type(value) is int and schema.get("minimum", -math.inf) <= value <= schema.get(
            "maximum", math.inf
        )
    elif kind == "null":
        return value is None
    return True


def strict_pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON key")
        result[key] = value
    return result


def invalid_constant(value):
    raise ValueError("non-finite JSON number")
