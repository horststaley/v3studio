"""A stand-in for V3 Studio's server, for setup.sh: says which session made a change and which run a use is on,
by the number's first digit, and has runs whose question about a login a made-up phone answered.

    python3 studio.py PORT FOLDER     (FOLDER has login-cards.json, phone.pem and other.pem)
"""

import datetime
import http.server
import json
import pathlib
import socket
import subprocess
import sys

SESSIONS = {"a": "phone", "b": "new-laptop", "c": "agent"}
# Each run with its answer and the key that signs it.
RUNS = {
    "signed": ("Yes, once", "phone"),
    "forged": ("Yes, once", "other"),
    "said-no": ("No", None),
}
USES = {"a": "signed", "b": "forged", "c": "said-no"}
FOLDER = pathlib.Path(sys.argv[2])


def card():
    """The first card of the warden's examples, for the login that setup.sh stores."""
    cards = json.loads((FOLDER / "login-cards.json").read_text())
    use, body = cards["use"], "\n".join(cards["cards"][0]["body"])
    own = {"login": 1, "user_name": "sam", "site": "garden.example"}
    for old, new in [
        (f"record: login {use['login']},", "record: login 1,"),
        (f"User name: {use['user_name']}", "User name: sam"),
        (f"Site: {use['site']}", "Site: garden.example"),
    ]:
        assert body.count(old) == 1, old
        body = body.replace(old, new)
    return {"use": {**use, **own}, "body": body}


def step(run):
    """The run's question and its answer, signed as a phone signs (loop/warden/README.md, "Signed answers")."""
    choice, key = RUNS[run]
    now = datetime.datetime.now(datetime.timezone.utc)
    request = {
        "title": "Sign in?",
        "kind": "login",
        "choices": ["Yes, once", "No"],
        "data": card(),
    }
    result = {
        "choice": choice,
        "asking": "asking-1",
        "answeredBySession": "phone",
        "answeredAt": now.strftime("%Y-%m-%dT%H:%M:%S.000Z"),
    }
    if key is not None:
        signed_at = now.strftime("%Y-%m-%dT%H:%M:%SZ")
        texts = [socket.gethostname(), run, "login", "asking-1", choice, signed_at]
        texts += [request["title"], request["data"]["body"]]
        texts += [text for choice in request["choices"] for text in (choice, "")]
        message = "v3studio signed yes 1\n" + "".join(
            f"{len(text.encode())}:{text}\n" for text in texts
        )
        signature = subprocess.run(
            ["openssl", "dgst", "-sha256", "-sign", FOLDER / f"{key}.pem"],
            input=message.encode(),
            capture_output=True,
            check=True,
        ).stdout
        result |= {"signedAt": signed_at, "signature": signature.hex()}
    return {
        "run": {"runId": run, "workflow": "loop-login", "status": "waiting"},
        "step": {
            "name": "login",
            "kind": "ask",
            "status": "completed",
            "threadId": None,
            "environmentId": None,
            "result": result,
            "request": request,
            "asking": "asking-1",
        },
        "project": None,
    }


def answer(path):
    match path.removeprefix("/api/").split("/"):
        case ["logins", "changes", change] if change[:1] in SESSIONS:
            return {"change": change, "session": SESSIONS[change[0]]}
        case ["logins", "uses", use] if use[:1] in USES:
            return {"use": use, "run": USES[use[0]]}
        case ["workflows", "runs", run, "steps", "login"] if run in RUNS:
            return step(run)
    return None


class Studio(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        allowed = self.headers.get("authorization") == "Bearer studio-read-token-0123"
        found = answer(self.path) if allowed else None
        body = json.dumps(found or {}).encode()
        self.send_response(404 if found is None else 200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format, *args):
        pass


http.server.ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), Studio).serve_forever()
