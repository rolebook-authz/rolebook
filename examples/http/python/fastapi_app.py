"""Remote Sharing enforcement recipe; authentication belongs to the host app."""

from typing import Callable, Optional

from fastapi import Depends, FastAPI, HTTPException, Request
from rolebook import RolebookError, SharingClient

# The most UTF-16 code units a Sharing resource ID may have.
MAX_ID_LENGTH = 128


def is_resource_id(value: object) -> bool:
    """True for an ID the Sharing API accepts: 1-128 UTF-16 code units, no lone surrogate."""
    if not isinstance(value, str):
        return False
    try:
        length = len(value.encode("utf-16-le")) // 2
    except UnicodeEncodeError:
        return False
    return 1 <= length <= MAX_ID_LENGTH


def create_app(base_url: str, authenticate: Callable[[Request], Optional[str]]) -> FastAPI:
    """authenticate verifies the host session and returns its Sharing bearer token.

    Return None for invalid/missing credentials. Do not return a service-account
    token or derive identity from unverified actor/tenant headers.
    """
    app = FastAPI()

    # FastAPI runs normal def dependencies in its thread pool. The synchronous
    # SDK must not be called directly from an async def route/dependency.
    def require_read(project_id: str, request: Request) -> None:
        token = authenticate(request)
        if not token:
            raise HTTPException(401, "Authentication required")
        # Checked here, not by catching the SDK's ValueError, which also reports host
        # configuration mistakes. The ID is refused as sent, never shortened or normalized.
        if not is_resource_id(project_id):
            raise HTTPException(400, "Invalid project ID")
        # Type/action are fixed by the route. The Sharing handler loads the
        # authoritative tenant-scoped project; the URL ID cannot grant access.
        try:
            decision = SharingClient(
                base_url, headers={"Authorization": "Bearer " + token}, timeout=3
            ).authorize({"type": "project", "id": project_id}, "read")
        except RolebookError:
            # Remote 401 is a host-to-Sharing credential/configuration failure,
            # not a policy denial and never permission to run the route.
            raise HTTPException(503, "Authorization service unavailable") from None
        if decision.get("allowed") is not True or decision.get("code") != "ALLOWED":
            raise HTTPException(403, "Forbidden")

    @app.get("/projects/{project_id}", dependencies=[Depends(require_read)])
    async def read_project(project_id: str):
        # Replace with a tenant-scoped application read of this same resource.
        return {"id": project_id, "protected": True}

    return app


def fixture_app() -> FastAPI:
    """Explicit loopback-only demo factory, never production authentication."""
    import os
    from urllib.parse import urlsplit

    base_url = os.environ["ROLEBOOK_BASE_URL"]
    parsed = urlsplit(base_url)
    if parsed.scheme != "http" or parsed.hostname != "127.0.0.1":
        raise ValueError("Fixture requires the loopback SDK test server")
    sessions = {"Bearer demo-owner": "token-owner", "Bearer demo-viewer": "token-viewer"}
    return create_app(
        base_url, lambda request: sessions.get(request.headers.get("authorization", ""))
    )
