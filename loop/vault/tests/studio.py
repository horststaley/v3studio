"""A stand-in for V3 Studio's server, for setup.sh: says which session made a change, by its first digit."""

import http.server
import json
import sys

SESSIONS = {"a": "phone", "b": "new-laptop", "c": "agent"}
PATH = "/api/logins/changes/"


class Studio(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        change = self.path.removeprefix(PATH)
        session = SESSIONS.get(change[:1]) if self.path.startswith(PATH) else None
        allowed = self.headers.get("authorization") == "Bearer studio-read-token-0123"
        found = session is not None and allowed
        body = json.dumps({"change": change, "session": session} if found else {}).encode()
        self.send_response(200 if found else 404)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format, *args):
        pass


http.server.ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), Studio).serve_forever()
