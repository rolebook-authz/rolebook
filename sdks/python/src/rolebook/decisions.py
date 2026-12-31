"""Standard-library client for the Rolebook decision service (``rolebook/decision-service/v1``).

The decision service runs Rolebook Core checks over HTTP; Core stays the only evaluator and this
module only sends requests and classifies responses. Every call is a single attempt that never
follows a redirect. Invalid local input raises ``ValueError`` before any I/O. Everything else
becomes a typed outcome:

- ``Allowed``: a completed decision with code ``ALLOWED``;
- ``Denied``: a completed decision with ``EXPLICIT_DENY`` or ``NOT_GRANTED``;
- ``NoDecision``: the service answered with a well-formed no-decision and its matching status;
- ``Unavailable``: the client could not prove a decision (transport failure, timeout, redirect,
  oversized response, credential provider failure, or any response that violates the contract).

``NoDecision`` and ``Unavailable`` are never denials, and ``enforce`` refuses every outcome except
``Allowed``. A remote ``Allowed`` is an observation at the decision point: it never fences a later
SQL write, so a protected write still needs its own transactional check.
"""

import json
import math
import re
import ssl
import threading
import time
from dataclasses import dataclass, field
from http.client import HTTPException, IncompleteRead
from typing import (
    Any,
    Callable,
    Dict,
    List,
    Mapping,
    Optional,
    Sequence,
    Tuple,
    Union,
    cast,
)
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, OpenerDirector, build_opener

from ._validation import invalid_constant, strict_pairs
from .client import _Attempt, _deadline_exceeded, _HTTPHandler, _HTTPSHandler, _mount_url, _Request

__all__ = [
    "CONTRACT",
    "MEDIA_TYPE",
    "Allowed",
    "BatchCheck",
    "BatchItem",
    "BatchOutcome",
    "DecisionCheck",
    "DecisionClient",
    "DecisionPolicy",
    "DecisionRefused",
    "Denied",
    "NoDecision",
    "Outcome",
    "Unavailable",
    "enforce",
]

CONTRACT = "rolebook/decision-service/v1"
SEMANTIC_PROFILE = "rolebook/core-v4"
SCALAR_PROFILE = "rolebook/scalars-p1/v1"
MEDIA_TYPE = "application/vnd.rolebook.decision-service.v1+json"

_MAX_BATCH = 100
_MAX_SAFE_INTEGER = 2**53 - 1
_MAX_TOKEN_BYTES = 8192 - len("Bearer ")

_SAFE_NAME = re.compile(r"[A-Za-z][A-Za-z0-9._-]{0,127}")
_RESERVED_NAMES = {"__proto__", "prototype", "constructor"}
_SCOPE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}")
_ITEM_ID = re.compile(r"[A-Za-z0-9._-]{1,64}")
_TOKEN = re.compile(r"[A-Za-z0-9._~+/-]+=*")
_REQUEST_ID = re.compile(r"[0-9a-f]{32}")
_DIGEST = re.compile(r"[0-9a-f]{64}")
_ASCII = re.compile(r"[\x20-\x7e]{1,128}")

_STATUS_BY_ERROR: Mapping[str, int] = {
    "route_not_found": 404,
    "method_not_allowed": 405,
    "unauthenticated": 401,
    "forbidden": 403,
    "subject_or_resource_unavailable": 403,
    "request_too_large": 413,
    "unsupported_media": 415,
    "malformed_input": 400,
    "unsupported_profile": 400,
    "unsupported_model": 400,
    "unsupported_freshness": 400,
    "scope_busy": 429,
    "service_busy": 503,
    "authentication_unavailable": 503,
    "authority_unavailable": 503,
    "authority_invalid": 503,
    "configuration_changed": 503,
    "clock_unavailable": 503,
    "deadline_exceeded": 504,
    "internal_fault": 500,
}

_ITEM_ERRORS = frozenset(
    {
        "subject_or_resource_unavailable",
        "authority_unavailable",
        "authority_invalid",
        "scope_busy",
        "deadline_exceeded",
        "internal_fault",
    }
)

_CODES = frozenset({"ALLOWED", "EXPLICIT_DENY", "NOT_GRANTED"})


# --- Outcomes ---------------------------------------------------------------------------------


@dataclass(frozen=True)
class DecisionPolicy:
    """The pinned policy a decision was evaluated under."""

    model_id: str
    policy_generation: str
    digest: str


@dataclass(frozen=True)
class Allowed:
    """A completed decision with code ``ALLOWED``.

    This is an observation at the decision point. It never fences a later SQL write: a protected
    write still needs its own transactional check. For a batch item, ``request_id`` is the
    request id of the whole batch.
    """

    code: str
    request_id: str
    policy: DecisionPolicy
    observed_at_ms: int
    evaluated_at_ms: int


@dataclass(frozen=True)
class Denied:
    """A completed decision with code ``EXPLICIT_DENY`` or ``NOT_GRANTED``."""

    code: str
    request_id: str
    policy: DecisionPolicy
    observed_at_ms: int
    evaluated_at_ms: int


@dataclass(frozen=True)
class NoDecision:
    """The service answered without a decision. Never a denial.

    ``status`` is the HTTP status of a whole-envelope no-decision and ``None`` for a batch item.
    ``request_id`` is ``None`` only for the documented ``internal_fault`` response without one.
    """

    error: str
    status: Optional[int] = None
    request_id: Optional[str] = None


@dataclass(frozen=True)
class Unavailable:
    """The client could not prove a decision. Never a denial.

    ``cause`` is a short description that carries no credential; ``exception`` holds the
    underlying error, when there was one.
    """

    cause: str
    exception: Optional[BaseException] = field(default=None, compare=False, repr=False)


Outcome = Union[Allowed, Denied, NoDecision, Unavailable]


class DecisionRefused(Exception):
    """Raised by ``enforce`` for every outcome other than ``Allowed``."""

    def __init__(
        self, outcome: object, item_id: Optional[str] = None, *, reason: Optional[str] = None
    ):
        self.outcome = outcome
        self.item_id = item_id
        where = "" if item_id is None else f" for item {item_id!r}"
        super().__init__(f"Rolebook decision refused{where}: {reason or _refusal_reason(outcome)}")


def _refusal_reason(outcome: object) -> str:
    if isinstance(outcome, Denied):
        return f"denied ({outcome.code})"
    if isinstance(outcome, NoDecision):
        return f"no decision ({outcome.error})"
    if isinstance(outcome, Unavailable):
        return f"unavailable ({outcome.cause})"
    return "not a decision outcome"


def enforce(outcome: object) -> Allowed:
    """Return ``outcome`` if it is ``Allowed``; raise ``DecisionRefused`` otherwise.

    A permitted outcome is an observation at the decision point and never fences a later SQL
    write.
    """
    if isinstance(outcome, Allowed):
        return outcome
    raise DecisionRefused(outcome)


@dataclass(frozen=True)
class BatchItem:
    id: str
    outcome: Outcome


@dataclass(frozen=True)
class BatchOutcome:
    """The result of ``check_batch``.

    Either ``refusal`` is set (a whole-envelope ``NoDecision`` or ``Unavailable``, which applies
    to every item, and ``results`` is empty), or ``results`` holds exactly one outcome per
    requested id, in input order.
    """

    ids: Tuple[str, ...]
    results: Tuple[BatchItem, ...] = ()
    refusal: Optional[Union[NoDecision, Unavailable]] = None
    request_id: Optional[str] = None

    def outcome(self, item_id: str) -> Outcome:
        """The outcome for one requested id. Raises ``KeyError`` for an id that was not sent."""
        if item_id not in self.ids:
            raise KeyError(item_id)
        if self.refusal is not None:
            return self.refusal
        for item in self.results:
            if item.id == item_id:
                return item.outcome
        return Unavailable("batch result missing for item")

    def enforce_item(self, item_id: str) -> Allowed:
        """Return the item's ``Allowed`` or raise ``DecisionRefused`` (``KeyError`` if unknown)."""
        outcome = self.outcome(item_id)
        if isinstance(outcome, Allowed):
            return outcome
        raise DecisionRefused(outcome, item_id)

    def enforce_all(self) -> Tuple[Allowed, ...]:
        """Return every item's ``Allowed``; raise ``DecisionRefused`` at the first other one.

        A whole-envelope refusal is raised as is, and an empty batch proves nothing, so it is
        refused too.
        """
        if self.refusal is not None:
            raise DecisionRefused(self.refusal)
        if not self.ids:
            raise DecisionRefused(None, reason="empty batch")
        return tuple(self.enforce_item(item_id) for item_id in self.ids)


# --- Requests ---------------------------------------------------------------------------------

Ref = Mapping[str, str]


@dataclass(frozen=True)
class DecisionCheck:
    """One check: may ``subject`` perform ``action`` (optionally on ``field``) on ``resource``.

    ``subject`` and ``resource`` are ``{"type": ..., "id": ...}`` mappings.
    """

    subject: Ref
    resource: Ref
    action: str
    field: Optional[str] = None


@dataclass(frozen=True)
class BatchCheck:
    id: str
    check: DecisionCheck


BatchInput = Union[BatchCheck, Tuple[str, DecisionCheck]]


def _text(value: object, where: str, max_units: Optional[int] = None) -> str:
    if type(value) is not str or not value:
        raise ValueError(f"{where} must be a non-empty string")
    try:
        encoded = value.encode("utf-16-le")
        value.encode("utf-8")
    except UnicodeEncodeError:
        raise ValueError(f"{where} must not contain unpaired surrogates") from None
    if max_units is not None and len(encoded) // 2 > max_units:
        raise ValueError(f"{where} must be at most {max_units} UTF-16 units")
    return value


def _name(value: object, where: str) -> str:
    if type(value) is not str or not _SAFE_NAME.fullmatch(value) or value in _RESERVED_NAMES:
        raise ValueError(f"{where} must be a valid name")
    return value


def _ref(value: object, where: str) -> Dict[str, str]:
    if not isinstance(value, Mapping) or set(value.keys()) != {"type", "id"}:
        raise ValueError(f"{where} must be a mapping with exactly 'type' and 'id'")
    return {
        "type": _name(value["type"], f"{where}.type"),
        "id": _text(value["id"], f"{where}.id", 128),
    }


def _check_body(check: object, where: str) -> Dict[str, Any]:
    if not isinstance(check, DecisionCheck):
        raise ValueError(f"{where} must be a DecisionCheck")
    body: Dict[str, Any] = {
        "subject": _ref(check.subject, f"{where}.subject"),
        "resource": _ref(check.resource, f"{where}.resource"),
        "action": _name(check.action, f"{where}.action"),
    }
    # Omission is the only absence marker: a missing field is never sent as null.
    if check.field is not None:
        path = _text(check.field, f"{where}.field", 512)
        segments = path.split(".")
        if len(segments) > 16:
            raise ValueError(f"{where}.field must have at most 16 segments")
        for segment in segments:
            _name(segment, f"{where}.field segment")
        body["field"] = path
    return body


def _scope(scope_id: object) -> str:
    if type(scope_id) is not str or _SCOPE.fullmatch(scope_id) is None:
        raise ValueError("scope_id must match [A-Za-z0-9][A-Za-z0-9_-]{0,63}")
    return scope_id


def _envelope(**operation: Any) -> Dict[str, Any]:
    body: Dict[str, Any] = {
        "contract": CONTRACT,
        "semanticProfile": SEMANTIC_PROFILE,
        "scalarProfile": SCALAR_PROFILE,
        "model": {"kind": "current"},
        "freshness": {"kind": "captured_inputs"},
    }
    body.update(operation)
    return body


# --- Response classification ------------------------------------------------------------------


class _Violation(Exception):
    """A response that violates the contract. Always becomes ``Unavailable``."""


def _object(value: object, keys: Sequence[str], where: str) -> Dict[str, Any]:
    if not isinstance(value, dict):
        raise _Violation(f"{where}: not an object")
    if set(value.keys()) != set(keys) or len(value) != len(keys):
        raise _Violation(f"{where}: unexpected members")
    return value


def _instant(value: object, where: str) -> int:
    if type(value) is not int or not 0 <= value <= _MAX_SAFE_INTEGER:
        raise _Violation(f"{where}: not a nonnegative safe integer")
    return value


def _ascii(value: object, where: str) -> str:
    if type(value) is not str or _ASCII.fullmatch(value) is None:
        raise _Violation(f"{where}: not ASCII")
    return value


def _decision(
    value: object, extra: Sequence[str], where: str, request_id: str
) -> Union[Allowed, Denied]:
    record = _object(value, ["kind", "allowed", "code", "policy", "consistency", *extra], where)
    allowed, code = record["allowed"], record["code"]
    if type(allowed) is not bool:
        raise _Violation(f"{where}: allowed is not boolean")
    if type(code) is not str or code not in _CODES:
        raise _Violation(f"{where}: unknown decision code")
    if allowed != (code == "ALLOWED"):
        raise _Violation(f"{where}: allowed contradicts code")
    policy = _object(record["policy"], ["modelId", "policyGeneration", "digest"], f"{where}.policy")
    digest = policy["digest"]
    if type(digest) is not str or _DIGEST.fullmatch(digest) is None:
        raise _Violation(f"{where}: bad digest")
    consistency = _object(
        record["consistency"], ["kind", "observedAtMs", "evaluatedAtMs"], f"{where}.consistency"
    )
    if consistency["kind"] != "captured_inputs":
        raise _Violation(f"{where}: unknown consistency")
    observed = _instant(consistency["observedAtMs"], f"{where}.observedAtMs")
    evaluated = _instant(consistency["evaluatedAtMs"], f"{where}.evaluatedAtMs")
    if observed > evaluated:
        raise _Violation(f"{where}: observed after evaluated")
    pinned = DecisionPolicy(
        model_id=_ascii(policy["modelId"], f"{where}.modelId"),
        policy_generation=_ascii(policy["policyGeneration"], f"{where}.policyGeneration"),
        digest=digest,
    )
    kind = Allowed if allowed else Denied
    return kind(code, request_id, pinned, observed, evaluated)


def _no_decision_error(value: object, extra: Sequence[str], where: str) -> str:
    record = _object(value, ["kind", "error", *extra], where)
    error = record["error"]
    if type(error) is not str or error not in _STATUS_BY_ERROR:
        raise _Violation(f"{where}: unknown error code")
    return error


def _single_header(headers: Any, name: str) -> Optional[str]:
    values = headers.get_all(name) or []
    if len(values) > 1:
        raise _Violation(f"duplicate {name} header")
    return cast(Optional[str], values[0] if values else None)


def _parse_envelope(status: int, headers: Any, raw: bytes) -> Tuple[Dict[str, Any], Optional[str]]:
    if 300 <= status < 400:
        raise _Violation("redirect refused")
    media = _single_header(headers, "Content-Type")
    if media is None or media.lower() != MEDIA_TYPE:
        raise _Violation("unknown contract or media type")
    if _single_header(headers, "Cache-Control") != "no-store":
        raise _Violation("response is cacheable")
    encoding = _single_header(headers, "Content-Encoding")
    if encoding is not None and encoding.lower() != "identity":
        raise _Violation("unsupported content encoding")
    try:
        parsed = json.loads(
            raw.decode("utf-8"), object_pairs_hook=strict_pairs, parse_constant=invalid_constant
        )
    except (UnicodeDecodeError, ValueError, RecursionError) as error:
        raise _Violation("body is not JSON") from error
    if not isinstance(parsed, dict):
        raise _Violation("body is not an object")
    header = _single_header(headers, "X-Request-Id")
    if "requestId" not in parsed:
        # The single documented exception: no request id could be generated.
        if status != 500 or parsed.get("error") != "internal_fault" or header is not None:
            raise _Violation("missing requestId")
        return parsed, None
    request_id = parsed["requestId"]
    if type(request_id) is not str or _REQUEST_ID.fullmatch(request_id) is None:
        raise _Violation("bad requestId")
    if header != request_id:
        raise _Violation("X-Request-Id disagrees with body")
    return parsed, request_id


def _whole_no_decision(
    record: Dict[str, Any], request_id: Optional[str], status: int
) -> NoDecision:
    error = _no_decision_error(record, [] if request_id is None else ["requestId"], "response")
    if _STATUS_BY_ERROR[error] != status:
        raise _Violation("status disagrees with error")
    return NoDecision(error, status, request_id)


def _parse_single(status: int, headers: Any, raw: bytes) -> Outcome:
    record, request_id = _parse_envelope(status, headers, raw)
    kind = record.get("kind")
    if kind == "decision":
        if status != 200 or request_id is None:
            raise _Violation("decision with non-200 status")
        return _decision(record, ["requestId"], "response", request_id)
    if kind == "no_decision":
        return _whole_no_decision(record, request_id, status)
    raise _Violation("unknown response kind")


def _parse_batch(ids: Tuple[str, ...], status: int, headers: Any, raw: bytes) -> BatchOutcome:
    record, request_id = _parse_envelope(status, headers, raw)
    kind = record.get("kind")
    if kind == "no_decision":
        refusal = _whole_no_decision(record, request_id, status)
        return BatchOutcome(ids=ids, refusal=refusal, request_id=request_id)
    if kind != "batch" or status != 200 or request_id is None:
        raise _Violation("unknown batch response")
    results = _object(record, ["kind", "requestId", "results"], "batch")["results"]
    if not isinstance(results, list) or not 1 <= len(results) <= _MAX_BATCH:
        raise _Violation("bad results")
    if len(results) != len(ids):
        raise _Violation("results do not match the requested ids")
    items: List[BatchItem] = []
    for index, entry in enumerate(results):
        where = f"results[{index}]"
        outer = _object(entry, ["id", "result"], where)
        item_id = outer["id"]
        # Exactly the requested ids, in input order; requested ids are already unique.
        if type(item_id) is not str or item_id != ids[index]:
            raise _Violation(f"{where}: id is not the requested id at this position")
        inner = outer["result"]
        if not isinstance(inner, dict):
            raise _Violation(f"{where}: bad result")
        item_kind = inner.get("kind")
        outcome: Outcome
        if item_kind == "decision":
            outcome = _decision(inner, [], where, request_id)
        elif item_kind == "no_decision":
            error = _no_decision_error(inner, [], where)
            if error not in _ITEM_ERRORS:
                raise _Violation(f"{where}: error is not an item error")
            outcome = NoDecision(error, request_id=request_id)
        else:
            raise _Violation(f"{where}: unknown result kind")
        items.append(BatchItem(item_id, outcome))
    return BatchOutcome(ids=ids, results=tuple(items), request_id=request_id)


# --- Transport --------------------------------------------------------------------------------


class _RedirectRefused(Exception):
    pass


class _RefuseRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise _RedirectRefused(f"redirect refused (HTTP {code})")


def _decision_opener(ssl_context: Optional[ssl.SSLContext]) -> OpenerDirector:
    """The only opener a ``DecisionClient`` uses: redirects refused, attempts abortable.

    ``build_opener`` drops its default ``HTTPRedirectHandler`` because ``_RefuseRedirect``
    subclasses it; the assertion keeps that true if the standard library ever changes.
    """
    opener = build_opener(_RefuseRedirect(), _HTTPHandler(), _HTTPSHandler(context=ssl_context))
    handlers = getattr(opener, "handlers", ())
    redirects = [h for h in handlers if isinstance(h, HTTPRedirectHandler)]
    if len(redirects) != 1 or type(redirects[0]) is not _RefuseRedirect:
        raise RuntimeError("decision client opener must refuse every redirect")
    return opener


class DecisionClient:
    """Reusable, thread-safe client for ``rolebook/decision-service/v1``.

    Pass exactly one of ``token`` (a static bearer token) or ``token_provider`` (called once per
    call; a failure or an invalid token is ``Unavailable`` and nothing is sent). ``timeout`` is a
    wall-clock deadline in seconds for the single attempt, covering connect, send and reading the
    whole response. Responses larger than ``max_response_bytes`` are ``Unavailable``.

    Redirects are never followed, and the client owns that policy: it always builds its own
    ``urllib`` opener, whose only redirect handler refuses every redirect, so a redirect target
    never receives a request. There is no way to inject an opener. For custom TLS or mutual TLS,
    pass ``ssl_context`` (an ``ssl.SSLContext`` carrying your trust roots and client certificate);
    it requires an ``https`` ``base_url``. Any response that did not come from the requested URL is
    ``Unavailable`` as well.

    A remote ``Allowed`` is an observation at the decision point. It never fences a later SQL
    write, so a protected write still needs its own transactional check.
    """

    def __init__(
        self,
        base_url: str,
        *,
        token: Optional[str] = None,
        token_provider: Optional[Callable[[], str]] = None,
        timeout: float = 2.0,
        max_response_bytes: int = 1_048_576,
        ssl_context: Optional[ssl.SSLContext] = None,
    ):
        parsed = _mount_url(base_url)
        if (token is None) == (token_provider is None):
            raise ValueError("pass exactly one of token or token_provider")
        if token is not None and not _valid_token(token):
            raise ValueError("token must be a non-empty bearer token of at most 8185 bytes")
        if token_provider is not None and not callable(token_provider):
            raise ValueError("token_provider must be callable")
        if (
            isinstance(timeout, bool)
            or not isinstance(timeout, (int, float))
            or not math.isfinite(timeout)
            or timeout <= 0
        ):
            raise ValueError("timeout must be finite and positive")
        if type(max_response_bytes) is not int or not 1 <= max_response_bytes <= 16_777_216:
            raise ValueError("max_response_bytes must be an integer from 1 to 16777216")
        if ssl_context is not None:
            if not isinstance(ssl_context, ssl.SSLContext):
                raise ValueError("ssl_context must be an ssl.SSLContext")
            if parsed.scheme != "https":
                raise ValueError("ssl_context requires an https base_url")
        self._base_url = parsed
        self._token = token
        self._token_provider = token_provider
        self._timeout = float(timeout)
        self._max_response_bytes = max_response_bytes
        self._opener = _decision_opener(ssl_context)

    def __repr__(self) -> str:
        # Never include the credential.
        return f"DecisionClient(base_url={self._base_url.geturl()!r}, timeout={self._timeout!r})"

    __str__ = __repr__

    def check(
        self,
        scope_id: str,
        subject: Ref,
        resource: Ref,
        action: str,
        field: Optional[str] = None,
    ) -> Outcome:
        """Run one check. Raises ``ValueError`` only for invalid local input, before any I/O.

        Returns ``Allowed``, ``Denied``, ``NoDecision`` or ``Unavailable``; pass the result to
        ``enforce`` to fail closed. An ``Allowed`` never fences a later SQL write.
        """
        scope = _scope(scope_id)
        check = _check_body(DecisionCheck(subject, resource, action, field), "check")
        body = _envelope(check=check)
        exchanged = self._exchange(f"/v1/scopes/{scope}/decisions:check", body)
        if isinstance(exchanged, Unavailable):
            return exchanged
        try:
            return _parse_single(*exchanged)
        except _Violation as violation:
            return Unavailable(f"protocol violation: {violation}", violation)

    def check_batch(self, scope_id: str, checks: Sequence[BatchInput]) -> BatchOutcome:
        """Run 1..100 checks with unique ids in one request.

        ``checks`` holds ``BatchCheck`` values or ``(id, DecisionCheck)`` pairs. Raises
        ``ValueError`` only for invalid local input, before any I/O. Item results must be exactly
        the requested ids in input order, or the whole batch is ``Unavailable``.
        """
        scope = _scope(scope_id)
        if isinstance(checks, (str, bytes)) or not isinstance(checks, Sequence):
            raise ValueError("checks must be a sequence")
        if not 1 <= len(checks) <= _MAX_BATCH:
            raise ValueError(f"checks must hold 1 to {_MAX_BATCH} items")
        ids: List[str] = []
        items: List[Dict[str, Any]] = []
        for index, entry in enumerate(checks):
            where = f"checks[{index}]"
            if isinstance(entry, BatchCheck):
                item_id, check = entry.id, entry.check
            elif isinstance(entry, tuple) and len(entry) == 2:
                item_id, check = entry
            else:
                raise ValueError(f"{where} must be a BatchCheck or an (id, DecisionCheck) pair")
            if type(item_id) is not str or _ITEM_ID.fullmatch(item_id) is None:
                raise ValueError(f"{where}.id must match [A-Za-z0-9._-]{{1,64}}")
            if item_id in ids:
                raise ValueError(f"{where}.id duplicates an earlier id")
            ids.append(item_id)
            items.append({"id": item_id, "check": _check_body(check, f"{where}.check")})
        requested = tuple(ids)
        body = _envelope(checks=items)
        exchanged = self._exchange(f"/v1/scopes/{scope}/decisions:checkBatch", body)
        if isinstance(exchanged, Unavailable):
            return BatchOutcome(ids=requested, refusal=exchanged)
        try:
            return _parse_batch(requested, *exchanged)
        except _Violation as violation:
            refusal = Unavailable(f"protocol violation: {violation}", violation)
            return BatchOutcome(ids=requested, refusal=refusal)

    def _bearer(self) -> Union[str, Unavailable]:
        if self._token is not None:
            return self._token
        try:
            token = cast(Callable[[], str], self._token_provider)()
        except Exception as error:
            return Unavailable("token provider failed", error)
        if not _valid_token(token):
            return Unavailable("token provider returned an invalid token")
        return token

    def _exchange(
        self, path: str, body: Mapping[str, Any]
    ) -> Union[Tuple[int, Any, bytes], Unavailable]:
        token = self._bearer()
        if isinstance(token, Unavailable):
            return token
        url = self._base_url._replace(path=self._base_url.path + path).geturl()
        data = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        request = _Request(
            url,
            data=data,
            method="POST",
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": MEDIA_TYPE,
                "Accept": MEDIA_TYPE,
            },
        )
        try:
            status, headers, raw, final_url = self._attempt(request)
        except TimeoutError as error:
            return Unavailable("deadline exceeded", error)
        except _RedirectRefused as error:
            return Unavailable("redirect refused", error)
        except _Oversized as error:
            return Unavailable("response too large", error)
        except Exception as error:
            return Unavailable(f"transport failure ({type(error).__name__})", error)
        if final_url is not None and final_url != url:
            return Unavailable("redirect refused")
        return status, headers, raw

    def _attempt(self, request: _Request) -> Tuple[int, Any, bytes, Optional[str]]:
        """One attempt that returns within the timeout or raises.

        Socket timeouts apply to each blocking operation, so a server that drips bytes could
        otherwise hold the caller. The blocking I/O runs in a short-lived daemon thread; the caller
        waits at most ``timeout``, then shuts down the attempt's socket and abandons its result.
        """
        attempt_deadline = time.monotonic() + self._timeout
        tracker = _Attempt(attempt_deadline)
        request.rolebook_attempt = tracker
        outcome: Dict[str, Any] = {}
        limit = self._max_response_bytes

        def run() -> None:
            try:
                try:
                    response = self._opener.open(request, timeout=tracker.remaining())
                except HTTPError as http_error:
                    response = http_error
                with response:
                    raw = response.read(limit + 1)
                    completed = time.monotonic()
                    if completed >= attempt_deadline:
                        raise _deadline_exceeded()
                    if len(raw) > limit:
                        raise _Oversized(f"response exceeds {limit} bytes")
                    # http.client returns a short body, rather than raising, when the
                    # connection closes before Content-Length bytes arrive.
                    missing = getattr(response, "length", None)
                    if isinstance(missing, int) and missing > 0:
                        raise IncompleteRead(raw, missing)
                    geturl = getattr(response, "geturl", None)
                    outcome["result"] = (
                        completed,
                        response.code,
                        response.headers,
                        raw,
                        geturl() if callable(geturl) else None,
                    )
            except BaseException as error:  # delivered to the calling thread below
                if time.monotonic() >= attempt_deadline and isinstance(
                    error, (OSError, HTTPException)
                ):
                    error = _deadline_exceeded()
                outcome["error"] = error

        worker = threading.Thread(target=run, name="rolebook-decision-http", daemon=True)
        worker.start()
        try:
            worker.join(max(0.0, attempt_deadline - time.monotonic()))
        except BaseException:
            tracker.abort()
            raise
        # Snapshot before shutdown, which can let the worker finish with a partial body.
        alive = worker.is_alive()
        result = outcome.get("result")
        error = outcome.get("error")
        if alive:
            tracker.abort()
        if result is not None:
            completed, status, headers, raw, final_url = result
            if completed < attempt_deadline:
                return status, headers, raw, final_url
        elif error is not None:
            raise error
        raise _deadline_exceeded()


class _Oversized(Exception):
    pass


def _valid_token(token: object) -> bool:
    return (
        type(token) is str
        and len(token) <= _MAX_TOKEN_BYTES
        and _TOKEN.fullmatch(token) is not None
    )
