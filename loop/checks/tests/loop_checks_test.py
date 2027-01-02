"""Runs the service against stand-ins for GitHub (fake_gh.py, and a git repository) and for a check (fake_check.sh)."""

import fcntl
import getpass
import gzip
import importlib.util
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

here = Path(__file__).parent
program = here.parent / "loop_checks.py"
spec = importlib.util.spec_from_file_location("loop_checks", program)
checks = importlib.util.module_from_spec(spec)
sys.modules["loop_checks"] = checks
spec.loader.exec_module(checks)

REPO = "someone/game"
A, B = "a" * 40, "b" * 40
KEY = f"{REPO} Phones 7"

SETTINGS = """
machine = "Newton"
hide = ["secret-place"]
[[check]]
name = "Phones"
repo = "someone/game"
branch = "trusted"
command = ["tools/check.sh", "run", "{commit}", "--out", "{out}", "{pull}"]
minutes = 5
wait_hours = 1
finished = "status.txt"
private = ["logs/*-boot.log", "load.csv"]
lock = "LOCK"
[check.later]
3 = "GitHub has no app of this commit yet"
4 = "too little memory is free"
"""


def git(folder, *args):
    named = ("-c", "user.name=Someone", "-c", "user.email=someone@example.com")
    return subprocess.run(["git", "-C", folder, *named, *args], check=True, capture_output=True, text=True).stdout.strip()


def pull(number=7, head=A, labels=("loop-check:Phones",), fork=False, state="open"):
    return {
        "number": number,
        "state": state,
        "title": "$(touch pwned)",
        "head": {"sha": head, "ref": "`id`", "repo": {"id": 2 if fork else 1}},
        "base": {"repo": {"id": 1}},
        "labels": [{"name": label} for label in labels],
    }


class LoopChecksTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.world, self.state = self.root / "world", self.root / "state"
        (self.world / "files").mkdir(parents=True)
        (self.root / "bin").mkdir()
        shutil.copy(here / "fake_gh.py", self.root / "bin/gh")
        self.remote = self.root / "github/someone/game.git"
        self.remote.mkdir(parents=True)
        git(self.remote, "init", "--quiet", "--bare")
        work = self.root / "work"
        (work / "tools").mkdir(parents=True)
        shutil.copy(here / "fake_check.sh", work / "tools/check.sh")
        git(work, "init", "--quiet", "--initial-branch=trusted")
        git(work, "add", ".")
        git(work, "commit", "--quiet", "--message=The trusted tool")
        git(work, "push", "--quiet", self.remote, "trusted")
        self.lock = self.root / "tool-lock"
        self.settings = self.root / "settings.toml"
        self.settings.write_text(SETTINGS.replace("LOCK", str(self.lock)))
        self.env = {
            "WORLD": str(self.world),
            "PATH": f"{self.root / 'bin'}:{os.environ['PATH']}",
            "XDG_STATE_HOME": str(self.state),
            "GIT_CONFIG_COUNT": "1",
            "GIT_CONFIG_KEY_0": f"url.file://{self.root}/github/.insteadOf",
            "GIT_CONFIG_VALUE_0": "https://github.com/",
        }
        change = patch.dict(os.environ, self.env)
        change.start()
        self.addCleanup(change.stop)
        quiet = patch.object(checks, "log")
        quiet.start()
        self.addCleanup(quiet.stop)
        self.pulls(pull())
        self.does("pass")

    def pulls(self, *pulls, file="pulls.json"):
        (self.world / file).write_text(json.dumps(pulls))

    def does(self, what):
        (self.world / "does").write_text(what)

    def lines(self, file):
        path = self.world / file
        return path.read_text().splitlines() if path.exists() else []

    def posted(self):
        """Each status, without its link."""
        statuses = [json.loads(line) for line in self.lines("posted.jsonl")]
        return [(status["commit"], status["state"], status["description"]) for status in statuses]

    def link(self):
        return json.loads(self.lines("posted.jsonl")[-1]).get("target_url")

    def service(self):
        service = checks.Service(checks.read_settings(self.settings), self.state / "loop-checks")
        self.addCleanup(service.lock.close)
        self.addCleanup(lambda: service.run and service.run.stop())
        return service

    def until_started(self, count=1, file="started"):
        for _ in range(200):
            if len(self.lines(file)) >= count:
                return
            time.sleep(0.05)
        self.fail(f"Nothing came in {file}")

    def ran(self, service=None):
        """The one run that is asked for, from its start until its result is posted."""
        service = service or self.service()
        service.step()
        self.assertTrue(service.run.wait(20))
        service.step()
        return service

    def files(self):
        ref = "refs/loop-checks/phones/7"
        listed = git(self.remote, "ls-tree", "-r", "--name-only", ref).splitlines()
        return {name: git(self.remote, "show", f"{ref}:{name}") for name in listed if not name.endswith(".png")}

    def test_a_check_that_passes(self):
        service = self.ran()
        self.assertEqual((self.lines("started"), self.lines("pulls")), ([A], ["7"]))
        commit, state, words = self.posted()[0]
        self.assertEqual((commit, state), (A, "pending"))
        self.assertRegex(words, r"^Running on Newton since \d\d:\d\d UTC$")
        self.assertEqual(self.posted()[1:], [(A, "success", "Passed in 1 min")])
        service.step()
        self.assertEqual((len(self.lines("started")), len(self.posted())), (1, 2))
        self.assertEqual(list((self.state / "loop-checks/runs").iterdir()), [])

    def test_a_check_that_fails(self):
        self.does("fail")
        self.ran()
        self.assertEqual(self.posted()[-1], (A, "failure", "Failed in 1 min"))
        self.assertEqual(self.files()["files/results.txt"], "a step failed")

    def test_a_check_that_never_came_to_its_end_did_not_run(self):
        for does in "cut", "half":
            with self.subTest(does):
                self.does(does)
                head = A if does == "cut" else B
                self.pulls(pull(head=head))
                service = self.service()
                self.ran(service)
                service.lock.close()
                self.assertEqual(
                    self.posted()[-1], (head, "error", "Couldn't run: it stopped before its end, and log.txt says why")
                )

    def test_a_check_that_takes_too_long(self):
        self.does("hang")
        service = self.service()
        service.step()
        self.until_started()
        service.run.began -= 5 * 60
        service.step()
        self.assertEqual(self.posted()[-1], (A, "failure", "Timed out: stopped after 5 min"))
        self.assertEqual(self.lines("stopped"), ["stopped"])
        self.assertIn("log.txt", self.files())

    def test_waits_for_the_app_and_for_room_then_gives_up(self):
        self.does("no-app")
        service = self.ran()
        self.assertEqual(self.posted()[-1], (A, "pending", "Waiting for Newton: GitHub has no app of this commit yet"))
        self.assertIn("Merge the main branch", self.files()["log.txt"])
        commit = git(self.remote, "rev-parse", "refs/loop-checks/phones/7")
        self.assertEqual(self.link(), f"https://github.com/{REPO}/tree/{commit}")
        service.step()
        self.assertEqual(len(self.lines("started")), 1)
        self.does("no-room")
        service.asked[KEY]["next"] = 0
        self.ran(service)
        self.assertEqual(self.posted()[-1], (A, "pending", "Waiting for Newton: too little memory is free"))
        service.asked[KEY].update(next=0, trying=time.time() - 3700)
        self.ran(service)
        self.assertEqual(self.posted()[-1], (A, "error", "Couldn't run in 1 h: too little memory is free"))
        self.assertIn("No room", self.files()["log.txt"])
        commit = git(self.remote, "rev-parse", "refs/loop-checks/phones/7")
        self.assertEqual(self.link(), f"https://github.com/{REPO}/tree/{commit}")
        self.assertEqual(list((self.state / "loop-checks/runs").iterdir()), [])

    def test_the_last_trys_log_stays_linked_until_the_next_run(self):
        self.does("no-app")
        service = self.ran()
        page = self.link()
        self.assertTrue(page)
        with self.lock.open("w") as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            service.asked[KEY]["next"] = 0
            service.step()
            self.assertEqual(self.posted()[-1], (A, "pending", "Waiting for Newton: another run is going there"))
            self.assertEqual(self.link(), page)
            entry = json.loads(json.dumps(service.asked[KEY]))
            self.pulls(pull(labels=()))
            service.step()
            self.assertEqual(self.posted()[-1][1:], ("error", "Couldn't run: its label was taken off"))
            self.assertEqual(self.link(), page)
            self.pulls(pull())
            service.asked[KEY] = {**entry, "trying": time.time() - 3700}
            service.step()
            self.assertEqual(self.posted()[-1][1:], ("error", "Couldn't run in 1 h: another run is going there"))
            self.assertEqual(self.link(), page)

    def test_waits_for_the_tools_own_lock(self):
        with self.lock.open("w") as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            service = self.service()
            service.step()
            self.assertIsNone(service.run)
            self.assertEqual(self.posted(), [(A, "pending", "Waiting for Newton: another run is going there")])
        self.ran(service)
        self.assertEqual(self.posted()[-1], (A, "success", "Passed in 1 min"))

    def test_one_at_a_time_and_only_the_newest_commit_of_one_that_waits(self):
        self.does("hang")
        service = self.service()
        service.step()
        self.until_started()
        self.pulls(pull(), pull(8, B))
        service.step()
        self.assertEqual(self.posted()[-1], (B, "pending", "Waiting for Newton: another check is running there"))
        newer = "c" * 40
        self.pulls(pull(), pull(8, newer))
        service.step()
        self.assertEqual(
            self.posted()[-2:],
            [
                (B, "error", "Couldn't run: a newer commit came"),
                (newer, "pending", "Waiting for Newton: another check is running there"),
            ],
        )
        self.assertEqual(self.lines("started"), [A])
        self.does("pass")
        service.run.stop()
        service.step()
        self.assertTrue(service.run.wait(20))
        self.assertEqual(self.lines("started"), [A, newer])

    def test_a_new_commit_during_a_run_stops_it_and_is_run(self):
        self.does("hang")
        service = self.service()
        service.step()
        self.until_started()
        self.does("pass")
        self.pulls(pull(head=B))
        self.ran(service)
        self.assertEqual(self.lines("stopped"), ["stopped"])
        self.assertEqual(self.lines("started"), [A, B])
        self.assertIn((A, "error", "Couldn't run: a newer commit came"), self.posted())
        self.assertEqual(self.posted()[-1], (B, "success", "Passed in 1 min"))
        self.assertFalse([status for status in self.posted() if status[:2] == (A, "success")])

    def test_a_label_taken_off_stops_the_run_and_put_on_again_asks_again(self):
        self.does("hang")
        service = self.service()
        service.step()
        self.until_started()
        self.pulls(pull(labels=()))
        service.step()
        self.assertIsNone(service.run)
        self.assertEqual(self.posted()[-1], (A, "error", "Couldn't run: its label was taken off"))
        self.does("pass")
        self.pulls(pull())
        self.ran(service)
        self.assertEqual(self.lines("started"), [A, A])
        self.assertEqual(self.posted()[-1], (A, "success", "Passed in 1 min"))

    def test_a_forks_label_runs_and_posts_nothing(self):
        gone = pull(8)
        gone["head"]["repo"] = None
        self.pulls(pull(fork=True), gone)
        self.service().step()
        self.assertEqual((self.lines("started"), self.posted()), ([], []))

    def test_looks_at_the_pull_request_again_right_before_the_run(self):
        for late in pull(fork=True), pull(head=B), pull(labels=()), pull(state="closed"):
            with self.subTest(late):
                self.pulls(late, file="late.json")
                service = self.service()
                service.step()
                service.lock.close()
                self.assertEqual(self.lines("started"), [])

    def test_takes_only_a_whole_commit_and_a_number_from_github(self):
        for odd in {"head": "$(id)"}, {"head": "a" * 39}, {"number": "7; id"}:
            with self.subTest(odd):
                self.pulls(pull(**odd))
                service = self.service()
                service.step()
                service.lock.close()
                self.assertEqual((self.lines("started"), self.posted()), ([], []))

    def test_github_out_of_reach_loses_nothing(self):
        service = self.service()
        service.step()
        self.assertTrue(service.run.wait(20))
        (self.world / "down").touch()
        service.step()
        self.assertEqual(self.posted()[-1][1], "pending")
        service.lock.close()
        (self.world / "down").unlink()
        self.service().step()
        self.assertEqual(self.posted()[-1], (A, "success", "Passed in 1 min"))
        self.assertEqual(self.lines("started"), [A])

    def test_a_run_that_ended_keeps_its_result_and_files_when_the_pull_request_moves_on(self):
        for late in pull(head=B), pull(labels=()), pull(state="closed"):
            with self.subTest(late):
                (self.world / "posted.jsonl").unlink(missing_ok=True)
                self.pulls(pull())
                service = self.service()
                service.step()
                self.assertTrue(service.run.wait(20))
                self.pulls(late)
                service.step()
                self.assertIn((A, "success", "Passed in 1 min"), self.posted())
                self.assertFalse([status for status in self.posted() if status[:2] == (A, "error")])
                results = [json.loads(line) for line in self.lines("posted.jsonl") if '"success"' in line]
                commit = results[0]["target_url"].rpartition("/")[2]
                self.assertEqual(git(self.remote, "show", f"{commit}:files/status.txt"), "0")
                self.pulls()
                service.step()
                service.lock.close()

    def test_a_last_status_is_posted_once_github_is_back(self):
        self.does("hang")
        service = self.service()
        service.step()
        self.until_started()
        self.pulls(pull(labels=()))
        with patch.object(service, "post", side_effect=checks.Trouble("down")):
            service.step()
        service.lock.close()
        service = self.service()
        service.step()
        self.assertEqual(self.posted()[-1], (A, "error", "Couldn't run: its label was taken off"))
        service.step()
        self.assertEqual(len(self.posted()), 2)

    def test_a_commit_asked_for_again_while_github_takes_no_status_gets_its_last_one(self):
        self.does("hang")
        service = self.service()
        service.step()
        self.until_started()
        with patch.object(service, "post", side_effect=checks.Trouble("down")):
            for asked in pull(labels=()), pull(), pull(labels=()):
                self.pulls(asked)
                service.step()
        service.step()
        self.assertEqual(self.posted()[-1], (A, "error", "Couldn't run: its label was taken off"))

    def test_a_stop_right_after_a_first_status_still_owes_the_last_one(self):
        service = self.service()
        post = service.post

        def stopped(*status):
            post(*status)
            sys.exit(0)

        with self.lock.open("w") as held, patch.object(service, "post", side_effect=stopped):
            fcntl.flock(held, fcntl.LOCK_EX)
            self.assertRaises(SystemExit, service.step)
        self.assertEqual([state for _, state, _ in self.posted()], ["pending"])
        service.lock.close()
        self.pulls(pull(labels=()))
        self.service().step()
        self.assertEqual(self.posted()[-1], (A, "error", "Couldn't run: its label was taken off"))

    def test_a_damaged_log_is_left_out(self):
        packed = bytearray(gzip.compress(b"a log" * 1000))
        packed[12:16] = b"\xff\xff\xff\xff"
        (self.world / "files/bad.log.gz").write_bytes(packed)
        (self.world / "files/half.log.gz").write_bytes(gzip.compress(b"a log" * 1000)[:30])
        self.ran()
        self.assertEqual(self.posted()[-1], (A, "success", "Passed in 1 min"))
        self.assertIn("too large: 2", self.files()["result.txt"])

    def test_others_can_read_a_checks_files_but_not_the_services(self):
        self.addCleanup(os.umask, os.umask(0o077))
        service = self.service()
        service.step()
        self.assertTrue(service.run.wait(20))
        folder = service.run.folder
        # A run's folder stays only when its files can't be sent.
        with patch.object(service, "forget_closed", side_effect=OSError("down")):
            service.step()

        def mode(path):
            return path.stat().st_mode & 0o777

        self.assertEqual(mode(folder / "out/status.txt"), 0o644)
        state = self.state / "loop-checks"
        for own in state / "asked.json", folder / "log.txt", folder / "public/log.txt", folder / "public/files/status.txt":
            with self.subTest(own.name):
                self.assertEqual(mode(own), 0o600)

    def test_says_so_when_the_files_cannot_be_sent(self):
        service = self.service()
        service.step()
        self.assertTrue(service.run.wait(20))
        (self.remote / "hooks/pre-receive").write_text("#!/bin/sh\nexit 1\n")
        (self.remote / "hooks/pre-receive").chmod(0o755)
        for _ in range(checks.TRIES):
            service.step()
        self.assertEqual(
            self.posted()[-1], (A, "success", "Passed in 1 min; its files couldn't be sent to GitHub")
        )
        self.assertEqual(self.link(), f"https://github.com/{REPO}/pull/7")
        self.assertEqual(len(list((self.state / "loop-checks/runs").iterdir())), 1)

    def test_the_files_name_nothing_of_the_machine(self):
        files = self.world / "files"
        account, host, home = getpass.getuser(), socket.gethostname(), str(Path.home())
        private = f"{home}/x /home/other/y {account}@{host} at Secret-Place"
        (files / "logs").mkdir()
        (files / "logs/a.log").write_text(private)
        (files / "logs/b.log.gz").write_bytes(gzip.compress(private.encode()))
        (files / "good.png").write_bytes(b"\x89PNG\xff\x00")
        (files / "telling.png").write_bytes(b"\x89PNG\xff" + b"secret-place")
        (files / "core.bin").write_bytes(b"\xff\x00")
        (files / ".gitattributes").write_text("* filter=x")
        (files / "link").symlink_to("/etc/hostname")
        self.ran()
        sent = self.files()
        listed = git(self.remote, "ls-tree", "-r", "--name-only", "refs/loop-checks/phones/7").splitlines()
        self.assertEqual(
            listed,
            ["files/good.png", "files/logs/a.log", "files/logs/b.log", "files/status.txt", "log.txt", "result.txt"],
        )
        self.assertEqual(sent["files/logs/a.log"], "~/x ~/y (hidden)@(hidden) at (hidden)")
        self.assertEqual(sent["files/logs/b.log"], sent["files/logs/a.log"])
        self.assertIn("too large: 4", sent["result.txt"])
        for text in sent.values():
            self.assertNotIn(home, text)
            self.assertNotIn(host, text)
            self.assertNotIn(str(self.state), text)
        commit = git(self.remote, "rev-parse", "refs/loop-checks/phones/7")
        self.assertEqual(self.link(), f"https://github.com/{REPO}/tree/{commit}")
        self.assertEqual(
            git(self.remote, "show", "--no-patch", "--format=%an %ae %cn %P", commit),
            "Loop checks loop-checks@users.noreply.github.com Loop checks",
        )
        self.assertEqual(git(self.remote, "for-each-ref", "--format=%(refname)", "refs/heads"), "refs/heads/trusted")

    def test_files_the_settings_call_private_stay_on_the_machine(self):
        files = self.world / "files"
        (files / "logs").mkdir()
        for name in "load.csv", "logs/duo-boot.log", "logs/duo.log", "loads.csv":
            (files / name).write_text("text")
        for name in "logs/ipad-boot.log.gz", "logs/ipad.log.gz":
            (files / name).write_bytes(gzip.compress(b"text"))
        self.ran()
        sent = self.files()
        self.assertEqual(
            set(sent),
            {
                "files/loads.csv",
                "files/logs/duo.log",
                "files/logs/ipad.log",
                "files/status.txt",
                "log.txt",
                "result.txt",
            },
        )
        self.assertIn("too large: 3", sent["result.txt"])

    def test_masks_hardware_ids_and_private_addresses(self):
        card = "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed"
        cleaner = checks.Cleaner()
        for private in (
            f"GPU-{card}",
            card.upper(),
            "10.0.0.168",
            "172.16.0.1",
            "172.31.255.254",
            "192.168.1.20",
            "100.64.0.1",
            "100.127.255.254",
        ):
            with self.subTest(private):
                self.assertEqual(cleaner.text(f"at {private}, port {private}:80."), "at (hidden), port (hidden):80.")
        for public in "1.10.0.0.1", "172.15.0.1", "172.32.0.1", "192.169.1.1", "100.63.0.1", "100.128.0.1", "8.8.8.8", "1b9d6bcd":
            with self.subTest(public):
                self.assertEqual(cleaner.text(f"at {public}."), f"at {public}.")

    def test_log_and_status_are_masked_too(self):
        settings = self.settings.read_text()
        self.settings.write_text(settings.replace("too little memory is free", "10.0.0.168 is busy"))
        self.does("no-room")
        with (self.root / "work/tools/check.sh").open() as command:
            told = command.read().replace("No room", "No room on GPU-1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed")
        (self.root / "work/tools/check.sh").write_text(told)
        git(self.root / "work", "commit", "--quiet", "--all", "--message=Says more")
        git(self.root / "work", "push", "--quiet", self.remote, "trusted")
        self.ran()
        self.assertEqual(self.posted()[-1], (A, "pending", "Waiting for Newton: (hidden) is busy"))
        self.assertIn("No room on (hidden)", self.files()["log.txt"])
        self.assertIn("Waiting for Newton: (hidden) is busy", self.files()["result.txt"])

    def answers_all(self, *needless):
        """Has the check answer every pull request, and its own command say which commits need no run."""
        (self.world / "needless").write_text("\n".join(needless))
        settings = self.settings.read_text()
        self.settings.write_text(settings.replace("minutes = 5", 'minutes = 5\nskip = ["tools/check.sh", "skip", "{commit}"]'))

    def post_by_hand(self, state, commit=A):
        status = {"commit": commit, "state": state, "context": "Phones", "description": "By hand"}
        with (self.world / "posted.jsonl").open("a") as posted:
            posted.write(json.dumps(status) + "\n")

    NEEDLESS = "Nothing to run: no file here changes what this checks"
    ADD = "Add the label loop-check:Phones: this pull request needs a run"

    def test_a_commit_that_needs_no_run_passes_with_or_without_the_label(self):
        self.answers_all(A, B)
        self.pulls(pull(labels=()), pull(8, B))
        service = self.service()
        for _ in range(3):
            service.step()
        self.assertEqual(self.posted(), [(A, "success", self.NEEDLESS), (B, "success", self.NEEDLESS)])
        self.assertEqual((self.lines("started"), service.asked), ([], {}))
        self.assertEqual(len(self.lines("judged")), 2)

    def test_says_to_add_the_label_and_runs_once_it_is_there(self):
        self.answers_all()
        self.pulls(pull(labels=()))
        service = self.service()
        service.step()
        service.step()
        self.assertEqual(self.posted(), [(A, "pending", self.ADD)])
        self.pulls(pull())
        self.ran(service)
        self.assertEqual(self.posted()[-1], (A, "success", "Passed in 1 min"))
        # The result stays, also once the label is gone.
        self.pulls(pull(labels=()))
        service.step()
        self.assertEqual(self.posted()[-1], (A, "success", "Passed in 1 min"))
        self.pulls(pull(head=B, labels=()))
        service.step()
        self.assertEqual(self.posted()[-1], (B, "pending", self.ADD))
        self.assertEqual(self.lines("started"), [A])

    def test_another_pull_request_gets_its_answer_during_a_run(self):
        self.answers_all(B)
        self.does("hang")
        service = self.service()
        service.step()
        self.until_started()
        with patch.object(checks, "git", side_effect=AssertionError("the run's checkout was touched")):
            self.pulls(pull(), pull(8, B, labels=()))
            service.step()
        self.assertEqual(self.posted()[-1], (B, "success", self.NEEDLESS))
        self.assertEqual(self.lines("stopped"), [])

    def test_says_nothing_while_it_cannot_tell_whether_a_run_is_needed(self):
        self.answers_all(A)
        self.pulls(pull(labels=()), pull(8, B, labels=(), fork=True))
        (self.world / "unsure").touch()
        service = self.service()
        service.step()
        self.assertEqual(self.posted(), [])
        (self.world / "unsure").unlink()
        service.step()
        self.assertEqual(self.posted(), [(A, "success", self.NEEDLESS)])

    def test_runs_what_has_the_label_while_it_cannot_tell_whether_a_run_is_needed(self):
        self.answers_all(A)
        (self.world / "unsure").touch()
        self.ran()
        self.assertEqual(self.lines("started"), [A])
        self.assertEqual(self.posted()[-1], (A, "success", "Passed in 1 min"))

    def test_a_status_from_a_run_by_hand_is_left_alone(self):
        self.answers_all()
        for state in "pending", "success", "failure":
            for labels in (), ("loop-check:Phones",):
                with self.subTest(state=state, labels=labels):
                    (self.world / "posted.jsonl").unlink(missing_ok=True)
                    shutil.rmtree(self.state, ignore_errors=True)
                    self.pulls(pull(labels=labels))
                    self.post_by_hand(state)
                    service = self.service()
                    service.step()
                    service.step()
                    service.lock.close()
                    self.assertEqual(self.posted(), [(A, state, "By hand")])
                    self.assertEqual(self.lines("started"), [])

    def test_waits_for_a_run_by_hand_of_the_same_commit_and_takes_its_result(self):
        self.answers_all()
        service = self.service()
        with self.lock.open("w") as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            self.post_by_hand("pending")
            service.step()
        self.post_by_hand("success")
        service.step()
        self.assertEqual([state for _, state, _ in self.posted()], ["pending", "success"])
        self.assertEqual(self.lines("started"), [])

    def test_a_container_can_read_the_tools_own_files(self):
        self.addCleanup(os.umask, os.umask(0o077))
        self.ran()
        checkout = self.state / "loop-checks/checkouts/someone-game-phones"
        self.assertEqual((checkout / "tools").stat().st_mode & 0o777, 0o755)
        self.assertEqual((checkout / "tools/check.sh").stat().st_mode & 0o777, 0o755)
        self.assertEqual((self.state / "loop-checks").stat().st_mode & 0o777, 0o700)

    def test_files_of_closed_pull_requests_are_deleted(self):
        service = self.ran()
        self.pulls(pull(8, B))
        self.ran(service)
        self.assertEqual(
            git(self.remote, "for-each-ref", "--format=%(refname)", "refs/loop-checks"), "refs/loop-checks/phones/8"
        )

    def test_the_command_comes_from_the_trusted_branch_as_it_is_now(self):
        service = self.ran()
        work = self.root / "work"
        (work / "tools/check.sh").write_text('#!/bin/sh\necho newer > "$4/status.txt"\n')
        git(work, "commit", "--quiet", "--all", "--message=A newer tool")
        git(work, "push", "--quiet", self.remote, "trusted")
        self.pulls(pull(head=B))
        self.ran(service)
        self.assertEqual(self.files()["files/status.txt"], "newer")

    def serving(self):
        serving = subprocess.Popen(
            [sys.executable, "-B", program, "--settings", self.settings, "serve"],
            env={**os.environ, **self.env},
            stderr=subprocess.DEVNULL,
        )
        self.addCleanup(serving.wait)
        self.addCleanup(serving.kill)
        return serving

    def test_a_restart_during_a_run_makes_it_again(self):
        self.does("hang")
        serving = self.serving()
        self.until_started()
        self.until_started(file="posted.jsonl")
        serving.send_signal(signal.SIGTERM)
        self.assertEqual(serving.wait(20), 0)
        self.assertEqual(self.lines("stopped"), ["stopped"])
        self.assertEqual({state for _, state, _ in self.posted()}, {"pending"})
        self.does("pass")
        service = self.service()
        self.assertEqual(service.asked[KEY]["tries"], 0)
        self.ran(service)
        self.assertEqual(self.lines("started"), [A, A])
        self.assertEqual(self.posted()[-1], (A, "success", "Passed in 1 min"))

    def test_a_run_that_is_cut_short_each_time_ends(self):
        self.does("hang")
        for count in range(1, checks.TRIES + 1):
            service = self.service()
            service.step()
            self.until_started(count)
            # As when the machine stops: nothing is noted.
            os.killpg(service.run.process.pid, signal.SIGKILL)
            service.run.process.wait()
            service.run = None
            service.lock.close()
        self.service().step()
        self.assertEqual(len(self.lines("started")), checks.TRIES)
        self.assertEqual(self.posted()[-1], (A, "error", "Couldn't run: it was cut short 3 times"))

    def test_a_trial_posts_and_sends_nothing(self):
        self.pulls(pull(labels=()))
        tried = subprocess.run(
            [sys.executable, "-B", program, "--settings", self.settings, "try", "Phones", "7"],
            env={**os.environ, **self.env},
            capture_output=True,
            text=True,
        )
        self.assertEqual(tried.returncode, 0, tried.stderr)
        self.assertIn(f"Would post on {A}: Phones, success, Passed in 1 min", tried.stdout)
        self.assertEqual(self.posted(), [])
        self.assertEqual(git(self.remote, "for-each-ref", "refs/loop-checks"), "")
        self.assertTrue((Path(tried.stdout.rpartition(" ")[2].strip()) / "log.txt").is_file())

    def test_the_example_settings_can_be_read(self):
        settings = checks.read_settings(here.parent / "config.example.toml")
        self.assertEqual([check.label for check in settings.checks], ["loop-check:x86Sim", "loop-check:iPhone check"])
        self.assertEqual([set(check.later) for check in settings.checks], [{3, 4}, {3, 4, 5}])

    def test_refuses_settings_it_does_not_understand(self):
        for right, wrong in (
            ("[[check]]", "limit = 3\n[[check]]"),
            ("[[check]]", '[[check]]\ncolour = "red"'),
            ('["secret-place"]', '"secret-place"'),
            ('["logs/*-boot.log", "load.csv"]', '"load.csv"'),
            ("minutes = 5", 'minutes = 5\nskip = ["tools/check.sh", "skip"]'),
        ):
            self.settings.write_text(SETTINGS.replace(right, wrong))
            with self.assertRaises(SystemExit):
                checks.read_settings(self.settings)


if __name__ == "__main__":
    unittest.main()
