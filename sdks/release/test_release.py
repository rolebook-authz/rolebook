import hashlib
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

from release import (
    REPOSITORY,
    prepare,
    publish,
    require_first_parent,
    tags,
    validate_identity,
    verify,
)

VERSION = "0.1.0"
COMMIT = "a" * 40


class FakeGitHub:
    def __init__(self, refs=None, existing_release=None, fail_upload=False):
        self.refs = refs or {}
        self.existing_release = existing_release
        self.fail_upload = fail_upload
        self.calls = []

    def request(self, method, path, data=None, file=None):
        self.calls.append((method, path, data))
        if method == "GET":
            if path.startswith("git/ref/tags/"):
                return self.refs.get(path.removeprefix("git/ref/tags/"))
            if path == "releases?per_page=100&page=1":
                return [{"tag_name": "other"}] * 100 if self.existing_release else []
            if path == "releases?per_page=100&page=2":
                return [self.existing_release]
            raise AssertionError(f"Unexpected GET {path}")
        if path == "releases":
            return {
                "id": 12,
                "upload_url": "https://uploads.github.com/test{?name}",
                "html_url": "https://example.test/release",
            }
        if file and self.fail_upload:
            raise RuntimeError("Upload failed")
        return {}


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.output = Path(self.temp.name) / "assets"
        self.output.mkdir()
        names = [
            f"rolebook-{VERSION}-py3-none-any.whl",
            f"rolebook-{VERSION}.tar.gz",
            f"rolebook-{VERSION}.crate",
        ]
        assets = {}
        for name in names:
            data = name.encode()
            (self.output / name).write_bytes(data)
            assets[name] = hashlib.sha256(data).hexdigest()
        (self.output / "release.json").write_text(
            json.dumps(
                {
                    "repository": REPOSITORY,
                    "version": VERSION,
                    "commit": COMMIT,
                    "assets": assets,
                }
            )
        )
        (self.output / "SHA256SUMS").write_text(
            "".join(f"{sha}  {name}\n" for name, sha in sorted(assets.items()))
        )

    def test_only_valid_zero_major_versions_and_full_shas(self):
        validate_identity(VERSION, COMMIT)
        for value in ["v0.1.0", "0.01.0", "1.0.0", "0.1.0;echo bad", "0.1.0-rc.1"]:
            with self.assertRaises(ValueError):
                validate_identity(value, COMMIT)
        with self.assertRaises(ValueError):
            validate_identity(VERSION, "qa")

    def test_release_source_must_be_on_the_first_parent_chain(self):
        def git(*args):
            return subprocess.check_output(["git", *args], cwd=self.temp.name, text=True).strip()

        git("init", "-q")
        git("config", "user.name", "Fixture")
        git("config", "user.email", "fixture@example.test")
        tree = git("write-tree")
        base = git("commit-tree", tree, "-m", "Base")
        side = git("commit-tree", tree, "-p", base, "-m", "Intermediate")
        tip = git("commit-tree", tree, "-p", side, "-m", "Final")
        merge = git("commit-tree", tree, "-p", base, "-p", tip, "-m", "Merge")
        git("update-ref", "refs/remotes/origin/main", merge)
        for commit in [base, merge]:
            require_first_parent(commit, self.temp.name)
        for commit in [side, tip]:
            with self.assertRaisesRegex(ValueError, "first-parent"):
                require_first_parent(commit, self.temp.name)

    def test_tampered_artifact_prevents_all_api_calls(self):
        (self.output / f"rolebook-{VERSION}.crate").write_text("changed")
        api = FakeGitHub()
        with self.assertRaises(ValueError):
            publish(self.output, VERSION, COMMIT, api)
        self.assertEqual(api.calls, [])

    def test_wrong_identity_extra_assets_and_checksums_are_rejected(self):
        with self.assertRaises(ValueError):
            verify(self.output, VERSION, "b" * 40)
        extra = self.output / "unintended-file"
        extra.touch()
        with self.assertRaises(ValueError):
            verify(self.output, VERSION, COMMIT)
        extra.unlink()
        (self.output / "SHA256SUMS").write_text("wrong")
        with self.assertRaises(ValueError):
            verify(self.output, VERSION, COMMIT)

    def test_conflicting_last_tag_prevents_any_write(self):
        api = FakeGitHub({tags(VERSION)[-1]: {"object": {"type": "commit", "sha": "b" * 40}}})
        with self.assertRaises(ValueError):
            publish(self.output, VERSION, COMMIT, api)
        self.assertTrue(all(method == "GET" for method, _, _ in api.calls))

    def test_draft_on_second_page_prevents_any_write(self):
        api = FakeGitHub(existing_release={"tag_name": tags(VERSION)[0], "draft": True})
        with self.assertRaises(ValueError):
            publish(self.output, VERSION, COMMIT, api)
        self.assertTrue(all(method == "GET" for method, _, _ in api.calls))

    def test_publish_tags_draft_assets_then_finalize(self):
        api = FakeGitHub()
        publish(self.output, VERSION, COMMIT, api)
        writes = [(method, path, data) for method, path, data in api.calls if method != "GET"]
        self.assertEqual(
            [data["ref"] for _, path, data in writes if path == "git/refs"],
            ["refs/tags/" + tag for tag in tags(VERSION)],
        )
        self.assertTrue(next(data for _, path, data in writes if path == "releases")["draft"])
        self.assertEqual(
            len([path for _, path, _ in writes if path.startswith("https://uploads")]),
            5,
        )
        self.assertEqual(
            writes[-1],
            ("PATCH", "releases/12", {"draft": False, "make_latest": "false"}),
        )

    def test_existing_matching_tag_is_not_recreated(self):
        api = FakeGitHub({tags(VERSION)[0]: {"object": {"type": "commit", "sha": COMMIT}}})
        publish(self.output, VERSION, COMMIT, api)
        self.assertEqual(
            len([1 for method, path, _ in api.calls if method == "POST" and path == "git/refs"]),
            3,
        )

    def test_failed_upload_does_not_finalize_draft(self):
        api = FakeGitHub(fail_upload=True)
        with self.assertRaises(RuntimeError):
            publish(self.output, VERSION, COMMIT, api)
        self.assertFalse(any(method == "PATCH" for method, _, _ in api.calls))

    def test_prepare_rejects_version_mismatch_before_creating_output(self):
        root = Path(self.temp.name) / "source"
        (root / "sdks/python").mkdir(parents=True)
        (root / "sdks/python/pyproject.toml").write_text(
            '[project]\nname="rolebook"\nversion="0.2.0"\n'
        )
        destination = root / "release-assets"
        with self.assertRaises(ValueError):
            prepare(root, destination, VERSION, COMMIT)
        self.assertFalse(destination.exists())


if __name__ == "__main__":
    unittest.main()
