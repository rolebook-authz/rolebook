"""Build a checked release manifest and publish SDK assets to GitHub, never registries."""

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

try:
    import tomllib
except ImportError:
    import tomli as tomllib

REPOSITORY = "rolebook-authz/rolebook"


def validate_identity(version, commit):
    if not re.fullmatch(r"0\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)", version):
        raise ValueError("Expected a stable 0.x.y SDK version (no leading v)")
    if not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise ValueError("Expected a full lowercase commit SHA")


def require_first_parent(commit, cwd=None):
    history = subprocess.check_output(
        ["git", "rev-list", "--first-parent", "origin/main"], cwd=cwd, text=True
    )
    if commit not in history.splitlines():
        raise ValueError("Expected a first-parent revision of origin/main")


def tags(version):
    return [f"sdk/v{version}"] + [f"sdks/{sdk}/v{version}" for sdk in ("python", "go", "rust")]


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def prepare(root, output, version, commit):
    validate_identity(version, commit)
    for file, section in [
        ("sdks/python/pyproject.toml", "project"),
        ("sdks/rust/Cargo.toml", "package"),
    ]:
        package = tomllib.loads((root / file).read_text())[section]
        if package["name"] != "rolebook" or package["version"] != version:
            raise ValueError(f"{file} must declare rolebook {version}")
    module = (root / "sdks/go/go.mod").read_text().splitlines()[0]
    if module != f"module github.com/{REPOSITORY}/sdks/go":
        raise ValueError("Unexpected Go module path")
    if output.exists():
        raise ValueError("Output directory must be new; never reuse stale release artifacts")
    output.mkdir(parents=True)
    sources = [
        root / f"sdks/python/dist/rolebook-{version}-py3-none-any.whl",
        root / f"sdks/python/dist/rolebook-{version}.tar.gz",
        Path(os.environ.get("CARGO_TARGET_DIR", root / "sdks/rust/target"))
        / f"package/rolebook-{version}.crate",
    ]
    assets = {}
    for source in sources:
        if not source.is_file():
            raise ValueError(f"Missing release artifact: {source}")
        target = output / source.name
        shutil.copyfile(source, target)
        assets[target.name] = digest(target)
    manifest = {
        "repository": REPOSITORY,
        "version": version,
        "commit": commit,
        "assets": assets,
    }
    (output / "release.json").write_text(json.dumps(manifest, indent=2) + "\n")
    (output / "SHA256SUMS").write_text(
        "".join(f"{sha}  {name}\n" for name, sha in sorted(assets.items()))
    )
    return manifest


def verify(output, version, commit):
    validate_identity(version, commit)
    manifest = json.loads((output / "release.json").read_text())
    expected = {
        f"rolebook-{version}-py3-none-any.whl",
        f"rolebook-{version}.tar.gz",
        f"rolebook-{version}.crate",
    }
    if (manifest["repository"], manifest["version"], manifest["commit"]) != (
        REPOSITORY,
        version,
        commit,
    ):
        raise ValueError("Release manifest does not match the requested source")
    if set(manifest["assets"]) != expected or {p.name for p in output.iterdir()} != expected | {
        "release.json",
        "SHA256SUMS",
    }:
        raise ValueError("Unexpected release asset set")
    for name, sha in manifest["assets"].items():
        if not re.fullmatch(r"[0-9a-f]{64}", sha) or digest(output / name) != sha:
            raise ValueError(f"Release artifact hash mismatch: {name}")
    sums = "".join(f"{sha}  {name}\n" for name, sha in sorted(manifest["assets"].items()))
    if (output / "SHA256SUMS").read_text() != sums:
        raise ValueError("Checksum file does not match the manifest")
    return manifest


class GitHub:
    def __init__(self):
        self.token = os.environ["GH_TOKEN"]

    def request(self, method, path, data=None, file=None):
        url = (
            path
            if path.startswith("https://uploads.github.com/")
            else f"https://api.github.com/repos/{REPOSITORY}/{path}"
        )
        body = (
            file.read_bytes() if file else (json.dumps(data).encode() if data is not None else None)
        )
        request = urllib.request.Request(
            url,
            data=body,
            method=method,
            headers={
                "Authorization": f"Bearer {self.token}",
                "Accept": "application/vnd.github+json",
                "Content-Type": "application/octet-stream" if file else "application/json",
                "User-Agent": "rolebook-sdk-release",
                "X-GitHub-Api-Version": "2022-11-28",
            },
        )
        try:
            with urllib.request.urlopen(request, timeout=120) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            if method == "GET" and error.code == 404:
                return None
            raise RuntimeError(
                f"GitHub {method} failed with HTTP {error.code}; inspect the draft release before retrying"
            ) from None


def publish(output, version, commit, github):
    verify(output, version, commit)
    release_tags = tags(version)
    # Check every ref before creating any: an existing version is never moved or overwritten.
    missing = []
    for tag in release_tags:
        ref = github.request("GET", "git/ref/tags/" + urllib.parse.quote(tag, safe="/"))
        if ref is None:
            missing.append(tag)
        elif ref["object"]["type"] != "commit" or ref["object"]["sha"] != commit:
            raise ValueError(
                f"Existing tag {tag} is not a lightweight tag at {commit}; refusing to change it"
            )
    page = 1
    while True:
        releases = github.request("GET", f"releases?per_page=100&page={page}")
        if any(item["tag_name"] == release_tags[0] for item in releases):
            raise ValueError(
                "Release already exists; inspect the published assets or incomplete draft"
            )
        if len(releases) < 100:
            break
        page += 1
    for tag in missing:
        github.request("POST", "git/refs", {"ref": f"refs/tags/{tag}", "sha": commit})
    release = github.request(
        "POST",
        "releases",
        {
            "tag_name": release_tags[0],
            "target_commitish": commit,
            "name": f"Rolebook SDKs {version}",
            "draft": True,
            "make_latest": "false",
            "body": f"Python, Go and Rust SDKs {version}.\n\nSource: `{commit}`.\n\n"
            "Install instructions: `sdks/RELEASING.md` at this tag. Assets and source inherit repository visibility. "
            "No PyPI or crates.io publication. Verify downloads with SHA256SUMS.",
        },
    )
    upload = release["upload_url"].split("{", 1)[0]
    for path in sorted(output.iterdir()):
        github.request("POST", upload + "?name=" + urllib.parse.quote(path.name), file=path)
    github.request("PATCH", f"releases/{release['id']}", {"draft": False, "make_latest": "false"})
    return release["html_url"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["prepare", "verify", "publish"])
    parser.add_argument("--version", required=True)
    parser.add_argument("--commit", required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[2]
    if args.command == "prepare":
        head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()
        if head != args.commit:
            raise ValueError("Checkout does not match release commit")
        prepare(root, args.output, args.version, args.commit)
    elif args.command == "verify":
        verify(args.output, args.version, args.commit)
    else:
        print(publish(args.output, args.version, args.commit, GitHub()))


if __name__ == "__main__":
    main()
