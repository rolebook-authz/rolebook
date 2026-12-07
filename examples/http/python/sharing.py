"""Python SDK example. See docs/HTTP_API_EXAMPLES.md for setup."""

import argparse
import json
import os
import sys

from rolebook import RolebookError, SharingClient


def required(name):
    value = os.environ.get(name)
    if not value:
        raise ValueError("Set " + name)
    return value


def client():
    return SharingClient(
        required("ROLEBOOK_BASE_URL"),
        headers={"Authorization": "Bearer " + required("ROLEBOOK_TOKEN")},
        timeout=10,
        max_attempts=3,  # Explicit opt-in; the SDK defaults to one attempt.
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=["check", "grant", "invite", "accept"])
    args = parser.parse_args()
    resource = {
        "type": os.environ.get("ROLEBOOK_RESOURCE_TYPE", "project"),
        "id": required("ROLEBOOK_RESOURCE_ID"),
    }

    sharing = client()
    if args.operation == "check":
        result = sharing.authorize(resource, os.environ.get("ROLEBOOK_ACTION", "read"))
        print(json.dumps(result))
        # HTTP 200 alone never authorizes the application operation.
        return 0 if result.get("allowed") is True and result.get("code") == "ALLOWED" else 1

    command = {
        "resource": resource,
        "idempotencyKey": required("ROLEBOOK_IDEMPOTENCY_KEY"),
    }
    if args.operation == "grant":
        command.update(
            {
                "kind": "grantRole",
                "subject": {"type": "user", "id": required("ROLEBOOK_SUBJECT_ID")},
                "role": os.environ.get("ROLEBOOK_ROLE", "viewer"),
            }
        )
    elif args.operation == "invite":
        command.update(
            {
                "kind": "issueInvitation",
                "recipient": {
                    "type": "subject",
                    "subject": {"type": "user", "id": required("ROLEBOOK_SUBJECT_ID")},
                },
                "role": os.environ.get("ROLEBOOK_ROLE", "viewer"),
                "expiresAt": required("ROLEBOOK_INVITATION_EXPIRES_AT"),
            }
        )
    else:
        # ROLEBOOK_TOKEN must now authenticate the intended recipient, not the inviter.
        with open(required("ROLEBOOK_INVITATION_FILE"), encoding="utf-8") as saved:
            issued = json.load(saved)
        invitation = issued.get("invitation") if isinstance(issued, dict) else None
        secret = invitation.get("token") if isinstance(invitation, dict) else None
        if not isinstance(secret, str) or not secret:
            raise ValueError("No invitation token: an ALREADY_APPLIED replay cannot recover it")
        command.update({"kind": "acceptInvitation", "token": secret})

    result = sharing.execute(command)
    # On invite, stdout contains the one-time secret: redirect to a private file as documented.
    print(json.dumps(result))
    return (
        0
        if result.get("ok") is True and result.get("code") in ("APPLIED", "ALREADY_APPLIED")
        else 1
    )


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, OSError, RolebookError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
