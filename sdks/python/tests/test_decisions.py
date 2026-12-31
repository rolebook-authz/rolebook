import json
import shutil
import ssl
import subprocess
import tempfile
import threading
import time
import unittest
from http.client import HTTPMessage, IncompleteRead
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import MagicMock, patch

from test_client import DripServer, FakeClock

from rolebook import (
    DecisionAllowed,
    DecisionClient,
    DecisionDenied,
    DecisionNoDecision,
    DecisionRefused,
    DecisionUnavailable,
    SharingClient,
    TransportError,
)
from rolebook.decisions import BatchCheck, BatchOutcome, DecisionCheck, enforce

CORPUS = json.loads(
    (Path(__file__).resolve().parent / "../../conformance/decision-service-v1.json").read_text(
        encoding="utf-8"
    )
)
MEDIA = CORPUS["mediaType"]
TOKEN = CORPUS["client"]["token"]
TIMEOUT = CORPUS["client"]["timeoutMs"] / 1000
OUTCOMES = {
    "allowed": DecisionAllowed,
    "denied": DecisionDenied,
    "no_decision": DecisionNoDecision,
    "unavailable": DecisionUnavailable,
}
USER = {"type": "user", "id": "alice"}
PROJECT = {"type": "project", "id": "p1"}
ALLOWED_BODY = json.dumps(
    {
        "kind": "decision",
        "allowed": True,
        "code": "ALLOWED",
        "policy": {
            "modelId": "model-main",
            "policyGeneration": "policy-1",
            "digest": "9f2c" + "0" * 56 + "1a2b",
        },
        "consistency": {
            "kind": "captured_inputs",
            "observedAtMs": 1800000000000,
            "evaluatedAtMs": 1800000000004,
        },
        "requestId": "a5000000000000000000000000000001",
    }
)
OK_HEADERS = {
    "content-type": MEDIA,
    "cache-control": "no-store",
    "x-request-id": "a5000000000000000000000000000001",
}


class Stub:
    """A loopback server that records each request and answers with one canned response."""

    def __init__(self, status, headers, body, delay_ms=0, tls=None):
        self.requests = []
        stub = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                stub.requests.append(
                    {
                        "method": "POST",
                        "path": self.path,
                        "headers": {k.lower(): v for k, v in self.headers.items()},
                        "body": self.rfile.read(length),
                    }
                )
                self.reply()

            def do_GET(self):
                stub.requests.append({"method": "GET", "path": self.path})
                self.reply()

            def reply(self):
                if delay_ms:
                    time.sleep(delay_ms / 1000)
                payload = body.encode("utf-8")
                try:
                    self.send_response(status)
                    for name, value in headers.items():
                        self.send_header(name, value)
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                except OSError:
                    pass

            def log_message(self, *args):
                pass

        class Server(ThreadingHTTPServer):
            daemon_threads = True

            def handle_error(self, request, client_address):
                pass

        self.server = Server(("127.0.0.1", 0), Handler)
        scheme = "http"
        if tls is not None:
            self.server.socket = tls.wrap_socket(self.server.socket, server_side=True)
            scheme = "https"
        self.url = f"{scheme}://127.0.0.1:{self.server.server_address[1]}"
        self.thread = threading.Thread(
            target=self.server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        self.thread.start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def decision_check(value):
    return DecisionCheck(value["subject"], value["resource"], value["action"], value.get("field"))


def run(client, vector):
    check = vector["input"]
    if vector["operation"] == "check":
        single = check["check"]
        return client.check(
            vector["scopeId"],
            single["subject"],
            single["resource"],
            single["action"],
            single.get("field"),
        )
    return client.check_batch(
        vector["scopeId"],
        [BatchCheck(item["id"], decision_check(item["check"])) for item in check["checks"]],
    )


class ConformanceTests(unittest.TestCase):
    def assert_outcome(self, outcome, expected):
        self.assertIsInstance(outcome, OUTCOMES[expected["outcome"]])
        if "code" in expected:
            self.assertEqual(outcome.code, expected["code"])
        if "error" in expected:
            self.assertEqual(outcome.error, expected["error"])
        if "status" in expected:
            self.assertEqual(outcome.status, expected["status"])
        if expected["outcome"] in ("allowed", "denied", "no_decision"):
            self.assertEqual(outcome.request_id, expected.get("requestId"))
        if "observedAtMs" in expected:
            self.assertEqual(outcome.observed_at_ms, expected["observedAtMs"])
        if "evaluatedAtMs" in expected:
            self.assertEqual(outcome.evaluated_at_ms, expected["evaluatedAtMs"])

    def test_vectors(self):
        self.assertEqual(CORPUS["version"], 1)
        self.assertEqual(CORPUS["contract"], "rolebook/decision-service/v1")
        for vector in CORPUS["vectors"]:
            with self.subTest(vector["name"]):
                response = vector["response"]
                stub = Stub(
                    response["status"],
                    response["headers"],
                    response["body"],
                    response.get("delayMs", 0),
                )
                self.addCleanup(stub.close)
                client = DecisionClient(stub.url, token=TOKEN, timeout=TIMEOUT)
                outcome = run(client, vector)

                self.assertEqual(len(stub.requests), 1)
                request = stub.requests[0]
                wanted = vector["expectedRequest"]
                self.assertEqual(request["method"], wanted["method"])
                self.assertEqual(request["path"], wanted["path"])
                self.assertEqual(request["headers"]["authorization"], f"Bearer {TOKEN}")
                self.assertEqual(request["headers"]["content-type"], MEDIA)
                self.assertEqual(request["headers"]["accept"], MEDIA)
                self.assertEqual(json.loads(request["body"]), wanted["body"])

                expected = vector["expected"]
                verdict = vector["enforce"]
                if vector["operation"] == "check":
                    self.assert_outcome(outcome, expected)
                    if verdict == "permit":
                        self.assertIs(enforce(outcome), outcome)
                    else:
                        with self.assertRaises(DecisionRefused):
                            enforce(outcome)
                    continue

                self.assertIsInstance(outcome, BatchOutcome)
                if expected["outcome"] == "batch":
                    self.assertIsNone(outcome.refusal)
                    self.assertEqual(outcome.request_id, expected["requestId"])
                    self.assertEqual(
                        [item.id for item in outcome.results],
                        [item["id"] for item in expected["results"]],
                    )
                    for item, wanted_item in zip(outcome.results, expected["results"]):
                        self.assertEqual(item.outcome, outcome.outcome(item.id))
                        if wanted_item["outcome"] == "no_decision":
                            self.assertIsInstance(item.outcome, DecisionNoDecision)
                            self.assertEqual(item.outcome.error, wanted_item["error"])
                            self.assertIsNone(item.outcome.status)
                            self.assertEqual(item.outcome.request_id, expected["requestId"])
                        else:
                            self.assertIsInstance(item.outcome, OUTCOMES[wanted_item["outcome"]])
                            self.assertEqual(item.outcome.code, wanted_item["code"])
                            self.assertEqual(item.outcome.request_id, expected["requestId"])
                else:
                    self.assertEqual(outcome.results, ())
                    self.assert_outcome(outcome.refusal, expected)
                for item_id, item_verdict in verdict.items():
                    if item_verdict == "permit":
                        self.assertIsInstance(outcome.enforce_item(item_id), DecisionAllowed)
                    else:
                        with self.assertRaises(DecisionRefused):
                            outcome.enforce_item(item_id)
                if all(value == "permit" for value in verdict.values()):
                    self.assertEqual(len(outcome.enforce_all()), len(verdict))
                else:
                    with self.assertRaises(DecisionRefused):
                        outcome.enforce_all()

    def test_invalid_inputs_are_refused_locally(self):
        stub = Stub(200, OK_HEADERS, ALLOWED_BODY)
        self.addCleanup(stub.close)
        provider = MagicMock(return_value=TOKEN)
        client = DecisionClient(stub.url, token_provider=provider, timeout=TIMEOUT)
        for vector in CORPUS["invalidInputs"]:
            with self.subTest(vector["name"]):
                with self.assertRaises(ValueError):
                    run(client, vector)
        provider.assert_not_called()
        self.assertEqual(stub.requests, [])


def loopback_tls():
    """A throwaway self-signed certificate for 127.0.0.1: (server context, trusting client context)."""
    directory = tempfile.mkdtemp()
    cert, key = f"{directory}/cert.pem", f"{directory}/key.pem"
    subprocess.run(
        [
            "openssl",
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "1",
            "-subj",
            "/CN=127.0.0.1",
            "-addext",
            "subjectAltName=IP:127.0.0.1",
            "-addext",
            "basicConstraints=critical,CA:TRUE",
            "-keyout",
            key,
            "-out",
            cert,
        ],
        check=True,
        capture_output=True,
    )
    server = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server.load_cert_chain(cert, key)
    client = ssl.create_default_context(cafile=cert)
    shutil.rmtree(directory)
    return server, client


class DeadlineTests(unittest.TestCase):
    def assert_deadline(self, outcome):
        self.assertIsInstance(outcome, DecisionUnavailable)
        self.assertEqual(outcome.cause, "deadline exceeded")
        self.assertIsInstance(outcome.exception, TimeoutError)

    def test_slow_header_and_body_drips_hit_the_attempt_deadline(self):
        body = ALLOWED_BODY.encode()
        head = b"HTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n" % len(body)
        for stage, chunks in (
            ("headers", [bytes([byte]) for byte in head] + [body]),
            ("body", [head] + [bytes([byte]) for byte in body]),
        ):
            with self.subTest(stage=stage):
                server = DripServer(chunks, 0.05)
                self.addCleanup(server.close)
                client = DecisionClient(server.url, token=TOKEN, timeout=0.3)
                started = time.monotonic()
                self.assert_deadline(client.check("acme", USER, PROJECT, "read"))
                self.assertLess(time.monotonic() - started, 1.0)

    def test_deadline_interrupts_partial_proxy_connect_headers(self):
        for sharing in (False, True):
            with self.subTest(sharing=sharing):
                chunks = [b"HTTP/1.1 200 OK\r\nX-Drip: "] + [b"x"] * 100
                proxy = DripServer(chunks, 0.03)
                self.addCleanup(proxy.close)
                workers = []
                thread = threading.Thread

                def worker(*args, **kwargs):
                    workers.append(thread(*args, **kwargs))
                    return workers[-1]

                with (
                    patch.dict("os.environ", {"https_proxy": proxy.url, "no_proxy": ""}),
                    patch("threading.Thread", side_effect=worker),
                ):
                    url = "https://service.example.test"
                    started = time.monotonic()
                    if sharing:
                        with self.assertRaises(TransportError) as raised:
                            SharingClient(url, timeout=0.3).authorize(PROJECT, "read")
                        self.assertIsInstance(raised.exception.cause, TimeoutError)
                    else:
                        client = DecisionClient(url, token=TOKEN, timeout=0.3)
                        self.assert_deadline(client.check("acme", USER, PROJECT, "read"))

                self.assertLess(time.monotonic() - started, 1.0)
                self.assertTrue(proxy.request.startswith(b"CONNECT service.example.test:443 "))
                self.assertEqual(len(workers), 1)
                workers[0].join(1)
                self.assertFalse(workers[0].is_alive())
                self.assertTrue(proxy.disconnected.wait(1), "proxy socket still open")

    def timed_check(self, startup=0.0, read_seconds=0.0, error=None, oversized=False):
        # Run the worker inline so a late read always finishes before the caller checks it.
        clock = FakeClock()
        client = DecisionClient("https://example.test", token=TOKEN, timeout=1.0)
        client._opener = MagicMock()
        response = client._opener.open.return_value
        response.__enter__.return_value = response
        response.code = 200
        response.geturl.return_value = None
        response.headers = HTTPMessage()
        for name, value in OK_HEADERS.items():
            response.headers[name] = value

        def read(size):
            clock.advance(read_seconds)
            if error is not None:
                raise error
            if oversized:
                return b"x" * size
            return ALLOWED_BODY.encode()

        response.read.side_effect = read
        worker = MagicMock()
        worker.is_alive.return_value = False

        def create_thread(target, **kwargs):
            def start():
                clock.advance(startup)
                target()

            worker.start.side_effect = start
            return worker

        with patch("rolebook.client.time", clock), patch("rolebook.decisions.time", clock):
            with patch("rolebook.decisions.threading.Thread", create_thread):
                outcome = client.check("acme", USER, PROJECT, "read")
        return outcome, client._opener.open, worker.join

    def test_thread_startup_reduces_socket_and_join_timeouts(self):
        outcome, opener, join = self.timed_check(startup=0.25)
        self.assertIsInstance(outcome, DecisionAllowed)
        self.assertEqual(opener.call_args.kwargs["timeout"], 0.75)
        join.assert_called_once_with(0.75)

    def test_expired_startup_prevents_open_and_clamps_join(self):
        outcome, opener, join = self.timed_check(startup=1.25)
        self.assert_deadline(outcome)
        opener.assert_not_called()
        join.assert_called_once_with(0.0)

    def test_late_body_and_transport_errors_are_deadline_failures(self):
        for error in (None, OSError(), IncompleteRead(b"")):
            with self.subTest(error=error):
                outcome, _, _ = self.timed_check(read_seconds=1.0, error=error)
                self.assert_deadline(outcome)

    def test_oversized_body_at_the_deadline_is_a_deadline_failure(self):
        outcome, _, _ = self.timed_check(read_seconds=1.0, oversized=True)
        self.assert_deadline(outcome)


class ClientTests(unittest.TestCase):
    def stub(self, status=200, headers=None, body=ALLOWED_BODY, delay_ms=0, tls=None):
        stub = Stub(status, OK_HEADERS if headers is None else headers, body, delay_ms, tls)
        self.addCleanup(stub.close)
        return stub

    def assert_redirect_never_reaches_target(self, make_client, tls=None):
        """Every redirect status, to a target that would answer Allowed, sends it zero requests."""
        target = self.stub(tls=tls)
        for status in (301, 302, 303, 307, 308):
            with self.subTest(status=status):
                location = target.url + "/v1/scopes/acme/decisions:check"
                redirect = self.stub(status, {"location": location}, "", tls=tls)
                client = make_client(redirect.url)
                outcome = client.check("acme", USER, PROJECT, "read")
                self.assertIsInstance(outcome, DecisionUnavailable)
                # 308 reaches the redirect handler only on Python 3.11+; earlier it is refused
                # as a 3xx protocol violation. Either way nothing follows it.
                self.assertIn("redirect refused", outcome.cause)
                with self.assertRaises(DecisionRefused):
                    enforce(outcome)
                batch = client.check_batch("acme", [("a", DecisionCheck(USER, PROJECT, "read"))])
                self.assertIsInstance(batch.refusal, DecisionUnavailable)
                self.assertEqual(len(redirect.requests), 2)
        self.assertEqual(target.requests, [])

    def test_redirect_never_followed_by_the_default_client(self):
        self.assert_redirect_never_reaches_target(
            lambda url: DecisionClient(url, token=TOKEN, timeout=TIMEOUT)
        )

    @unittest.skipUnless(shutil.which("openssl"), "openssl is needed to mint a loopback cert")
    def test_redirect_never_followed_with_a_custom_ssl_context(self):
        server_tls, client_tls = loopback_tls()
        # The context really is used: the same loopback server answers Allowed through it.
        allowed = self.stub(tls=server_tls)
        client = DecisionClient(allowed.url, token=TOKEN, timeout=2, ssl_context=client_tls)
        self.assertIsInstance(client.check("acme", USER, PROJECT, "read"), DecisionAllowed)
        self.assert_redirect_never_reaches_target(
            lambda url: DecisionClient(url, token=TOKEN, timeout=2, ssl_context=client_tls),
            tls=server_tls,
        )

    def test_no_opener_can_be_injected(self):
        from urllib.request import HTTPRedirectHandler, build_opener

        with self.assertRaises(TypeError):
            DecisionClient(
                "https://decisions.example.test",
                token=TOKEN,
                opener=build_opener(HTTPRedirectHandler()),
            )

    def test_ssl_context_is_validated(self):
        with self.assertRaises(ValueError):
            DecisionClient("https://decisions.example.test", token=TOKEN, ssl_context="tls")
        with self.assertRaises(ValueError):
            DecisionClient(
                "http://decisions.example.test",
                token=TOKEN,
                ssl_context=ssl.create_default_context(),
            )

    def test_oversized_response_is_unavailable(self):
        stub = self.stub()
        client = DecisionClient(stub.url, token=TOKEN, timeout=TIMEOUT, max_response_bytes=64)
        outcome = client.check("acme", USER, PROJECT, "read")
        self.assertIsInstance(outcome, DecisionUnavailable)
        self.assertEqual(outcome.cause, "response too large")

    def test_token_provider_failure_fails_closed_without_sending(self):
        stub = self.stub()

        def broken():
            raise RuntimeError("vault down")

        for provider in (broken, lambda: "", lambda: "bad token", lambda: None):
            client = DecisionClient(stub.url, token_provider=provider, timeout=TIMEOUT)
            outcome = client.check("acme", USER, PROJECT, "read")
            self.assertIsInstance(outcome, DecisionUnavailable)
            batch = client.check_batch("acme", [("a", DecisionCheck(USER, PROJECT, "read"))])
            self.assertIsInstance(batch.refusal, DecisionUnavailable)
            with self.assertRaises(DecisionRefused):
                batch.enforce_all()
        self.assertEqual(stub.requests, [])

    def test_token_provider_is_called_per_request(self):
        stub = self.stub()
        tokens = iter(["first", "second"])
        client = DecisionClient(stub.url, token_provider=lambda: next(tokens), timeout=TIMEOUT)
        self.assertIsInstance(client.check("acme", USER, PROJECT, "read"), DecisionAllowed)
        self.assertIsInstance(client.check("acme", USER, PROJECT, "read"), DecisionAllowed)
        auth = [request["headers"]["authorization"] for request in stub.requests]
        self.assertEqual(auth, ["Bearer first", "Bearer second"])

    def test_connection_refused_is_unavailable(self):
        stub = self.stub()
        url = stub.url
        stub.close()
        client = DecisionClient(url, token=TOKEN, timeout=TIMEOUT)
        self.assertIsInstance(client.check("acme", USER, PROJECT, "read"), DecisionUnavailable)

    def test_field_is_omitted_when_none(self):
        stub = self.stub()
        client = DecisionClient(stub.url, token=TOKEN, timeout=TIMEOUT)
        client.check("acme", USER, PROJECT, "read", None)
        self.assertNotIn("field", json.loads(stub.requests[0]["body"])["check"])

    def test_duplicate_response_header_is_unavailable(self):
        stub = self.stub(headers={**OK_HEADERS})

        class Headers(dict):
            def items(self):
                return list(super().items()) + [("cache-control", "no-store")]

        stub_dup = self.stub(headers=Headers(OK_HEADERS))
        for url, kind in ((stub.url, DecisionAllowed), (stub_dup.url, DecisionUnavailable)):
            client = DecisionClient(url, token=TOKEN, timeout=TIMEOUT)
            self.assertIsInstance(client.check("acme", USER, PROJECT, "read"), kind)

    def test_token_never_in_repr(self):
        client = DecisionClient("https://decisions.example.test", token="s3cret-token")
        self.assertNotIn("s3cret", repr(client))
        self.assertNotIn("s3cret", str(client))

    def test_constructor_validation(self):
        for suffix in ("#", "?", "/v1/scopes/alpha/decisions:check#"):
            with self.assertRaises(ValueError):
                DecisionClient("https://example.test" + suffix, token=TOKEN)
        with self.assertRaises(ValueError):
            DecisionClient("https://decisions.example.test")
        with self.assertRaises(ValueError):
            DecisionClient("https://decisions.example.test", token="a", token_provider=lambda: "a")
        with self.assertRaises(ValueError):
            DecisionClient("https://decisions.example.test", token="has space")
        with self.assertRaises(ValueError):
            DecisionClient("ftp://decisions.example.test", token="a")
        with self.assertRaises(ValueError):
            DecisionClient("https://user:pw@decisions.example.test", token="a")
        with self.assertRaises(ValueError):
            DecisionClient("https://decisions.example.test", token="a", timeout=0)

    def test_invalid_refs_and_actions_are_refused_locally(self):
        stub = self.stub()
        client = DecisionClient(stub.url, token=TOKEN, timeout=TIMEOUT)
        bad_calls = [
            (USER, {"type": "project"}, "read", None),
            (USER, {"type": "project", "id": ""}, "read", None),
            (USER, {"type": "project", "id": "x" * 129}, "read", None),
            ({"type": "user", "id": "alice", "extra": "1"}, PROJECT, "read", None),
            (USER, PROJECT, "", None),
            (USER, PROJECT, "read", ""),
            (USER, PROJECT, "read\ud800", None),
        ]
        for subject, resource, action, field in bad_calls:
            with self.assertRaises(ValueError):
                client.check("acme", subject, resource, action, field)
        with self.assertRaises(ValueError):
            client.check_batch("acme", [("a", "not a check")])
        self.assertEqual(stub.requests, [])

    def test_enforce_refuses_non_outcomes(self):
        for value in (None, True, "ALLOWED", DecisionDenied):
            with self.assertRaises(DecisionRefused):
                enforce(value)

    def test_enforce_all_refuses_an_empty_batch(self):
        with self.assertRaises(DecisionRefused) as raised:
            BatchOutcome(ids=()).enforce_all()
        self.assertIsNone(raised.exception.outcome)
        self.assertIn("empty batch", str(raised.exception))
        refusal = DecisionUnavailable("deadline exceeded")
        with self.assertRaises(DecisionRefused) as raised:
            BatchOutcome(ids=(), refusal=refusal).enforce_all()
        self.assertIs(raised.exception.outcome, refusal)

    def test_unknown_batch_item_id(self):
        stub = self.stub()
        client = DecisionClient(stub.url, token=TOKEN, timeout=TIMEOUT)
        outcome = client.check_batch("acme", [("a", DecisionCheck(USER, PROJECT, "read"))])
        with self.assertRaises(KeyError):
            outcome.enforce_item("zz")


if __name__ == "__main__":
    unittest.main()
