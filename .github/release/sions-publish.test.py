"""Offline publisher checks: python .github/release/sions-publish.test.py.

Requires Bash, jq, OpenSSL and GNU timeout (as on the Ubuntu publish runner).
gh/npm and the clock are replaced; this never contacts GitHub or npm.
On Windows set BASH_EXE to Git's bash.exe and put jq.exe on PATH.
"""

import base64
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest


SCRIPT = Path(__file__).with_name("sions-publish.sh").resolve()
VERSION = "0.1.46"


def mock(tool, args):
    root = Path(os.environ["MOCK_ROOT"])
    state = json.loads((root / "state.json").read_text())
    clock = int((root / "clock").read_text())

    def save():
        (root / "state.json").write_text(json.dumps(state))

    def log(event):
        with (root / "events.jsonl").open("a") as file:
            file.write(json.dumps(event) + "\n")

    if tool == "date":
        assert args == ["+%s"], args
        print(clock)
        return 0
    if tool == "sleep":
        assert args == ["15"], args
        # Accelerate only the clock, not the publisher's actual timeout values.
        (root / "clock").write_text(str(clock + 300))
        return 0
    if tool == "gh":
        assert args == ["api", "repos/mrsions/sionscode/git/ref/heads/main", "--jq", ".object.sha"], args
        state["gh_calls"] = state.get("gh_calls", 0) + 1
        save()
        if state.get("gh_error"):
            log({"tool": tool, "error": True})
            return 1
        moved = state["gh_calls"] >= state.get("main_after", 99999) or clock >= state.get("advance_at", 99999)
        print("new-main" if moved else "tested-main")
        log({"tool": tool, "moved": moved})
        return 0

    assert tool == "npm", tool
    if args[0] == "publish":
        assert args[2:] == ["--tag", "latest", "--access", "public", "--ignore-scripts",
                            "--fetch-retries=0", "--fetch-timeout=90000"], args
        name = Path(args[1]).name.removesuffix(f"-{VERSION}.tgz")
        log({"tool": "publish", "name": name, "clock": clock})
        if name in state["published"]:
            print("mock immutable version conflict", file=sys.stderr)
            return 1
        if not state.get("reject"):
            state["published"].append(name)
        save()
        if state.get("publish_error") or state.get("reject"):
            print("mock publish response error", file=sys.stderr)
            return 1
        return 0

    assert args[0] == "view", args
    assert args[2:] == ["--json", "--prefer-online", "--fetch-retries=0", "--fetch-timeout=15000"], args
    name, version = args[1].split("@")
    assert version == VERSION
    delay = state.get("wrapper_delay", state.get("delay", 0)) if name == "sionscode" else state.get("delay", 0)
    present = name in state["published"] and clock >= delay
    log({"tool": "view", "name": name, "present": present, "clock": clock})
    if state.get("lookup_error") or not present:
        print(json.dumps({"error": {"code": state.get("lookup_error", "E404")}}))
        return 1
    if state.get("malformed"):
        print("not metadata")
        return 0
    digest = state["integrity"][name]
    if state.get("mismatch") == name:
        digest = "sha512-different-artifact"
    metadata = {"name": name, "version": "wrong" if state.get("wrong_version") else VERSION,
                "dist": {} if state.get("missing_integrity") else {"integrity": digest}}
    print(json.dumps(metadata))
    return 0


class Publisher(unittest.TestCase):
    def run_case(self, *, count=2, existing=False, **options):
        with tempfile.TemporaryDirectory(prefix="sions-publish-", dir=os.environ.get("SIONS_TEST_TMP")) as temporary:
            root = Path(temporary)
            targets = [f"sions-linux-test-{index}" for index in range(count)]
            packages = targets + ["sionscode"]
            output = root / "dist" / "sions-npm"
            output.mkdir(parents=True)
            digests = {}
            for name in packages:
                manifest = {"name": name, "version": VERSION}
                if name == "sionscode":
                    manifest["optionalDependencies"] = {target: VERSION for target in targets}
                    if options.pop("nonexact", False):
                        manifest["optionalDependencies"][targets[0]] = "^" + VERSION
                data = json.dumps(manifest).encode()
                path = output / f"{name}-{VERSION}.tgz"
                with tarfile.open(path, "w:gz") as archive:
                    info = tarfile.TarInfo("package/package.json")
                    info.size = len(data)
                    archive.addfile(info, io.BytesIO(data))
                digests[name] = "sha512-" + base64.b64encode(hashlib.sha512(path.read_bytes()).digest()).decode()
            state = {"published": packages[:] if existing else [], "integrity": digests, **options}
            (root / "state.json").write_text(json.dumps(state))
            (root / "clock").write_text("0")
            (root / "events.jsonl").touch()
            bin_dir = root / "bin"
            bin_dir.mkdir()
            if os.name == "nt":
                # Native Windows jq otherwise writes CRLF to Bash command substitutions.
                jq = shutil.which("jq")
                self.assertTrue(jq, "jq is required")
                (bin_dir / "jq").write_text(f'#!/bin/sh\nexec "{Path(jq).as_posix()}" -b "$@"\n', newline="\n")
            for tool in ["gh", "npm", "date", "sleep"]:
                path = bin_dir / tool
                path.write_text(f'#!/bin/sh\nexec "{Path(sys.executable).as_posix()}" "{Path(__file__).resolve().as_posix()}" --mock {tool} "$@"\n', newline="\n")
                path.chmod(0o755)
            bash = os.environ.get("BASH_EXE") or shutil.which("bash")
            self.assertTrue(bash, "Bash is required")
            # Set PATH inside Bash: Windows PATH separators differ from Bash's.
            environment = {**os.environ, "MOCK_ROOT": root.as_posix(), "OPENCODE_VERSION": VERSION,
                           "GITHUB_REPOSITORY": "mrsions/sionscode", "GITHUB_SHA": "tested-main",
                           "GITHUB_OUTPUT": (root / "output").as_posix()}
            command = ('mock_bin="$MOCK_ROOT/bin"; '
                       'if command -v cygpath >/dev/null; then mock_bin=$(cygpath -u "$mock_bin"); fi; '
                       'export PATH="$mock_bin:$PATH"; '
                       'test "$(command -v gh)" = "$mock_bin/gh" || exit 99; '
                       'test "$(command -v npm)" = "$mock_bin/npm" || exit 99; exec bash "$1"')
            result = subprocess.run([bash, "-c", command, "test", SCRIPT.as_posix()], cwd=root,
                                    env=environment, capture_output=True, text=True, timeout=180)
            events = [json.loads(line) for line in (root / "events.jsonl").read_text().splitlines()]
            self.assertTrue(any(event["tool"] == "gh" for event in events), result.stdout + result.stderr)
            outputs = (root / "output").read_text() if (root / "output").exists() else ""
            # This invariant applies to every scenario, not only the happy path.
            uploads = [event["name"] for event in events if event["tool"] == "publish"]
            self.assertEqual(len(uploads), len(set(uploads)), result.stdout + result.stderr)
            for index, event in enumerate(events):
                if event["tool"] == "publish" and event["name"] == "sionscode":
                    verified = {item["name"] for item in events[:index] if item["tool"] == "view" and item["present"]}
                    self.assertTrue(set(targets) <= verified, events)
            return result, uploads, events, outputs

    def assert_success(self, result):
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_normal_twelve_platforms(self):
        result, uploads, _, _ = self.run_case(count=12)
        self.assert_success(result)
        self.assertEqual(len(uploads), 13)
        self.assertEqual(uploads[-1], "sionscode")

    def test_visibility_after_twenty_minutes(self):
        result, uploads, events, _ = self.run_case(delay=1200)
        self.assert_success(result)
        self.assertEqual(len(uploads), 3)
        self.assertGreaterEqual(next(item["clock"] for item in events if item["tool"] == "publish" and item["name"] == "sionscode"), 1200)

    def test_deadline_blocks_wrapper(self):
        result, uploads, _, _ = self.run_case(delay=3600)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("sionscode", uploads)
        self.assertIn("deadline exceeded", result.stdout)

    def test_same_artifacts_rerun_without_upload(self):
        result, uploads, _, _ = self.run_case(existing=True)
        self.assert_success(result)
        self.assertEqual(uploads, [])

    def test_partial_rerun(self):
        result, uploads, _, _ = self.run_case(published=["sions-linux-test-0"])
        self.assert_success(result)
        self.assertEqual(uploads, ["sions-linux-test-1", "sionscode"])

    def test_ambiguous_publish_response_not_retried(self):
        result, uploads, _, _ = self.run_case(publish_error=True, delay=1200)
        self.assert_success(result)
        self.assertEqual(len(uploads), 3)

    def test_hidden_existing_versions_conflict_then_verify(self):
        result, uploads, _, _ = self.run_case(existing=True, delay=1200)
        self.assert_success(result)
        self.assertEqual(uploads, ["sions-linux-test-0", "sions-linux-test-1"])
        self.assertIn("without reupload", result.stdout)

    def test_hidden_conflicting_artifact_blocks_wrapper(self):
        result, uploads, _, _ = self.run_case(existing=True, delay=1200, mismatch="sions-linux-test-0")
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("sionscode", uploads)
        self.assertIn("integrity differs", result.stdout)

    def test_wrapper_shares_deadline(self):
        result, uploads, events, _ = self.run_case(delay=1200, wrapper_delay=3600)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(uploads[-1], "sionscode")
        self.assertLessEqual(max(event.get("clock", 0) for event in events), 2700)
        self.assertIn("deadline exceeded", result.stdout)

    def test_rejected_upload_blocks_wrapper(self):
        result, uploads, _, _ = self.run_case(reject=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("sionscode", uploads)

    def test_metadata_errors_fail_closed(self):
        for options in [{"lookup_error": "E401"}, {"lookup_error": "E503"},
                        {"mismatch": "sions-linux-test-0"}, {"wrong_version": True},
                        {"missing_integrity": True}, {"malformed": True}]:
            with self.subTest(options=options):
                result, uploads, _, _ = self.run_case(existing=True, **options)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(uploads, [])

    def test_wrapper_conflict_not_skipped(self):
        result, uploads, _, _ = self.run_case(existing=True, mismatch="sionscode")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(uploads, [])

    def test_main_movement(self):
        for options in [{"main_after": 1}, {"main_after": 3}, {"main_after": 7},
                        {"advance_at": 600, "delay": 1200}]:
            with self.subTest(options=options):
                result, uploads, _, output = self.run_case(**options)
                self.assert_success(result)
                self.assertNotIn("sionscode", uploads)
                self.assertIn("superseded=true", output)

    def test_main_lookup_failure(self):
        result, uploads, _, _ = self.run_case(gh_error=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(uploads, [])

    def test_nonexact_dependency_blocks_every_upload(self):
        result, uploads, _, _ = self.run_case(nonexact=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(uploads, [])

    def test_workflow_budget(self):
        workflow = SCRIPT.parent.parent / "workflows" / "sions-npm.yml"
        publish = workflow.read_text().split("  publish:\n", 1)[1].split("  result:\n", 1)[0]
        self.assertIn("timeout-minutes: 60", publish)


if __name__ == "__main__":
    if sys.argv[1:2] == ["--mock"]:
        sys.stdout.reconfigure(newline="\n")
        sys.exit(mock(sys.argv[2], sys.argv[3:]))
    unittest.main(verbosity=2)
