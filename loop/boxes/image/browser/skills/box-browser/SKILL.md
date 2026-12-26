---
name: box-browser
description: How to open the project's app in a browser inside a loop box, click through it, read the page and its errors, and take pictures, wide and phone-narrow, light and dark. Use when a change touches a screen, or to see what a page does.
---

# A browser in a loop box

This box has a headless Chrome, driven with `box-browser` (`box-browser --help` lists its
commands). It reaches the box's own loopback alone: nothing on the internet, and nothing of the
proxy's.

- **Start the app** in the background on `127.0.0.1`, with the project's own dev command, and
  test data only: seed accounts, fixtures, a local database. Never sign in to anything real; this
  box holds no real sign-in, and pictures of it would show what they hold. A reviewer runs it
  from a copy under `$HOME`, never the worktree. Stop it when you're done.
- **Open it:** `box-browser open http://127.0.0.1:<port>/`. Then `click`, `fill`, `press` and
  `wait` drive it; `read` gives the page as text (roles, names, values), the way to check what
  it shows; `eval` reads a value from the page.
- **Errors:** `box-browser errors` lists console errors, uncaught errors, requests that failed or
  answered 400 or more, and every outside host the page asked for, all refused. A page that needs
  the internet loads without those parts: say in your result which parts you couldn't see, and
  why. A dialog is dismissed, and listed there.
- **Pictures:** `box-browser shot <name>` takes four, wide (1440x900) and narrow (390x844), in
  the light and the dark scheme, into `~/pictures/<name>-<view>-<scheme>.png`; `--view`,
  `--theme` and `--full` (the whole page, up to 4,096 by 16,384 px) narrow or widen it. Look at each
  with your Read tool before you say what it shows. A picture over 4 MB isn't kept: take a
  smaller one. If the scheme doesn't change, the app reads it only at load: open the page again.
- **Show them to the owner:** call `t3_picture_slots` with a caption and view for each picture
  to keep; it gives one address each, used once, within 10 minutes and before your step ends.
  Send each file to its own:
  `curl -sS --fail-with-body --data-binary @$HOME/pictures/<file>.png '<url>'`. It answers
  what it kept, or why it refused it (not a whole PNG, over 4 MB or 4,096 by 16,384 px, past the
  24 a step or 120 a run keeps); say in your result which didn't go. The owner sees them on your
  step, with your role, the commit your checkout started at and when, never on GitHub.
  `t3_pictures_view` shows the pictures the run's other steps took; one over 2,000 px on a side
  is listed but not shown, so take a page that long in parts if an agent should see it.
- **What a picture is:** your word, not proof. Take one of each screen your change touches, in
  the states that matter (empty, full, an error), and say what each shows. When you are given
  another agent's pictures and they look off, or don't show what the diff changes, take your own.
- **The browser runs without Chrome's own sandbox,** which a box can't give it; the box is the
  wall. Open only the project's own app, served from this box.
- `box-browser close` stops the browser; it also stops after 30 idle minutes.
  `box-browser selftest` checks the browser works in this box.
