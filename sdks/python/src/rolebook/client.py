"""Synchronous, standard-library client for the Rolebook Sharing HTTP API."""

import json
import math
import random
import socket
import ssl
import threading
import time
from datetime import datetime, timezone
from http.client import HTTPConnection, HTTPException, HTTPSConnection, IncompleteRead
from typing import Any, Callable, Dict, List, Mapping, Optional, Tuple, Union, cast
from urllib.error import HTTPError, URLError
from urllib.parse import SplitResult, urlsplit
from urllib.request import (
    HTTPHandler,
    HTTPRedirectHandler,
    HTTPSHandler,
    Request,
    build_opener,
)

from . import delegated
from ._validation import (
    MAX_REQUEST_DEPTH,
    MAX_RESPONSE_DEPTH,
    SCHEMAS,
    invalid_constant,
    nesting_within,
    strict_pairs,
    valid,
)
from .errors import (
    AccessibleListingError,
    AccessListingUnavailableError,
    AuditHistoryError,
    AuditUnavailableError,
    HierarchyUnavailableError,
    InvalidCursorError,
    ProtocolError,
    SharingHTTPError,
    TransportError,
)
from .types import (
    AccessiblePage,
    AuditHistoryResult,
    AuthorizationDecision,
    DescribeAccessDetailsResult,
    DescribeAccessResult,
    HttpInspectionResult,
    InvitationRecipient,
    MutationResult,
    PermissionsResult,
    ResourceRef,
)

DateValue = Union[str, datetime]
Headers = Union[Mapping[str, str], Callable[[], Mapping[str, str]]]


class _Unset:
    pass


UNSET = _Unset()


def _mount_url(base_url: str) -> SplitResult:
    parsed = urlsplit(base_url) if isinstance(base_url, str) else None
    if (
        parsed is None
        or parsed.scheme not in ("http", "https")
        or not parsed.netloc
        or parsed.username is not None
        or parsed.password is not None
        or "?" in base_url
        or "#" in base_url
    ):
        raise ValueError(
            "base_url must be an absolute HTTP(S) URL without credentials, query, or fragment"
        )
    return parsed._replace(path=parsed.path.rstrip("/"))


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _deadline_exceeded() -> TimeoutError:
    return TimeoutError("Rolebook request deadline exceeded")


class _Attempt:
    """Deadline and sockets of one attempt, so an expired deadline can stop its remaining I/O."""

    def __init__(self, deadline: float = math.inf) -> None:
        self._deadline = deadline
        self._lock = threading.Lock()
        self._sockets: List[socket.socket] = []
        self._aborted = False

    def remaining(self) -> float:
        """Seconds left, always positive; raises TimeoutError once the attempt has expired."""
        remaining = self._deadline - time.monotonic()
        if self._aborted or remaining <= 0:
            raise _deadline_exceeded()
        return remaining

    def register(self, sock: socket.socket) -> None:
        with self._lock:
            if not self._aborted and time.monotonic() < self._deadline:
                self._sockets.append(sock)
                return
        # The attempt has expired: never send on this connection.
        sock.close()
        raise _deadline_exceeded()

    def abort(self) -> None:
        with self._lock:
            self._aborted = True
            sockets = list(self._sockets)
        for sock in sockets:
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass


class _Request(Request):
    rolebook_attempt: Optional[_Attempt] = None


def _check_deadline(connection: Any) -> None:
    """Raise if the attempt has expired; otherwise limit the next socket operation to its budget."""
    attempt = connection.rolebook_attempt
    if attempt is None:
        return
    remaining = attempt.remaining()
    # An attempt without a deadline keeps the timeout the connection was opened with.
    if connection.sock is not None and math.isfinite(remaining):
        connection.sock.settimeout(remaining)


def _track(connection: Any) -> None:
    attempt = connection.rolebook_attempt
    if attempt is not None:
        attempt.register(connection.sock)
        # The first send() opens the connection, so its own check ran before connecting.
        _check_deadline(connection)


class _HTTPConnection(HTTPConnection):
    rolebook_attempt: Optional[_Attempt] = None

    def connect(self) -> None:
        _check_deadline(self)
        super().connect()
        _track(self)

    def send(self, data: Any) -> None:
        # http.client sends the headers and the body separately; check before each.
        _check_deadline(self)
        super().send(data)


class _HTTPSConnection(HTTPSConnection):
    rolebook_attempt: Optional[_Attempt] = None

    def _tunnel(self) -> None:
        # HTTPConnection has opened TCP, but HTTPSConnection has not wrapped it yet.
        # Let the deadline thread interrupt even a partial CONNECT status or header line.
        _track(self)
        super()._tunnel()  # type: ignore[misc]
        _check_deadline(self)  # Only the remaining budget is available for TLS.

    def connect(self) -> None:
        _check_deadline(self)
        super().connect()
        _track(self)

    def send(self, data: Any) -> None:
        _check_deadline(self)
        super().send(data)


def _connection_factory(cls: Any, req: Request) -> Any:
    def create(host: str, **kwargs: Any) -> Any:
        connection = cls(host, **kwargs)
        connection.rolebook_attempt = getattr(req, "rolebook_attempt", None)
        return connection

    return create


class _HTTPHandler(HTTPHandler):
    def http_open(self, req):
        return self.do_open(_connection_factory(_HTTPConnection, req), req)


class _HTTPSHandler(HTTPSHandler):
    def __init__(self, context: Optional[ssl.SSLContext] = None) -> None:
        super().__init__(context=context)
        self._tls_context = context

    def https_open(self, req):
        # Forward the TLS context, as HTTPSHandler.https_open does; hostname checking follows the
        # context (check_hostname is not a connection argument on Python 3.12+).
        return self.do_open(
            _connection_factory(_HTTPSConnection, req), req, context=self._tls_context
        )


def _date(value: Any) -> Any:
    if isinstance(value, datetime):
        if value.tzinfo is None or value.utcoffset() is None:
            raise ValueError("timestamps must have a timezone")
        return (
            value.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        )
    raise TypeError("request contains a non-JSON value")


# The statuses sharing.explain answers with a fixed failure body, the schema that body must match
# exactly, and the result it becomes. No other status or body is ever an inspection result.
_INSPECTION_FAILURES: Dict[int, Tuple[str, str]] = {
    400: ("ExplainInvalidRequest", "INVALID_REQUEST"),
    404: ("ExplainNotFoundOrDenied", "NOT_FOUND_OR_DENIED"),
    429: ("ExplainRateLimited", "RATE_LIMITED"),
    503: ("ExplainUnavailable", "INSPECTION_UNAVAILABLE"),
}


class SharingClient:
    """Reusable, thread-safe client. max_attempts=1 disables retries; set 2..5 to opt in.

    Header callbacks run once per logical operation, not once per retry. Timestamps in results
    are RFC 3339 strings. ``timeout`` is a wall-clock deadline for each attempt, covering connect,
    send and reading the headers and body; a slow-dripping upstream cannot extend it.
    ``total_timeout``, when set, also bounds the whole call: preparing the request, the header
    callback, retries and backoff. A running header callback cannot be interrupted; if it
    overruns, nothing is sent. A response whose body was fully read in time, and handed back before
    the caller times out, is returned even if checking it ends after the deadline.
    """

    def __init__(
        self,
        base_url: str,
        *,
        headers: Optional[Headers] = None,
        timeout: float = 10.0,
        max_attempts: int = 1,
        retry_delay: float = 0.25,
        max_response_bytes: int = 4_194_304,
        total_timeout: Optional[float] = None,
    ):
        self._base_url = _mount_url(base_url)
        if isinstance(timeout, bool) or not math.isfinite(timeout) or timeout <= 0:
            raise ValueError("timeout must be finite and positive")
        if type(max_attempts) is not int or not 1 <= max_attempts <= 5:
            raise ValueError("max_attempts must be an integer from 1 to 5")
        if (
            isinstance(retry_delay, bool)
            or not math.isfinite(retry_delay)
            or not 0 <= retry_delay <= 60
        ):
            raise ValueError("retry_delay must be finite and between 0 and 60")
        if type(max_response_bytes) is not int or not 1 <= max_response_bytes <= 16_777_216:
            raise ValueError("max_response_bytes must be an integer from 1 to 16777216")
        if total_timeout is not None and (
            isinstance(total_timeout, bool)
            or not math.isfinite(total_timeout)
            or total_timeout <= 0
        ):
            raise ValueError("total_timeout must be None or finite and positive")
        self._headers = headers if callable(headers) else dict(headers or {})
        self._timeout = timeout
        self._max_attempts = max_attempts
        self._retry_delay = retry_delay
        self._max_response_bytes = max_response_bytes
        self._total_timeout = total_timeout
        # One opener per client. Redirects are refused; the HTTP(S) handlers record each attempt's
        # socket so that an expired deadline can shut it down.
        self._opener = build_opener(_NoRedirect(), _HTTPHandler(), _HTTPSHandler())

    def _backoff(self, attempt: int) -> float:
        """Delay before the attempt that follows `attempt` (zero-based)."""
        return self._retry_delay * 2**attempt + random.uniform(0, self._retry_delay / 4)

    def _may_retry(
        self, attempt: int, delay: float, deadline: Optional[float], attempts: int
    ) -> bool:
        if attempt + 1 >= attempts:
            return False
        return deadline is None or time.monotonic() + delay < deadline

    def _exchange(self, request: _Request, attempt_deadline: float) -> Tuple[int, bytes]:
        """Run one attempt, raising TimeoutError unless its body is read before `attempt_deadline`.

        Socket timeouts in the standard library apply to each blocking operation, so a server
        that sends one byte at a time could otherwise hold the caller indefinitely. The attempt's
        blocking I/O (including name resolution) runs in a short-lived daemon thread; the caller
        waits until `attempt_deadline`, a `time.monotonic()` value, then shuts down the attempt's
        socket and abandons its result.
        """
        tracker = _Attempt(attempt_deadline)
        request.rolebook_attempt = tracker
        outcome: Dict[str, Any] = {}

        def run() -> None:
            try:
                try:
                    response = self._opener.open(request, timeout=tracker.remaining())
                except HTTPError as http_error:
                    response = http_error
                with response:
                    raw = response.read(self._max_response_bytes + 1)
                    completed = time.monotonic()
                    # http.client returns a short body, rather than raising, when the
                    # connection closes before Content-Length bytes arrive.
                    missing = getattr(response, "length", None)
                    if (
                        isinstance(missing, int)
                        and missing > 0
                        and len(raw) <= self._max_response_bytes
                    ):
                        raise IncompleteRead(raw, missing)
                    outcome["result"] = (completed, response.code, raw)
            except BaseException as error:  # delivered to the calling thread below
                late = time.monotonic() >= attempt_deadline
                if late and isinstance(error, (OSError, HTTPException)):
                    error = _deadline_exceeded()
                outcome["error"] = error

        worker = threading.Thread(target=run, name="rolebook-http", daemon=True)
        worker.start()
        try:
            worker.join(max(0.0, attempt_deadline - time.monotonic()))
        except BaseException:
            tracker.abort()
            raise
        # Decide once, before any abort. Shutting the socket down can let the worker finish with a
        # partial body, which must never be returned.
        alive = worker.is_alive()
        result = outcome.get("result")
        error = outcome.get("error")
        if alive:
            tracker.abort()
        if result is not None:
            # The time the body was read decides, not the time this thread woke up.
            completed, status, raw = result
            if completed < attempt_deadline:
                return status, raw
        elif error is not None:
            raise error
        raise _deadline_exceeded()

    def _call(
        self,
        operation: str,
        body: Mapping[str, Any],
        request_schema: str,
        response_schema: str,
        inspection: bool = False,
    ) -> Any:
        deadline = None
        if self._total_timeout is not None:
            deadline = time.monotonic() + self._total_timeout
        # An inspection is never retried: its ID lets the audit sink deduplicate, not the caller
        # repeat, and a retried 503 could append a second audit event.
        attempts = (
            1 if inspection or operation == "sharing.delegated.narrow" else self._max_attempts
        )
        # Bound the nesting before json.dumps, which raises RecursionError on a deep enough value.
        # No valid request is anywhere near the bound.
        if not nesting_within(body, MAX_REQUEST_DEPTH):
            raise ValueError(f"request nesting exceeds {MAX_REQUEST_DEPTH} levels")
        # Serialize before consulting any callback. A caller mutation cannot change a retry.
        data = json.dumps(body, default=_date, allow_nan=False, separators=(",", ":")).encode(
            "utf-8"
        )
        captured = json.loads(data)
        if not valid(captured, SCHEMAS[request_schema]):
            raise ValueError("request does not match the Rolebook HTTP contract")
        supplied = self._headers() if callable(self._headers) else self._headers
        headers = dict(supplied)
        reserved = {"content-type", "accept", "content-length", "transfer-encoding", "host"}
        for name, value in headers.items():
            if (
                not isinstance(name, str)
                or not isinstance(value, str)
                or "\r" in value
                or "\n" in value
            ):
                raise ValueError("headers must contain string names and single-line string values")
        headers = {name: value for name, value in headers.items() if name.lower() not in reserved}
        headers.update({"Content-Type": "application/json", "Accept": "application/json"})
        delay = 0.0
        for attempt in range(attempts):
            if attempt:
                time.sleep(delay)
            # Preparing the request, the header callback or the backoff may have used up the budget.
            now = time.monotonic()
            expired = deadline is not None and now >= deadline
            attempt_deadline = now + self._timeout
            if deadline is not None:
                attempt_deadline = min(attempt_deadline, deadline)
            request = _Request(
                self._base_url._replace(path=self._base_url.path + "/v1/" + operation).geturl(),
                data=data,
                headers=headers,
                method="POST",
            )
            try:
                if expired:
                    raise _deadline_exceeded()
                status, raw = self._exchange(request, attempt_deadline)
            except (URLError, OSError, HTTPException) as cause:
                delay = self._backoff(attempt)
                if self._may_retry(attempt, delay, deadline, attempts):
                    continue
                raise TransportError(
                    "HTTP transport failed; a mutation may have committed", cause
                ) from None
            if len(raw) > self._max_response_bytes:
                raise ProtocolError("response exceeds max_response_bytes")
            if status in (500, 502, 503, 504):
                delay = self._backoff(attempt)
                if self._may_retry(attempt, delay, deadline, attempts):
                    continue
            try:
                result = json.loads(
                    raw.decode("utf-8"),
                    object_pairs_hook=strict_pairs,
                    parse_constant=invalid_constant,
                )
            except (UnicodeError, ValueError, RecursionError):
                if status != 200:
                    raise SharingHTTPError(status, "UNEXPECTED_RESPONSE") from None
                raise ProtocolError("response is not valid JSON") from None
            # Bound the nesting before any schema is applied, for every operation and status. A
            # deeper body is treated like one that is not JSON at all.
            if not nesting_within(result, MAX_RESPONSE_DEPTH):
                if status != 200:
                    raise SharingHTTPError(status, "UNEXPECTED_RESPONSE")
                raise ProtocolError(f"response nesting exceeds {MAX_RESPONSE_DEPTH} levels")
            if status != 200:
                failure = _INSPECTION_FAILURES.get(status) if inspection else None
                if failure is not None and valid(result, SCHEMAS[failure[0]]):
                    return {"ok": False, "code": failure[1]}
                if not valid(result, SCHEMAS["Error"]):
                    raise SharingHTTPError(status, "UNEXPECTED_RESPONSE")
                error = result["error"]
                # A reason belongs to the two unavailabilities and only to them.
                reasoned = error["code"] in ("ACCESS_LISTING_UNAVAILABLE", "HIERARCHY_UNAVAILABLE")
                if reasoned != ("reason" in error):
                    raise SharingHTTPError(status, "UNEXPECTED_RESPONSE")
                if error["code"] == "HIERARCHY_UNAVAILABLE":
                    # The hierarchy unavailability is only ever an HTTP 503, from any operation.
                    if status != 503:
                        raise SharingHTTPError(status, "UNEXPECTED_RESPONSE")
                    raise HierarchyUnavailableError(
                        status, error["code"], error["message"], error["reason"]
                    )
                if (
                    status == 503
                    and operation == "sharing.listAccessible"
                    and error["code"] == "ACCESS_LISTING_UNAVAILABLE"
                ):
                    raise AccessListingUnavailableError(
                        status, error["code"], error["message"], error["reason"]
                    )
                if status == 503 and error["code"] == "AUDIT_UNAVAILABLE":
                    raise AuditUnavailableError(status, error["code"], error["message"])
                cls = SharingHTTPError
                if status == 400:
                    if error["code"] == "INVALID_CURSOR":
                        cls = InvalidCursorError
                    elif operation == "sharing.listAccessible" and error["code"] in {
                        "INVALID_LIMIT",
                        "UNKNOWN_RESOURCE_TYPE",
                        "UNKNOWN_ACTION",
                        "TOO_MANY_ASSIGNMENTS",
                    }:
                        cls = AccessibleListingError
                    elif operation == "sharing.auditHistory" and error["code"] in {
                        "INVALID_LIMIT",
                        "UNKNOWN_RESOURCE_TYPE",
                    }:
                        cls = AuditHistoryError
                raise cls(status, error["code"], error["message"], error.get("issues"))
            if not valid(result, SCHEMAS[response_schema]):
                raise ProtocolError("response does not match the Rolebook HTTP contract")
            if response_schema == "PermissionsResult" and result["ok"]:
                permissions = result["permissions"]
                allowed = permissions["allowed"]
                decisions = permissions["decisions"]
                if (
                    permissions["resource"] != captured["resource"]
                    or not any(allowed.values())
                    or allowed != {key: decision["allowed"] for key, decision in decisions.items()}
                ):
                    raise ProtocolError("inconsistent evaluated permissions")
            if response_schema == "ExecuteResult" and result.get("ok") is True:
                issuing = (
                    captured["command"]["kind"] == "issueInvitation" and result["code"] == "APPLIED"
                )
                if issuing != ("invitation" in result):
                    raise ProtocolError(
                        "invitation token presence does not match the mutation result"
                    )
            return result
        raise TransportError("HTTP attempts exhausted")

    def delegated_check(
        self, request: delegated.DelegatedCheckRequest
    ) -> delegated.DelegatedCheckResult:
        return cast(
            delegated.DelegatedCheckResult,
            self._call(
                "sharing.delegated.check", request, "DelegatedCheckRequest", "DelegatedCheckResult"
            ),
        )

    def delegated_issue_root(
        self, request: delegated.DelegatedIssueRootRequest
    ) -> delegated.GrantWriteResult:
        return cast(
            delegated.GrantWriteResult,
            self._call(
                "sharing.delegated.issueRoot",
                request,
                "DelegatedIssueRootRequest",
                "GrantWriteResult",
            ),
        )

    def delegated_issue_child(
        self, request: delegated.DelegatedIssueChildRequest
    ) -> delegated.GrantWriteResult:
        return cast(
            delegated.GrantWriteResult,
            self._call(
                "sharing.delegated.issueChild",
                request,
                "DelegatedIssueChildRequest",
                "GrantWriteResult",
            ),
        )

    def delegated_narrow(
        self, request: delegated.DelegatedNarrowRequest
    ) -> delegated.GrantWriteResult:
        return cast(
            delegated.GrantWriteResult,
            self._call(
                "sharing.delegated.narrow", request, "DelegatedNarrowRequest", "GrantWriteResult"
            ),
        )

    def delegated_revoke(
        self, request: delegated.DelegatedRevokeRequest
    ) -> delegated.GrantWriteResult:
        return cast(
            delegated.GrantWriteResult,
            self._call(
                "sharing.delegated.revoke", request, "DelegatedRevokeRequest", "GrantWriteResult"
            ),
        )

    def delegated_list_grants(
        self, request: delegated.DelegatedListGrantsRequest
    ) -> delegated.GrantListResult:
        return cast(
            delegated.GrantListResult,
            self._call(
                "sharing.delegated.listGrants",
                request,
                "DelegatedListGrantsRequest",
                "GrantListResult",
            ),
        )

    def delegated_resolve_outcome(
        self, request: delegated.DelegatedResolveOutcomeRequest
    ) -> delegated.AttemptResult:
        return cast(
            delegated.AttemptResult,
            self._call(
                "sharing.delegated.resolveOutcome",
                request,
                "DelegatedResolveOutcomeRequest",
                "AttemptResult",
            ),
        )

    def authorize(self, resource: ResourceRef, action: str) -> AuthorizationDecision:
        return cast(
            AuthorizationDecision,
            self._call(
                "sharing.authorize",
                {"resource": resource, "action": action},
                "AuthorizeRequest",
                "AuthorizeResult",
            ),
        )

    def permissions(self, resource: ResourceRef) -> PermissionsResult:
        return cast(
            PermissionsResult,
            self._call(
                "sharing.permissions",
                {"resource": resource},
                "ResourceRequest",
                "PermissionsResult",
            ),
        )

    def describe_access(self, resource: ResourceRef) -> DescribeAccessResult:
        return cast(
            DescribeAccessResult,
            self._call(
                "sharing.describeAccess",
                {"resource": resource},
                "ResourceRequest",
                "DescribeAccessResult",
            ),
        )

    def describe_access_details(self, resource: ResourceRef) -> DescribeAccessDetailsResult:
        """The direct description and inherited rows in one answer; direct members and pending
        invitations may carry ``roleUnavailable: True``. A server that predates the operation
        raises `SharingHTTPError` 404 ``UNKNOWN_OPERATION``."""
        return cast(
            DescribeAccessDetailsResult,
            self._call(
                "sharing.describeAccessDetails",
                {"resource": resource},
                "ResourceRequest",
                "DescribeAccessDetailsResult",
            ),
        )

    def list_accessible(
        self, resource_type: str, action: str, *, limit: int = 100, cursor: Optional[str] = None
    ) -> AccessiblePage:
        body: Dict[str, Any] = {"type": resource_type, "action": action, "limit": limit}
        if cursor is not None:
            body["cursor"] = cursor
        return cast(
            AccessiblePage,
            self._call(
                "sharing.listAccessible", body, "ListAccessibleRequest", "ListAccessibleResult"
            ),
        )

    def audit_history(
        self, resource: ResourceRef, *, limit: int = 100, cursor: Optional[str] = None
    ) -> AuditHistoryResult:
        body: Dict[str, Any] = {"resource": resource, "limit": limit}
        if cursor is not None:
            body["cursor"] = cursor
        return cast(
            AuditHistoryResult,
            self._call("sharing.auditHistory", body, "AuditHistoryRequest", "AuditHistoryResult"),
        )

    def execute(self, command: Mapping[str, Any]) -> MutationResult:
        return self._execute(command, "sharing.execute", "ExecuteRequest", {})

    def execute_if_unchanged(
        self, command: Mapping[str, Any], expected_sharing_revision: str
    ) -> MutationResult:
        """Apply a command only at the given sharing revision."""
        return self._execute(
            command,
            "sharing.executeIfUnchanged",
            "ExecuteIfUnchangedRequest",
            {"expectedSharingRevision": expected_sharing_revision},
        )

    def _execute(
        self, command: Mapping[str, Any], operation: str, schema: str, body: Dict[str, Any]
    ) -> MutationResult:
        key = command.get("idempotencyKey")
        if not isinstance(key, str) or not key or len(key.encode("utf-16-le")) // 2 > 128:
            raise ValueError("a caller-owned idempotencyKey of 1..128 UTF-16 units is required")
        body["command"] = dict(command)
        return cast(MutationResult, self._call(operation, body, schema, "ExecuteResult"))

    def explain(
        self,
        resource: ResourceRef,
        action: str,
        *,
        subject: Optional[ResourceRef] = None,
        field: Optional[str] = None,
    ) -> HttpInspectionResult:
        """Privileged current-state inspection of why `subject` (default: the authenticated actor)
        is or is not allowed `action` on `resource`, optionally on one concrete `field`.

        Returns the explanation, or ``{"ok": False, "code": ...}`` for exactly the fixed bodies the
        server sends with HTTP 400, 404, 429 and 503. Every other response raises the usual
        exception. Never retried, whatever ``max_attempts`` is. The result is never a permission.
        """
        body: Dict[str, Any] = {"resource": resource, "action": action}
        if subject is not None:
            body["subject"] = subject
        if field is not None:
            body["field"] = field
        return cast(
            HttpInspectionResult,
            self._call("sharing.explain", body, "ExplainRequest", "ExplainResult", inspection=True),
        )

    def grant_role(
        self,
        resource: ResourceRef,
        subject: ResourceRef,
        role: str,
        *,
        idempotency_key: str,
        expires_at: Union[DateValue, _Unset] = UNSET,
    ) -> MutationResult:
        command: Dict[str, Any] = {
            "kind": "grantRole",
            "resource": resource,
            "subject": subject,
            "role": role,
            "idempotencyKey": idempotency_key,
        }
        if expires_at is not UNSET:
            command["expiresAt"] = expires_at
        return self.execute(command)

    def change_role(
        self,
        resource: ResourceRef,
        subject: ResourceRef,
        role: str,
        *,
        idempotency_key: str,
        expires_at: Union[DateValue, None, _Unset] = UNSET,
    ) -> MutationResult:
        command: Dict[str, Any] = {
            "kind": "changeRole",
            "resource": resource,
            "subject": subject,
            "role": role,
            "idempotencyKey": idempotency_key,
        }
        if expires_at is not UNSET:
            command["expiresAt"] = expires_at
        return self.execute(command)

    def revoke_member(
        self, resource: ResourceRef, subject: ResourceRef, *, idempotency_key: str
    ) -> MutationResult:
        return self.execute(
            {
                "kind": "revokeMember",
                "resource": resource,
                "subject": subject,
                "idempotencyKey": idempotency_key,
            }
        )

    def transfer_ownership(
        self,
        resource: ResourceRef,
        to: ResourceRef,
        *,
        idempotency_key: str,
        former_owner_role: Optional[str] = None,
    ) -> MutationResult:
        command: Dict[str, Any] = {
            "kind": "transferOwnership",
            "resource": resource,
            "to": to,
            "idempotencyKey": idempotency_key,
        }
        if former_owner_role is not None:
            command["formerOwnerRole"] = former_owner_role
        return self.execute(command)

    def issue_invitation(
        self,
        resource: ResourceRef,
        recipient: InvitationRecipient,
        role: str,
        *,
        expires_at: DateValue,
        idempotency_key: str,
        membership_expires_at: Union[DateValue, _Unset] = UNSET,
    ) -> MutationResult:
        command: Dict[str, Any] = {
            "kind": "issueInvitation",
            "resource": resource,
            "recipient": recipient,
            "role": role,
            "expiresAt": expires_at,
            "idempotencyKey": idempotency_key,
        }
        if membership_expires_at is not UNSET:
            command["membershipExpiresAt"] = membership_expires_at
        return self.execute(command)

    def accept_invitation(
        self, resource: ResourceRef, token: str, *, idempotency_key: str
    ) -> MutationResult:
        return self.execute(
            {
                "kind": "acceptInvitation",
                "resource": resource,
                "token": token,
                "idempotencyKey": idempotency_key,
            }
        )

    def revoke_invitation(
        self, resource: ResourceRef, invitation_id: str, *, idempotency_key: str
    ) -> MutationResult:
        return self.execute(
            {
                "kind": "revokeInvitation",
                "resource": resource,
                "invitationId": invitation_id,
                "idempotencyKey": idempotency_key,
            }
        )
