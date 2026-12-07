"""Exercise the built wheel in an isolated install, without the source checkout on sys.path."""

import subprocess
import sys
import tempfile
from pathlib import Path

wheels = list((Path(__file__).resolve().parent / "dist").glob("rolebook-*-py3-none-any.whl"))
if len(wheels) != 1:
    raise RuntimeError("Expected exactly one built wheel; clean dist before building")
wheel = wheels[0]
with tempfile.TemporaryDirectory(prefix="rolebook-wheel-") as target:
    subprocess.run(
        [
            sys.executable,
            "-m",
            "pip",
            "install",
            "--no-index",
            "--no-deps",
            "--target",
            target,
            str(wheel),
        ],
        check=True,
        stdout=subprocess.PIPE,
    )
    subprocess.run(
        [
            sys.executable,
            "-I",
            "-c",
            """
import sys
sys.path.insert(0, sys.argv[1])
from importlib.resources import files
from rolebook import SharingClient
from rolebook._validation import SCHEMAS, valid
assert files('rolebook').joinpath('py.typed').is_file()
assert valid({'allowed': True, 'code': 'ALLOWED'}, SCHEMAS['AuthorizeResult'])
SharingClient('https://example.test/api')
print('Installed wheel: imports, bundled contract, and py.typed OK')
""",
            target,
        ],
        check=True,
    )
