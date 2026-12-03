import contextlib
import io
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

from firmware.fetch_repos import apply_repo_patch, clone_or_update_repo


class PatchApplicationTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="stackchan-patch-test-")
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)
        self.repository = self.directory / "source"
        self.repository.mkdir()
        self.git("init", "-q")
        # Fixture commits must not invoke the user's hooks or signing setup.
        self.git("config", "core.hooksPath", "/dev/null")
        self.git("config", "commit.gpgsign", "false")
        self.git("config", "user.name", "Patch test")
        self.git("config", "user.email", "patch-test@example.invalid")
        self.original = {
            "first.txt": "".join(f"line {i}\n" for i in range(30)),
            "second.txt": "original second file\n",
        }
        self.updated = {
            "first.txt": self.original["first.txt"].replace("line 2\n", "patched line 2\n"),
            "second.txt": "patched second file\n",
        }
        self.write_files(self.original)
        self.git("add", "first.txt", "second.txt")
        self.git("commit", "-qm", "test: create patch fixture")
        self.ref = self.git("rev-parse", "HEAD").stdout.strip()
        self.write_files(self.updated)
        self.patch = self.directory / "change.patch"
        self.patch.write_text(
            self.git("diff", "--no-ext-diff", "--no-textconv").stdout,
            encoding="utf-8",
        )
        self.write_files(self.original)

    def git(self, *arguments, repository=None):
        return subprocess.run(
            ["git", "-C", str(repository or self.repository), *arguments],
            check=True,
            capture_output=True,
            text=True,
        )

    def write_files(self, contents):
        for name, text in contents.items():
            (self.repository / name).write_text(text, encoding="utf-8")

    def contents(self):
        return {
            name: (self.repository / name).read_text(encoding="utf-8")
            for name in self.original
        }

    def apply(self):
        with contextlib.redirect_stdout(io.StringIO()):
            apply_repo_patch(str(self.repository), str(self.patch))

    def test_applies_a_clean_patch_without_staging_changes(self):
        self.apply()
        self.assertEqual(self.contents(), self.updated)
        self.assertEqual(self.git("diff", "--cached").stdout, "")

    def test_already_applied_patch_is_a_successful_no_op(self):
        self.apply()
        before = self.git("diff").stdout
        self.apply()
        self.assertEqual(self.contents(), self.updated)
        self.assertEqual(self.git("diff").stdout, before)

    def test_conflict_does_not_apply_other_files(self):
        (self.repository / "second.txt").write_text("local conflict\n", encoding="utf-8")
        before = self.contents()
        with self.assertRaisesRegex(RuntimeError, "incompatible or only partially applied"):
            self.apply()
        self.assertEqual(self.contents(), before)

    def test_partial_application_is_rejected_without_further_changes(self):
        (self.repository / "first.txt").write_text(self.updated["first.txt"], encoding="utf-8")
        before = self.contents()
        with self.assertRaisesRegex(RuntimeError, "incompatible or only partially applied"):
            self.apply()
        self.assertEqual(self.contents(), before)

    def test_preserves_unrelated_worktree_index_and_untracked_changes(self):
        (self.repository / "first.txt").write_text(
            self.original["first.txt"].replace("line 27\n", "local line 27\n"),
            encoding="utf-8",
        )
        (self.repository / "staged.txt").write_text("staged change\n", encoding="utf-8")
        self.git("add", "staged.txt")
        (self.repository / "untracked.txt").write_text("keep me\n", encoding="utf-8")
        index_before = self.git("diff", "--cached").stdout
        self.apply()
        self.apply()
        self.assertEqual(
            self.contents()["first.txt"],
            self.updated["first.txt"].replace("line 27\n", "local line 27\n"),
        )
        self.assertEqual(self.contents()["second.txt"], self.updated["second.txt"])
        self.assertEqual(self.git("diff", "--cached").stdout, index_before)
        self.assertEqual((self.repository / "untracked.txt").read_text(), "keep me\n")

    def test_missing_patch_is_an_error(self):
        self.patch.unlink()
        with self.assertRaisesRegex(RuntimeError, "Patch file not found"):
            self.apply()
        self.assertEqual(self.contents(), self.original)

    def test_empty_and_malformed_patches_are_errors(self):
        for content in ("", "not a patch\n"):
            with self.subTest(content=content):
                self.patch.write_text(content, encoding="utf-8")
                with self.assertRaises(RuntimeError):
                    self.apply()
                self.assertEqual(self.contents(), self.original)

    def test_clone_and_repeat_fetch_apply_patch_idempotently(self):
        checkout = self.directory / "checkout"
        for _ in range(2):
            with contextlib.redirect_stdout(io.StringIO()):
                clone_or_update_repo(
                    str(self.repository), str(checkout), self.ref, patch_path=str(self.patch)
                )
            for name, expected in self.updated.items():
                self.assertEqual((checkout / name).read_text(), expected)

    def test_script_exits_nonzero_on_patch_mismatch_and_preserves_checkout(self):
        checkout = self.directory / "checkout"
        self.git("clone", "-q", str(self.repository), str(checkout))
        (checkout / "second.txt").write_text("local conflict\n", encoding="utf-8")
        script = self.directory / "fetch_repos.py"
        shutil.copyfile(Path(__file__).parents[1] / "fetch_repos.py", script)
        (self.directory / "repos.json").write_text(
            json.dumps([{
                "url": str(self.repository),
                "path": "checkout",
                "branch": self.ref,
                "patch": "change.patch",
            }]),
            encoding="utf-8",
        )
        result = subprocess.run(
            [sys.executable, "-B", str(script)], capture_output=True, text=True
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("incompatible or only partially applied", result.stderr)
        self.assertEqual((checkout / "first.txt").read_text(), self.original["first.txt"])
        self.assertEqual((checkout / "second.txt").read_text(), "local conflict\n")


if __name__ == "__main__":
    unittest.main()
