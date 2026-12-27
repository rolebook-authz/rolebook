#!/bin/sh
set -eu
cd "$(dirname "$0")"
set -- src tests verify_package.py ../../examples/http/python/sharing.py \
    ../../scripts/release/published/consumer/python ../../scripts/release/published/container/stage.py
python -m ruff check --config pyproject.toml "$@"
python -m ruff format --config pyproject.toml --check "$@"
python -m mypy src
python -m unittest discover -s tests -v
python -m build --no-isolation
python verify_package.py
