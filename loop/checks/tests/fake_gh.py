#!/usr/bin/env python3
"""gh as the tests' stand-in for GitHub: pull requests from $WORLD/pulls.json, statuses into $WORLD/posted.jsonl."""

import json
import os
import re
import sys
from pathlib import Path

world = Path(os.environ["WORLD"])
args = sys.argv[1:]
if args[:2] == ["auth", "git-credential"]:
    sys.exit()
if (world / "down").exists():
    sys.exit("error connecting to api.github.com")
path = next(arg for arg in args[1:] if arg.startswith("repos/"))
pulls = json.loads((world / "pulls.json").read_text())
if path.endswith("/pulls?state=open&per_page=100"):
    # As gh prints pages: one value after another.
    listed = [pull for pull in pulls if pull["state"] == "open"]
    print(json.dumps(listed[:1]) + json.dumps(listed[1:]))
elif match := re.search(r"/pulls/(\d+)$", path):
    # What changed between the listing and the read right before the run.
    late = world / "late.json"
    found = json.loads(late.read_text()) if late.exists() else pulls
    print(json.dumps(next(pull for pull in found if pull["number"] == int(match[1]))))
elif match := re.search(r"/statuses/([0-9a-f]{40})$", path):
    fields = dict(value.split("=", 1) for flag, value in zip(args, args[1:]) if flag == "-f")
    with (world / "posted.jsonl").open("a") as posted:
        posted.write(json.dumps({"commit": match[1], **fields}) + "\n")
    print("{}")
elif match := re.search(r"/commits/([0-9a-f]{40})/status\?per_page=100$", path):
    latest = {}
    posted = world / "posted.jsonl"
    for line in posted.read_text().splitlines() if posted.exists() else []:
        status = json.loads(line)
        if status["commit"] == match[1]:
            latest[status["context"]] = {"target_url": None, **status}
    print(json.dumps({"statuses": list(latest.values())}))
else:
    sys.exit(f"The stand-in for GitHub doesn't know {args}")
