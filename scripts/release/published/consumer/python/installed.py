"""Prints what is installed beside this interpreter, and where it came from."""

import json
import sys
from importlib.metadata import distribution, distributions
from importlib.resources import files

import rolebook
from rolebook._validation import SCHEMAS, valid

# The client reads this contract from the wheel. It has to accept a right answer and refuse one that
# contradicts itself, so an empty or altered schema does not pass.
RESULT = SCHEMAS["AuthorizeResult"]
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
            "contract": valid({"allowed": True, "code": "ALLOWED"}, RESULT)
            and not valid({"allowed": True, "code": "FORBIDDEN"}, RESULT),
        }
    )
)
