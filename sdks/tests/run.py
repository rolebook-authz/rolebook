"""Run SDK tests against the real Sharing HTTP handler on an ephemeral loopback port.

Build core, packages/sharing and packages/http first. Requires Bun and the selected language toolchain.
"""

import argparse
import os
from pathlib import Path
import selectors
import subprocess
import sys


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--language", choices=("python", "go", "rust"), required=True)
    parser.add_argument("--recipes", action="store_true", help="Run framework recipe tests instead of SDK tests")
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[2]
    server = subprocess.Popen(
        ["bun", "run", str(root / "sdks/tests/server.ts")],
        cwd=root, stdout=subprocess.PIPE, text=True,
    )
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(server.stdout, selectors.EVENT_READ)
            if not selector.select(timeout=20):
                raise RuntimeError("The SDK fixture server did not start within 20 seconds")
        url = server.stdout.readline().strip()
        if not url.startswith("http://127.0.0.1:"):
            raise RuntimeError("The SDK fixture server did not report a loopback URL")
        environment = dict(os.environ, ROLEBOOK_TEST_URL=url, PYTHONDONTWRITEBYTECODE="1")
        if args.language == "python":
            environment["PYTHONPATH"] = str(root / "sdks/python/src")
            command = [sys.executable, "-m", "unittest", "discover", "-s",
                       "examples/http/python" if args.recipes else "sdks/python/tests", "-v"]
            cwd = root
        elif args.language == "go":
            command = ["go", "test", "-count=1"]
            if args.recipes:
                command.append("-race")
            command.append("./...")
            cwd = root / ("examples/http/go" if args.recipes else "sdks/go")
        else:
            command = ["cargo", "test", "--locked"]
            cwd = root / ("examples/http/rust" if args.recipes else "sdks/rust")
        status = subprocess.run(command, cwd=cwd, env=environment, timeout=180).returncode
        if status or args.recipes:
            return status
        # The program that the published SDK check runs has to work with this client.
        consumer = ["bun", str(root / "sdks/tests/published-consumer.ts"), args.language]
        environment = dict(os.environ, PYTHON=sys.executable)
        return subprocess.run(consumer, cwd=root, env=environment, timeout=300).returncode
    finally:
        server.terminate()
        try:
            server.wait(timeout=5)
        except subprocess.TimeoutExpired:
            server.kill()
            server.wait()
        server.stdout.close()


if __name__ == "__main__":
    sys.exit(main())
