#!/usr/bin/env python3
"""Runs the checks that pull requests ask this machine for by a label, and posts each result on GitHub.

A check with a `skip` command answers every pull request: one it has nothing to do for passes without a run.

    loop_checks.py [--settings FILE] serve            looks for pull requests until it is stopped
    loop_checks.py [--settings FILE] try CHECK PULL   makes one run now, and posts and sends nothing

README.md, beside this, says how to set it up and what the settings mean.
"""

import argparse
import fcntl
import fnmatch
import gzip
import json
import os
import pwd
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import tomllib
import zlib
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

LABEL = "loop-check:"  # And the check's name: loop/workflows/lib/decide.ts reads it too.
ADD = "Add the label "  # And the label: begins the status of a check that waits for it. decide.ts reads it too.
NEEDS_RUN = 3  # How a check's `skip` command ends when the commit needs a run.
REFS = "refs/loop-checks"
LOOK = 60  # Seconds between two looks at GitHub.
AGAIN = 300  # Seconds until a run that had to wait is tried again.
STOPPING = 120  # Seconds a run has to clean up after itself.
OWED = 86400  # Seconds a last status is tried for.
TRIES = 3  # Of a run that ends with the service, and of sending its files.
MAX_FILE = 50 * 1024 * 1024
MAX_FILES = 5000
MAX_ALL = 300 * 1024 * 1024
PICTURES = {".png", ".jpg", ".jpeg", ".mp4", ".mov"}
COMMIT = re.compile(r"[0-9a-f]{40}")
# A graphics card's id, as nvidia-smi writes it or bare, and the addresses of private networks and of a tailnet.
HARDWARE = re.compile(r"(?<![0-9a-z])(?:GPU-)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}(?![0-9a-z])", re.IGNORECASE)
ADDRESS = re.compile(
    r"(?<![\d.])(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))"
    r"\.\d{1,3}\.\d{1,3}(?!\d|\.\d)"
)
CREDENTIALS = ("-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential")


class Trouble(Exception):
    """Something outside this program didn't work. Its words are for this machine's own log."""


def log(words):
    print(words, file=sys.stderr, flush=True)


@dataclass(frozen=True)
class Check:
    name: str
    repo: str
    branch: str
    command: tuple
    minutes: float
    wait_hours: float
    later: dict = field(default_factory=dict)
    private: tuple = ()
    finished: str | None = None
    lock: str | None = None
    skip: tuple = ()

    @property
    def label(self):
        return LABEL + self.name

    @property
    def slug(self):
        return re.sub(r"[^a-z0-9]+", "-", self.name.lower()).strip("-")


@dataclass(frozen=True)
class Settings:
    machine: str
    hide: tuple
    checks: tuple


def read_settings(path):
    def of(table, key, kind, default=None):
        value = table.pop(key, default)
        if not isinstance(value, kind) or isinstance(value, bool) or value in ("", []):
            sys.exit(f"{path}: {key} is missing or isn't what it should be")
        return value

    def words_of(table, key):
        words = table.pop(key, [])
        # A plain string would count as a list of its letters.
        if not isinstance(words, list) or not all(isinstance(word, str) for word in words):
            sys.exit(f"{path}: {key} has to be a list of words")
        return tuple(words)

    try:
        read = tomllib.loads(Path(path).read_text())
    except (OSError, ValueError) as error:
        sys.exit(f"{path}: {error}")
    checks = []
    for table in of(read, "check", list):
        lock = table.pop("lock", None)
        check = Check(
            name=of(table, "name", str),
            repo=of(table, "repo", str),
            branch=of(table, "branch", str),
            command=tuple(of(table, "command", list)),
            minutes=of(table, "minutes", (int, float)),
            wait_hours=of(table, "wait_hours", (int, float)),
            later={int(code): why for code, why in table.pop("later", {}).items()},
            private=words_of(table, "private"),
            finished=table.pop("finished", None),
            lock=lock and os.path.expanduser(lock),
            skip=words_of(table, "skip"),
        )
        if table:
            sys.exit(f"{path}: a check has no setting {', '.join(table)}")
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9 ._-]{0,37}", check.name):
            sys.exit(f"{path}: {check.name!r} is no name for a check")
        if not re.fullmatch(r"[A-Za-z0-9-]+/[A-Za-z0-9._-]+", check.repo):
            sys.exit(f"{path}: {check.repo!r} is no repository, as OWNER/NAME")
        if not all(isinstance(part, str) for part in check.command) or "{commit}" not in check.command:
            sys.exit(f"{path}: the command of {check.name} has to be a list of words, {{commit}} among them")
        if check.skip and "{commit}" not in check.skip:
            sys.exit(f"{path}: the skip command of {check.name} needs {{commit}} among its words")
        if any((check.repo, check.slug) == (other.repo, other.slug) for other in checks):
            sys.exit(f"{path}: two checks of {check.repo} are called {check.name}")
        checks.append(check)
    settings = Settings(of(read, "machine", str), words_of(read, "hide"), tuple(checks))
    if read:
        sys.exit(f"{path}: there is no setting {', '.join(read)}")
    return settings


def call(*command, timeout=120, **options):
    try:
        done = subprocess.run(
            command, stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout, **options
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise Trouble(f"{command[0]}: {error}") from error
    if done.returncode:
        raise Trouble(f"{command[0]} ended with {done.returncode}: {done.stderr.decode(errors='replace').strip()}")
    return done.stdout.decode(errors="replace")


@dataclass(frozen=True)
class Pull:
    number: int
    head: str
    open: bool
    own: bool
    labels: frozenset


def pull_of(json_of):
    """The little of a pull request that is used, each part checked: the rest is other people's text."""
    try:
        number, head = json_of["number"], json_of["head"]["sha"]
        if type(number) is not int or not COMMIT.fullmatch(head):
            raise ValueError
        source = json_of["head"]["repo"]
        return Pull(
            number=number,
            head=head,
            open=json_of["state"] == "open",
            # A fork that was deleted has no repository.
            own=source is not None and source["id"] == json_of["base"]["repo"]["id"],
            labels=frozenset(label["name"] for label in json_of["labels"]),
        )
    except (KeyError, TypeError, ValueError) as error:
        raise Trouble("GitHub's answer about a pull request can't be read") from error


def gh(*args):
    text = call("gh", "api", *args)
    # gh prints each page as a value of its own.
    values, at, decoder = [], 0, json.JSONDecoder()
    try:
        while at < len(text.rstrip()):
            value, at = decoder.raw_decode(text, at)
            values.append(value)
            while at < len(text) and text[at].isspace():
                at += 1
    except ValueError as error:
        raise Trouble("GitHub's answer can't be read") from error
    return values


def open_pulls(repo):
    pages = gh("--paginate", f"repos/{repo}/pulls?state=open&per_page=100")
    return [pull_of(pull) for page in pages for pull in page]


def read_pull(repo, number):
    return pull_of(gh(f"repos/{repo}/pulls/{number}")[0])


def git(folder, *args, timeout=600, **options):
    return call("git", "-C", str(folder), *CREDENTIALS, *args, timeout=timeout, **options).strip()


class Cleaner:
    """Takes this machine's own words out of what is to be public."""

    def __init__(self, hide=()):
        account = pwd.getpwuid(os.getuid())
        host = socket.gethostname()
        self.homes = sorted({account.pw_dir, os.path.realpath(account.pw_dir), str(Path.home())}, key=len, reverse=True)
        words = sorted({account.pw_name, host, host.split(".")[0], *hide} - {""}, key=len, reverse=True)
        self.words = re.compile(
            r"(?<![A-Za-z0-9])(?:" + "|".join(map(re.escape, words)) + r")(?![A-Za-z0-9])", re.IGNORECASE
        )
        # A short word turns up in a picture's bytes by chance.
        self.telling = [word.lower().encode() for word in (*self.homes, *words) if len(word) >= 5]

    def text(self, text, folder=None):
        if folder is not None:
            text = text.replace(str(folder), ".")
        for home in self.homes:
            text = text.replace(home, "~")
        text = re.sub(r"/home/[^/\s\"':]+", "~", text)
        for private in HARDWARE, ADDRESS, self.words:
            text = private.sub("(hidden)", text)
        return text

    def picture(self, data):
        """Whether a picture's bytes, its notes among them, name nothing of the machine."""
        return not any(word in data.lower() for word in self.telling)


def clean_copy(source, to, cleaner, private=()):
    """Copies a run's logs and pictures into the folder TO, cleaned, but none that a pattern in PRIVATE names. Says how
    many files it left out."""
    copied = total = left = 0
    for folder, folders, names in os.walk(source):
        folders.sort()
        for name in sorted(names):
            path = Path(folder, name)
            relative = path.relative_to(source)
            # A packed log goes unpacked, so a pattern counts for either name.
            called = {str(relative), str(relative).removesuffix(".gz")}
            # Nothing hidden, which git or GitHub could take as an instruction.
            plain = all(re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9 _.,+=@-]*", part) for part in relative.parts)
            if (
                not plain
                or any(fnmatch.fnmatchcase(one, pattern) for one in called for pattern in private)
                or cleaner.text(str(relative)) != str(relative)
                or path.is_symlink()
                or not path.is_file()
                or path.stat().st_size > MAX_FILE
                or copied >= MAX_FILES
            ):
                left += 1
                continue
            data = path.read_bytes()
            if path.suffix == ".gz":
                if path.with_suffix("").exists():
                    left += 1
                    continue
                try:
                    with gzip.open(path) as packed:
                        data = packed.read(MAX_FILE + 1)
                except (OSError, EOFError, zlib.error):
                    data = b"\xff"
                relative = relative.with_suffix("")
            try:
                data = cleaner.text(data.decode(), source).encode()
            except UnicodeDecodeError:
                if path.suffix.lower() not in PICTURES or not cleaner.picture(data):
                    left += 1
                    continue
            if len(data) > MAX_FILE or total + len(data) > MAX_ALL:
                left += 1
                continue
            (to / relative).parent.mkdir(parents=True, exist_ok=True)
            (to / relative).write_bytes(data)
            copied += 1
            total += len(data)
    return left


def gather(check, pull, head, words, folder, cleaner):
    """Makes the folder of a run that may be public: result.txt, log.txt and the run's own files."""
    public = folder / "public"
    if public.exists():
        shutil.rmtree(public)
    public.mkdir()
    left = clean_copy(folder / "out", public / "files", cleaner, check.private)
    log_file = folder / "log.txt"
    with log_file.open("rb") as lines:
        lines.seek(max(0, log_file.stat().st_size - MAX_FILE // 4))
        text = lines.read().decode(errors="replace")
    (public / "log.txt").write_text(cleaner.text(text, folder))
    (public / "result.txt").write_text(
        f"{check.name}: {cleaner.text(words)}\nPull request {pull} of {check.repo}, commit {head}\n"
        + (f"Files left out, as private, no plain log or picture, or too large: {left}\n" if left else "")
    )
    return public


def command_of(words, checkout, head, number=None, out=None):
    values = {"{commit}": head, "{pull}": str(number), "{out}": str(out)}
    command = [values.get(word, word) for word in words]
    if "/" in command[0]:
        command[0] = str(checkout / command[0])
    return command


class Run:
    def __init__(self, check, key, number, head, checkout, folder):
        self.check, self.key, self.folder = check, key, folder
        self.began = time.time()
        (folder / "out").mkdir(parents=True)
        with (folder / "log.txt").open("wb") as output:
            self.process = subprocess.Popen(
                command_of(check.command, checkout, head, number, folder / "out"),
                cwd=checkout,
                stdin=subprocess.DEVNULL,
                stdout=output,
                stderr=output,
                start_new_session=True,
                # The unit's 0077 would keep its files from a container that reads them as another user.
                umask=0o022,
            )

    def left(self):
        return self.began + self.check.minutes * 60 - time.time()

    def wait(self, seconds):
        """Whether the run has ended, after that long at most."""
        try:
            self.process.wait(max(0, seconds))
            return True
        except subprocess.TimeoutExpired:
            return False

    def stop(self):
        """Ends the run, if it hasn't ended, and all it started, once it has had time to clean up."""
        if self.wait(0):
            return
        for sign, seconds in (signal.SIGTERM, STOPPING), (signal.SIGKILL, 30):
            try:
                os.killpg(self.process.pid, sign)
            except ProcessLookupError:
                return
            self.wait(seconds)

    def result(self):
        """How the run went, as GitHub's state and plain words, or None and why it has to be made later."""
        minutes = f"{max(1, round((time.time() - self.began) / 60))} min"
        code = self.process.poll()
        if code is None:
            self.stop()
            return "failure", f"Timed out: stopped after {self.check.minutes:g} min"
        if code in self.check.later:
            return None, self.check.later[code]
        whole = self.check.finished is None or (self.folder / "out" / self.check.finished).is_file()
        if code == 0 and whole:
            return "success", f"Passed in {minutes}"
        if code == 1 and whole:
            return "failure", f"Failed in {minutes}"
        return "error", "Couldn't run: it stopped before its end, and log.txt says why"


class Service:
    """The checks that are asked for, one run of them at a time.

    What is asked is read from GitHub at each look. `asked` holds only what GitHub doesn't: by check and pull request,
    the commit, since when, the tries, what its status says, and the result until it is posted and after. `owed` holds
    the last status of each that is asked for no more, until GitHub has taken it. `skips` holds, for a check that
    answers every pull request, by check, pull request and commit, whether that commit needs no run, and if it was told.
    """

    def __init__(self, settings, state):
        self.settings, self.state = settings, state
        self.checks = {f"{check.repo} {check.name}": check for check in settings.checks}
        self.cleaner = Cleaner(settings.hide)
        self.run = None
        self.open = {}
        self.forks = set()
        state.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.lock = (state / "lock").open("w")
        try:
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            sys.exit("The service is running here: stop it first.")
        try:
            kept = json.loads((state / "asked.json").read_text())
        except (OSError, ValueError):
            kept = {"asked": {}, "owed": []}
        self.asked = {key: entry for key, entry in kept["asked"].items() if self.check_of(key)}
        self.owed = [owed for owed in kept["owed"] if self.check_of(owed["key"])]
        self.skips = kept.get("skips", {})

    def check_of(self, key):
        return self.checks.get(key.rpartition(" ")[0])

    def save(self):
        new = self.state / "asked.json.new"
        new.write_text(json.dumps({"asked": self.asked, "owed": self.owed, "skips": self.skips}, indent=1))
        new.replace(self.state / "asked.json")

    def by_hand(self, check, head):
        """Whether the commit's status is from a run that someone started by hand: this service's all have a link."""
        found = self.status_of(check, head)
        return found is not None and not found.get("target_url")

    def status_of(self, check, head):
        """The newest status that the commit has by the check's name, or None."""
        try:
            listed = gh(f"repos/{check.repo}/commits/{head}/status?per_page=100")[0]["statuses"]
            return next((status for status in listed if status["context"] == check.name), None)
        except (IndexError, KeyError, TypeError) as error:
            raise Trouble("GitHub's answer about a commit's statuses can't be read") from error

    def post(self, key, head, state, words, link=None):
        """Posts a status, but never over one from a run by hand."""
        check, words = self.check_of(key), self.cleaner.text(words)
        if self.by_hand(check, head):
            return log(f"{key}, {head[:10]}: has a status from a run by hand, so not posted: {state}, {words}")
        link = link or f"https://github.com/{check.repo}/pull/{key.rpartition(' ')[2]}"
        fields = {"state": state, "context": check.name, "description": words[:140], "target_url": link}
        gh(f"repos/{check.repo}/statuses/{head}", *(part for item in fields.items() for part in ("-f", "=".join(item))))
        log(f"{key}, {head[:10]}: {state}, {words}")

    def look(self):
        """Takes up what is asked for now, and drops what no longer is."""
        for repo in sorted({check.repo for check in self.checks.values()}):
            try:
                pulls = {pull.number: pull for pull in open_pulls(repo)}
            except Trouble as trouble:
                log(f"{repo}: {trouble}")
                continue
            self.open[repo] = set(pulls)
            for name, check in self.checks.items():
                if check.repo != repo:
                    continue
                asking = {}
                for number, pull in pulls.items():
                    key = f"{name} {number}"
                    taken_up = self.asked.get(key, {}).get("head") == pull.head
                    if pull.own and check.skip and not taken_up and self.skipped(check, key, pull):
                        continue
                    if check.label not in pull.labels:
                        continue
                    if pull.own:
                        asking[key] = pull
                    elif (name, number) not in self.forks:
                        self.forks.add((name, number))
                        log(f"{name} {number}: from a fork, so it never runs here")
                for key in [key for key in self.asked if self.check_of(key) is check]:
                    pull = pulls.get(int(key.rpartition(" ")[2]))
                    if pull is None:
                        self.drop(key, "the pull request was closed")
                    elif pull.head != self.asked[key]["head"]:
                        self.drop(key, "a newer commit came")
                    elif key not in asking:
                        self.drop(key, "its label was taken off")
                for key, pull in asking.items():
                    self.asked.setdefault(key, {"head": pull.head, "since": time.time(), "tries": 0})
                # Kept while its pull request is open, as a branch can go back to a commit.
                for key in [key for key in self.skips if key.startswith(f"{name} ")]:
                    if int(key.split(" ")[-2]) not in pulls:
                        del self.skips[key]
        self.save()

    def skipped(self, check, key, pull):
        """Whether the commit needs no run, which it is told here, as is one that needs the label."""
        known = self.skips.setdefault(f"{key} {pull.head}", {})
        try:
            if "needless" not in known:
                # A run that is going uses the checkout, so that stays as it is.
                fresh = self.run is None or self.run.check is not check
                known["needless"] = self.needless(check, self.checkout(check, fresh), pull.head)
            if "told" not in known:
                if known["needless"]:
                    self.post(key, pull.head, "success", "Nothing to run: no file here changes what this checks")
                    known["told"] = True
                elif check.label not in pull.labels:
                    # A result stays, also once its label is taken off.
                    if self.status_of(check, pull.head) is None:
                        self.post(key, pull.head, "pending", f"{ADD}{check.label}: this pull request needs a run")
                    known["told"] = True
        except Trouble as trouble:
            log(f"{key}: {trouble}")
        return known.get("needless", False)

    def needless(self, check, checkout, head):
        """Whether the check's own command says that the commit needs no run."""
        command = command_of(check.skip, checkout, head)
        try:
            done = subprocess.run(command, cwd=checkout, stdin=subprocess.DEVNULL, capture_output=True, timeout=300)
        except (OSError, subprocess.TimeoutExpired) as error:
            raise Trouble(f"{command[0]}: {error}") from error
        if done.returncode not in (0, NEEDS_RUN):
            raise Trouble(f"{command[0]} ended with {done.returncode}: {done.stderr.decode(errors='replace').strip()}")
        return done.returncode == 0

    def drop(self, key, why):
        entry = self.asked.pop(key)
        if self.run and self.run.key == key:
            self.run.stop()
            shutil.rmtree(self.run.folder, ignore_errors=True)
            self.run = None
        if ("said" in entry or "result" in entry) and not entry.get("done"):
            state, words = entry.get("result", ("error", f"Couldn't run: {why}"))
            owed = {"key": key, "head": entry["head"], "state": state, "words": words, "link": entry.get("link", entry.get("page"))}
            self.owed.append({**owed, "since": time.time()})
        self.save()

    def later(self, key, why, seconds):
        entry, check = self.asked[key], self.check_of(key)
        if time.time() - entry["trying"] > check.wait_hours * 3600:
            entry["result"] = ["error", f"Couldn't run in {check.wait_hours:g} h: {why}"]
        else:
            entry["next"] = time.time() + seconds
            entry["say"] = f"Waiting for {self.settings.machine}: {why}"

    def start_next(self):
        waiting = [key for key, entry in self.asked.items() if "result" not in entry]
        for key in sorted(waiting, key=lambda key: self.asked[key]["since"]):
            if self.run is None and self.asked[key].get("next", 0) <= time.time():
                self.start(key)
                self.save()

    def start(self, key):
        entry, check = self.asked[key], self.check_of(key)
        number = int(key.rpartition(" ")[2])
        entry.setdefault("trying", time.time())
        if entry["tries"] >= TRIES:
            entry["result"] = ["error", f"Couldn't run: it was cut short {TRIES} times"]
            return
        if check.lock and busy(check.lock):
            return self.later(key, "another run is going there", 0)
        try:
            checkout = self.checkout(check)
        except Trouble as trouble:
            log(f"{key}: {trouble}")
            return self.later(key, "its tools can't be fetched from GitHub", AGAIN)
        # Right before the run, as the look may be old by now. The next look tells what became of it.
        try:
            pull = read_pull(check.repo, number)
        except Trouble as trouble:
            return log(f"{key}: {trouble}")
        if not (pull.open and pull.own and pull.head == entry["head"] and check.label in pull.labels):
            return
        try:
            if self.by_hand(check, pull.head):
                # It counts, whatever it says, so there is nothing to run and nothing to post.
                entry.update(result=["success", "Walked by hand"], done=True)
                return log(f"{key}: has a status from a run by hand, which counts")
        except Trouble as trouble:
            return log(f"{key}: {trouble}")
        entry["folder"] = f"{datetime.now(timezone.utc):%Y%m%d-%H%M%S-%f}-{check.slug}-{number}-{pull.head[:10]}"
        entry["tries"] += 1
        entry.pop("page", None)
        entry["say"] = f"Running on {self.settings.machine} since {datetime.now(timezone.utc):%H:%M} UTC"
        self.save()
        try:
            self.run = Run(check, key, number, pull.head, checkout, self.state / "runs" / entry["folder"])
        except OSError as error:
            log(f"{key}: {error}")
            entry["result"] = ["error", "Couldn't run: its command could not be started"]

    def checkout(self, check, fresh=True):
        """The branch the owner trusts, as GitHub has it now, or as it was for a run that is going."""
        folder = self.state / "checkouts" / f"{check.repo.replace('/', '-')}-{check.slug}"
        if not folder.exists():
            folder.parent.mkdir(exist_ok=True)
            with tempfile.TemporaryDirectory(dir=folder.parent) as new:
                git(new, "clone", "--quiet", "--no-checkout", f"https://github.com/{check.repo}.git", "clone")
                Path(new, "clone").rename(folder)
            fresh = True
        if not fresh:
            return folder
        git(folder, "fetch", "--quiet", "origin", f"+refs/heads/{check.branch}:refs/remotes/origin/{check.branch}")
        # A container may read the tool's files as another user. The folder they are in stays closed to others.
        git(folder, "checkout", "--quiet", "--force", "--detach", f"refs/remotes/origin/{check.branch}", umask=0o022)
        return folder

    def end_run(self):
        """Notes and tells how the run went, if it has ended or its time is up."""
        if self.run is None or not (self.run.left() <= 0 or self.run.wait(0)):
            return
        run, entry = self.run, self.asked[self.run.key]
        state, words = run.result()
        self.run = None
        if state is None:
            entry["tries"] = 0
            self.later(run.key, words, AGAIN)
            if "result" not in entry:
                # Its own words may tell what the exit status can't, such as that waiting won't help.
                try:
                    entry["page"] = self.send(run.key, entry["head"], entry["say"], run.folder)
                except Exception as trouble:
                    log(f"{run.key}: its files could not be sent: {trouble}")
        else:
            entry["result"] = [state, words]
        self.save()
        self.tell()

    def tell(self):
        """Posts what GitHub hasn't been told yet. What fails is tried again at the next look."""
        for owed in list(self.owed):
            key, head = owed["key"], owed["head"]
            try:
                # The same commit may be asked for again, and then has a newer status coming.
                if self.asked.get(key, {}).get("head") != head and time.time() - owed["since"] < OWED:
                    self.post(key, head, owed["state"], owed["words"], owed["link"])
                self.owed.remove(owed)
            except Trouble as trouble:
                log(f"{key}: {trouble}")
        for key, entry in list(self.asked.items()):
            try:
                if "result" in entry:
                    if not entry.get("done"):
                        self.deliver(key, entry)
                    continue
                if self.run and self.run.key != key and "next" not in entry:
                    entry["say"] = f"Waiting for {self.settings.machine}: another check is running there"
                say = entry.get("say", f"Waiting for {self.settings.machine}")
                if entry.get("said") != say:
                    # GitHub may have it even when the answer is lost, so from here on a last status is owed.
                    entry["said"] = ""
                    self.save()
                    self.post(key, entry["head"], "pending", say, entry.get("page"))
                    entry["said"] = say
            except Trouble as trouble:
                log(f"{key}: {trouble}")
        self.save()

    def deliver(self, key, entry):
        state, words = entry["result"]
        folder = self.state / "runs" / entry.get("folder", "none")
        if folder.is_dir() and "link" not in entry and entry.get("sends", 0) < TRIES:
            entry["sends"] = entry.get("sends", 0) + 1
            try:
                entry["link"] = self.send(key, entry["head"], words, folder)
            # Whatever a run left in its files, its result is still to be posted.
            except Exception as trouble:
                log(f"{key}: its files could not be sent: {trouble}")
                if entry["sends"] < TRIES:
                    return
        if folder.is_dir() and "link" not in entry:
            words += "; its files couldn't be sent to GitHub"
        self.post(key, entry["head"], state, words, entry.get("link", entry.get("page")))
        entry["done"] = True
        self.save()
        if "link" in entry:
            shutil.rmtree(folder, ignore_errors=True)

    def send(self, key, head, words, folder):
        """Sends a run's files to GitHub as one commit that no branch has, and gives its page."""
        check, number = self.check_of(key), int(key.rpartition(" ")[2])
        public = gather(check, number, head, words, folder, self.cleaner)
        # Without the account's own git settings, which name it, and may sign or run hooks.
        someone = {"NAME": "Loop checks", "EMAIL": "loop-checks@users.noreply.github.com"}
        env = {
            **os.environ,
            "GIT_CONFIG_GLOBAL": "/dev/null",
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_TERMINAL_PROMPT": "0",
            **{f"GIT_{who}_{what}": value for who in ("AUTHOR", "COMMITTER") for what, value in someone.items()},
        }
        git(public, "init", "--quiet", env=env)
        git(public, "add", "--all", "--force", env=env)
        tree = git(public, "write-tree", env=env)
        commit = git(public, "commit-tree", "-m", f"{check.name} of pull request {number}, commit {head}", tree, env=env)
        remote = f"https://github.com/{check.repo}.git"
        git(public, "push", "--quiet", "--force", remote, f"{commit}:{REFS}/{check.slug}/{number}", env=env)
        try:
            self.forget_closed(check, remote, public, env)
        except Trouble as trouble:
            log(f"{check.repo}: files of closed pull requests could not be deleted: {trouble}")
        return f"https://github.com/{check.repo}/tree/{commit}"

    def forget_closed(self, check, remote, public, env):
        prefix = f"{REFS}/{check.slug}/"
        listed = git(public, "ls-remote", remote, f"{prefix}*", env=env).splitlines()
        numbers = [line.partition(prefix)[2] for line in listed]
        gone = [number for number in numbers if number.isdigit() and int(number) not in self.open.get(check.repo, {int(number)})]
        if gone:
            git(public, "push", "--quiet", remote, *(f":{prefix}{number}" for number in gone), env=env)

    def tidy(self):
        """Removes the folder of each run that was cut short, or whose pull request isn't asking any more."""
        using = {entry.get("folder") for entry in self.asked.values() if "result" in entry}
        if self.run:
            using.add(self.run.folder.name)
        for folder in (self.state / "runs").glob("*"):
            if folder.name not in using:
                shutil.rmtree(folder, ignore_errors=True)

    def step(self):
        # First, so that a run that has ended keeps its result and its files, whatever came since.
        self.end_run()
        self.look()
        if self.run is None:
            self.start_next()
        self.tell()
        self.tidy()

    def serve(self):
        def stop(*_):
            # Once: a second signal is not to cut the cleaning up short.
            for sign in (signal.SIGTERM, signal.SIGINT):
                signal.signal(sign, signal.SIG_IGN)
            sys.exit(0)

        for sign in (signal.SIGTERM, signal.SIGINT):
            signal.signal(sign, stop)
        log(f"Looking for {', '.join(sorted(check.label for check in self.checks.values()))}")
        try:
            while True:
                self.step()
                if self.run:
                    self.run.wait(min(LOOK, self.run.left()))
                else:
                    time.sleep(LOOK)
        except SystemExit:
            # A run that is stopped with the service is no try that went wrong.
            if self.run and self.run.key in self.asked:
                self.asked[self.run.key]["tries"] -= 1
                self.save()
            raise
        finally:
            if self.run:
                self.run.stop()


def busy(lock):
    """Whether a run by someone else has the tool's own lock."""
    try:
        with open(lock, "rb") as held:
            fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except FileNotFoundError:
        return False
    except BlockingIOError:
        return True
    return False


def try_once(service, name, number):
    """Makes one run as the service would, and prints what it would post."""
    found = [check for check in service.checks.values() if check.name == name]
    if len(found) != 1:
        sys.exit(f"The settings have no check {name}, or more than one.")
    check = found[0]
    pull = read_pull(check.repo, number)
    if not (pull.open and pull.own):
        sys.exit(f"Pull request {number} is closed or from a fork, and those never run here.")
    if check.lock and busy(check.lock):
        sys.exit("Another run is going here. Try again once it has ended.")
    log(f"Running {name} on commit {pull.head}. Nothing is posted or sent.")
    folder = Path(tempfile.mkdtemp(prefix=f"try-{check.slug}-{number}-", dir=service.state))
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))
    run = Run(check, "", number, pull.head, service.checkout(check), folder)
    try:
        run.wait(run.left())
        state, words = run.result()
    finally:
        run.stop()
    if state is None:
        state, words = "pending", f"Waiting for {service.settings.machine}: {words}"
    public = gather(check, number, pull.head, words, folder, service.cleaner)
    print(f"Would post on {pull.head}: {check.name}, {state}, {words}\nWould send the files in {public}")


def main():
    config = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
    state = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state")
    parser = argparse.ArgumentParser(description="Runs checks that pull requests ask this machine for.")
    parser.add_argument("--settings", default=config / "loop-checks.toml")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("serve", help="look for pull requests until it is stopped")
    trial = commands.add_parser("try", help="make one run now, and post and send nothing")
    trial.add_argument("check")
    trial.add_argument("pull", type=int)
    asked = parser.parse_args()
    service = Service(read_settings(asked.settings), state / "loop-checks")
    try:
        service.serve() if asked.command == "serve" else try_once(service, asked.check, asked.pull)
    except Trouble as trouble:
        sys.exit(str(trouble))


if __name__ == "__main__":
    main()
