"""Failures of HTTP communication; domain refusals remain ordinary results."""

from typing import List, Optional, TypedDict


class Issue(TypedDict):
    path: str
    message: str


class RolebookError(Exception):
    """Base class for failures communicating with Rolebook."""


class TransportError(RolebookError):
    """No complete HTTP response; a mutation may already have committed."""

    def __init__(self, message: str, cause: Optional[BaseException] = None):
        self.cause = cause
        super().__init__(message)


class ProtocolError(RolebookError):
    """An oversized or malformed response that must not authorize anything."""


class SharingHTTPError(RolebookError):
    def __init__(
        self, status: int, code: str, message: str = "", issues: Optional[List[Issue]] = None
    ):
        self.status = status
        self.code = code
        self.message = message
        self.issues = issues
        # Response bodies and server messages are deliberately absent from default logs.
        super().__init__(f"Rolebook HTTP {status}: {code}")


class InvalidCursorError(SharingHTTPError):
    pass


class AccessibleListingError(SharingHTTPError):
    pass


class AuditHistoryError(SharingHTTPError):
    pass


class AccessListingUnavailableError(SharingHTTPError):
    """``sharing.listAccessible`` could not read one consistent page (HTTP 503).

    ``reason`` is the server's allowlisted cause. No page, partial page or weaker page was returned.
    """

    def __init__(self, status: int, code: str, message: str, reason: str):
        self.reason = reason
        super().__init__(status, code, message)


class AuditUnavailableError(SharingHTTPError):
    """Strict decision evidence could not be recorded."""


class HierarchyUnavailableError(SharingHTTPError):
    """The tenant's hierarchy state cannot be used (HTTP 503 ``HIERARCHY_UNAVAILABLE``).

    Any sharing operation may raise it. ``reason`` is the server's allowlisted cause. Nothing was
    decided, listed or applied. A mutation's ordinary domain refusal is a returned result instead.
    """

    def __init__(self, status: int, code: str, message: str, reason: str):
        self.reason = reason
        super().__init__(status, code, message)
