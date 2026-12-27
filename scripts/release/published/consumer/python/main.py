"""Sends the contract checks with the installed Python client and prints each typed result."""

import sys

from rolebook import (
    DecisionAllowed,
    DecisionClient,
    DecisionDenied,
    DecisionRefused,
    DecisionUnavailable,
    enforce,
)


def describe(outcome):
    if isinstance(outcome, DecisionAllowed):
        return f"allowed {outcome.code} {outcome.request_id}"
    if isinstance(outcome, DecisionDenied):
        return f"denied {outcome.code} {outcome.request_id}"
    if isinstance(outcome, DecisionUnavailable):
        # A timeout, redirect or dropped connection has another cause.
        protocol = outcome.cause.startswith("protocol violation:")
        return "unavailable protocol" if protocol else "unavailable other"
    return "unexpected"


def enforced(outcome):
    try:
        returned = enforce(outcome)
    except DecisionRefused as refused:
        return "refuse" if refused.outcome is outcome else "unexpected"
    return "permit" if returned is outcome else "unexpected"


url, token, count, scope, *check = sys.argv[1:]
subject_type, subject_id, resource_type, resource_id, action = check
client = DecisionClient(url, token=token, timeout=10)
for _ in range(int(count)):
    result = client.check(
        scope,
        {"type": subject_type, "id": subject_id},
        {"type": resource_type, "id": resource_id},
        action,
    )
    print(describe(result), enforced(result))
