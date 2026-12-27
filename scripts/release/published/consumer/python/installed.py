"""Prints what is installed beside this interpreter, and where it came from."""

import json
import sys
from importlib.metadata import distribution, distributions
from importlib.resources import files

import rolebook

package = distribution("rolebook")
print(
    json.dumps(
        {
            "python": "{}.{}.{}".format(*sys.version_info[:3]),
            "distributions": sorted(f"{d.metadata['Name']}=={d.version}" for d in distributions()),
            "module": rolebook.__file__,
            # The record pip writes for a local file, with the hash of the wheel it installed.
            "origin": json.loads(package.read_text("direct_url.json") or "null"),
            "typed": files("rolebook").joinpath("py.typed").is_file(),
            "schemas": len(
                json.loads(files("rolebook").joinpath("_schemas.json").read_text("utf-8"))
            ),
        }
    )
)
