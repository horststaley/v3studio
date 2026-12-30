"""Stands in for Ubuntu's archive while it is out, for archive.sh, as the proxy apt is told to use.

    archive.py CERTIFICATE KEY HOW SECONDS PORT_FILE

It answers for snapshot.ubuntu.com with this certificate. For SECONDS from the first request for an
index, and again from the first for a package, it is out: HOW is `503`, or `drop` (it closes the
connection). Then it passes on what the real archive says. It writes a line for each request, and its
port to PORT_FILE once it listens.
"""

import http.server
import os
import shutil
import ssl
import sys
import threading
import time
import urllib.error
import urllib.request

HOST = "snapshot.ubuntu.com"
certificate, key, how, seconds, port_file = sys.argv[1:]
tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
tls.load_cert_chain(certificate, key)
began = {}
lock = threading.Lock()


def out(path):
    kind = "package" if path.endswith(".deb") else "index"
    now = time.monotonic()
    with lock:
        return now - began.setdefault(kind, now) < float(seconds)


class Archive(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_CONNECT(self):
        if self.path != f"{HOST}:443":
            self.send_error(403)
            return
        self.send_response(200)
        self.end_headers()
        self.connection = tls.wrap_socket(self.connection, server_side=True)
        self.rfile = self.connection.makefile("rb")
        self.wfile = self.connection.makefile("wb")
        self.close_connection = False

    def do_GET(self):
        self.close_connection = True
        if out(self.path):
            print(how, self.path, flush=True)
            if how == "503":
                self.send_error(503)
            return
        try:
            with urllib.request.urlopen(f"https://{HOST}{self.path}", timeout=60) as answer:
                self.send_response(answer.status)
                self.send_header("Content-Length", answer.headers["Content-Length"])
                self.send_header("Connection", "close")
                self.end_headers()
                shutil.copyfileobj(answer, self.wfile)
                print(answer.status, self.path, flush=True)
        except urllib.error.HTTPError as error:
            print(error.code, self.path, flush=True)
            self.send_error(error.code)

    def log_message(self, *_):
        pass


server = http.server.ThreadingHTTPServer(("", 0), Archive)
with open(f"{port_file}.new", "w") as file:
    file.write(str(server.server_address[1]))
os.replace(f"{port_file}.new", port_file)
server.serve_forever()
