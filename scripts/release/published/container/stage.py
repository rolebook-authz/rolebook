"""Runs one SDK stage inside its container and prints the result as the only line on stdout.

The Python, Go and Rust images all have a Python 3 for this file. It uses only the standard library.
The driver decides what to run and judges the results. This file proves the isolation, runs the
commands within their limits and answers the client from a stub on the same loopback interface.
"""

import json
import os
import re
import selectors
import signal
import socket
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from socketserver import TCPServer

# What the pinned images set, besides what Docker and the driver set.
ALLOWED_ENV = {
    "PATH", "HOME", "HOSTNAME", "LC_CTYPE",
    "GPG_KEY", "PYTHON_VERSION", "PYTHON_SHA256",
    "GOLANG_VERSION", "GOTOOLCHAIN", "GOPATH",
    "RUSTUP_HOME", "CARGO_HOME", "RUST_VERSION",
}  # fmt: skip
SYSTEM_MOUNTS = re.compile(r"/|/(proc|dev|sys)(/.*)?|/etc/(resolv\.conf|hostname|hosts)|/tmp")
CAPABILITIES = ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb")
MAX_OUTPUT = 1024 * 1024
MAX_BODY = 64 * 1024


def isolation_faults(found, mounts):
    """Names what is wrong with the surroundings, or nothing when they are isolated."""
    fields = dict(re.findall(r"^(\w+):\s*(\S+)$", found["status"], re.M))
    mounted = [line.split(" ")[4] for line in found["mountinfo"].splitlines() if line]
    faults = {
        "root user": found["uid"] == 0,
        "capabilities": any(not re.fullmatch("0+", fields.get(name, "")) for name in CAPABILITIES),
        "new privileges": fields.get("NoNewPrivs") != "1",
        "mounts": not set(mounts) <= set(mounted)
        or any(m not in mounts and not SYSTEM_MOUNTS.fullmatch(m) for m in mounted),
        "network interfaces": any(name != "lo" for name in found["interfaces"]),
        "environment": not set(found["env"]) <= ALLOWED_ENV,
        "Docker socket": found["docker_socket"],
        "writable inputs": bool(found["writable"]),
        "network access": bool(found["reachable"]),
    }
    return [name for name, wrong in faults.items() if wrong]


def can_write(directory):
    try:
        with open(os.path.join(directory, ".write-probe"), "w"):
            return True
    except OSError:
        return False


def connects(address):
    try:
        with socket.create_connection(address, timeout=2):
            return True
    except OSError:
        return False


def resolves(name):
    try:
        return bool(socket.getaddrinfo(name, 443))
    except OSError:
        return False


def is_up(interface):
    """The kernel can add tunnel interfaces that are down to every network namespace."""
    try:
        with open(f"/sys/class/net/{interface}/flags") as flags:
            return bool(int(flags.read(), 16) & 1)
    except OSError:
        return True


def inspect_surroundings(
    read_only,
    process="/proc/self",
    sockets=("/var/run/docker.sock", "/run/docker.sock"),
    address=("1.1.1.1", 443),
    name="github.com",
):
    with open(f"{process}/status") as status, open(f"{process}/mountinfo") as mountinfo:
        return {
            "uid": os.getuid(),
            "status": status.read(),
            "mountinfo": mountinfo.read(),
            "interfaces": [name for _, name in socket.if_nameindex() if is_up(name)],
            "env": list(os.environ),
            "docker_socket": any(os.path.exists(path) for path in sockets),
            "writable": [path for path in read_only if can_write(path)],
            "reachable": [
                kind
                for kind, reached in (("tcp", connects(address)), ("dns", resolves(name)))
                if reached
            ],
        }


def run(argv, cwd, env, timeout, max_output=MAX_OUTPUT):
    """Runs a command in its own process group, and ends the group on timeout or excess output."""
    child = subprocess.Popen(
        argv,
        cwd=cwd,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=True,
    )
    chunks = {child.stdout: [], child.stderr: []}
    deadline = time.monotonic() + timeout
    size = 0
    timed_out = truncated = False
    with selectors.DefaultSelector() as selector:
        for stream in chunks:
            selector.register(stream, selectors.EVENT_READ)
        while selector.get_map() and not truncated:
            ready = selector.select(max(0, deadline - time.monotonic()))
            if time.monotonic() >= deadline:
                timed_out = True
                break
            for key, _ in ready:
                data = os.read(key.fd, 65536)
                size += len(data)
                if size > max_output:
                    truncated = True
                elif data:
                    chunks[key.fileobj].append(data)
                else:
                    selector.unregister(key.fileobj)
    if not timed_out and not truncated:
        try:
            child.wait(max(0, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            timed_out = True
    try:
        # Also ends what a finished command left running.
        os.killpg(child.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    child.wait()
    child.stdout.close()
    child.stderr.close()
    return {
        "status": child.returncode if child.returncode >= 0 else None,
        "stdout": b"".join(chunks[child.stdout]).decode("utf-8", "replace"),
        "stderr": b"".join(chunks[child.stderr]).decode("utf-8", "replace"),
        "timedOut": timed_out,
        "truncated": truncated,
    }


class Stub(ThreadingHTTPServer):
    """Answers each request on loopback with the next recorded response and keeps what was sent."""

    daemon_threads = True
    drain_seconds = 3

    def __init__(self, responses):
        super().__init__(("127.0.0.1", 0), Handler)
        self.responses = responses
        self.requests = []
        self.lock = threading.Lock()
        self.pending = set()
        self.drained = threading.Condition()
        self.failed = threading.Event()
        self.timed_out = threading.Event()

    def server_bind(self):
        # HTTPServer would look up the name of the address, which needs a resolver.
        TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address

    @property
    def url(self):
        return f"http://127.0.0.1:{self.server_port}"

    def __enter__(self):
        threading.Thread(target=self.serve_forever, args=(0.05,), daemon=True).start()
        return self

    def process_request(self, request, client_address):
        # Register synchronously, before the worker can start or be delayed.
        with self.drained:
            self.pending.add(request)
        super().process_request(request, client_address)

    def shutdown_request(self, request):
        try:
            super().shutdown_request(request)
        finally:
            with self.drained:
                self.pending.discard(request)
                if not self.pending:
                    self.drained.notify_all()

    def handle_error(self, request, client_address):
        # Never accept incomplete evidence or print arbitrary client details.
        self.failed.set()

    def __exit__(self, *_):
        self.shutdown()
        deadline = time.monotonic() + self.drain_seconds
        try:
            # The client has exited, but the accept loop may have stopped with connections queued.
            self.socket.setblocking(False)
            while True:
                if time.monotonic() >= deadline:
                    raise TimeoutError
                try:
                    request, address = self.get_request()
                except BlockingIOError:
                    break
                except ConnectionAbortedError:
                    self.failed.set()
                    continue
                try:
                    self.process_request(request, address)
                except Exception:
                    self.shutdown_request(request)
                    raise
        finally:
            self.server_close()
        # server_close does not join daemon handlers. Bound the wait across all of them.
        with self.drained:
            if not self.drained.wait_for(lambda: not self.pending, deadline - time.monotonic()):
                raise TimeoutError


def request_body(raw):
    """Keep member order irrelevant, but reject repeated names before a dict loses them."""

    def unique(pairs):
        obj = dict(pairs)
        if len(obj) != len(pairs):
            raise ValueError("duplicate member")
        return obj

    try:
        body = json.loads(raw.decode("utf-8"), object_pairs_hook=unique)
        # Non-finite numbers would make the stage report itself invalid JSON.
        json.dumps(body, allow_nan=False)
        return body
    except (ValueError, RecursionError):
        return None


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 30

    def log_error(self, format, *args):
        # handle_one_request logs and swallows socket timeouts before handle_error sees them.
        # Ordinary HTTP errors are already recorded by send_error.
        # Before Python 3.10, socket.timeout was distinct from TimeoutError.
        if isinstance(sys.exc_info()[1], socket.timeout):
            self.server.timed_out.set()

    def send_error(self, code, message=None, explain=None):
        # Malformed requests and unsupported methods bypass answer(). They still count.
        with self.server.lock:
            self.server.requests.append({"error": code})
        super().send_error(code, message, explain)

    def answer(self):
        # Reserve the slot before reading a body that might stall or never arrive.
        with self.server.lock:
            index = len(self.server.requests)
            self.server.requests.append(None)
        length = self.headers.get("Content-Length", "0")
        size = int(length) if re.fullmatch("[0-9]{1,6}", length) else MAX_BODY + 1
        body = self.rfile.read(size) if size <= MAX_BODY else b""
        if size <= MAX_BODY and len(body) != size:
            # The harness may have killed the client mid-write. Keep the incomplete slot.
            self.close_connection = True
            return
        with self.server.lock:
            self.server.requests[index] = {
                "method": self.command,
                # BaseHTTPRequestHandler collapses leading slashes in self.path.
                "path": self.requestline.split()[1],
                "headers": [[name.lower(), value] for name, value in self.headers.items()],
                "body": request_body(body),
            }
        recorded = self.server.responses
        # A request too many gets no usable answer. The driver refuses the run because of it.
        response = recorded[index] if index < len(recorded) else {"status": 500}
        payload = response.get("body", "").encode()
        self.send_response_only(response["status"])
        for name, value in response.get("headers", {}).items():
            self.send_header(name, value)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    do_GET = do_HEAD = do_POST = do_PUT = do_PATCH = do_DELETE = do_OPTIONS = answer

    def log_message(self, format, *args):
        pass


def run_commands(commands, url=""):
    """Runs the commands in order and stops at the first that does not succeed."""
    results = {}
    for command in commands:
        argv = [url if argument == "{stub}" else argument for argument in command["argv"]]
        result = run(argv, command["cwd"], command["env"], command["timeoutMs"] / 1000)
        results[command["id"]] = result
        if result["status"] != 0 or result["timedOut"] or result["truncated"]:
            break
    return results


def main(path="/inputs/request.json"):
    with open(path, encoding="utf-8") as file:
        request = json.load(file)
    isolation = request.get("isolation")
    if isolation:
        found = inspect_surroundings(["/", *isolation["readOnly"]])
        if isolation_faults(found, isolation["mounts"]):
            return {"ok": False, "reason": "ISOLATION_UNPROVEN"}
    responses = request.get("responses")
    if not responses:
        return {
            "ok": True,
            "value": {"commands": run_commands(request["commands"]), "requests": []},
        }

    # A handler can fail writing back to an exited client after recording a bad request.
    # Preserve both kinds of evidence for the contract check, even on a drain timeout.
    value = {}
    try:
        with Stub(responses) as stub:
            value["commands"] = run_commands(request["commands"], stub.url)
    except Exception as error:
        if "commands" not in value:
            raise
        value["stubError"] = "STAGE_TIMEOUT" if isinstance(error, TimeoutError) else "STAGE_CRASHED"
    else:
        if stub.timed_out.is_set():
            value["stubError"] = "STAGE_TIMEOUT"
        elif stub.failed.is_set():
            value["stubError"] = "STAGE_CRASHED"
    with stub.lock:
        value["requests"] = list(stub.requests)
    return {"ok": True, "value": value}


if __name__ == "__main__":
    try:
        outcome = main(*sys.argv[1:])
    except Exception:
        # The message could hold a path or output, so only the reason leaves the container.
        outcome = {"ok": False, "reason": "STAGE_CRASHED"}
    print(json.dumps(outcome))
