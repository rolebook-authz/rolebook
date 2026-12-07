#!/bin/sh
set -eu
cd "$(dirname "$0")"
python -m ruff check --config pyproject.toml src tests verify_package.py ../../examples/http/python/sharing.py
python -m ruff format --config pyproject.toml --check src tests verify_package.py ../../examples/http/python/sharing.py
python -m mypy src
python -m unittest discover -s tests -v
python -m build --no-isolation
python verify_package.py
