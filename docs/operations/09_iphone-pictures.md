# Pictures of the iPhone app without a Mac

`scripts/iphone-pictures/pictures.sh` shows a commit's iPhone app in pictures. It runs the app on a
simulated iPhone Duo and iPhone 17 Pro on a Linux machine, using
[x86Sim](https://github.com/x86sim/x86sim). It can also take pictures of the Mac app on a simulated
MacBook Air. Its `gate` command walks a pull request's app the same way and tells GitHub whether every
step passed. It doesn't sign or release an app.

## Apple's terms

Apple's terms allow its simulators and systems only on Apple's own computers. Using them on this
machine is the owner's decision, so `setup` asks before it downloads anything, and only the owner may
answer it. No Apple account is used. Apple's files stay in podman's volumes on the machine: they are
never in this repository, a container image, an artifact or a folder of pictures.

## Before the first run

The machine needs an x86-64 processor, podman with `slirp4netns`, `git`, `gh` signed in to an account
that can read this repository's artifacts, `jq`, `flock` and `unzip`. Then, once:

```sh
scripts/iphone-pictures/pictures.sh setup phones   # iOS 27.2; about 80 GB of disk
scripts/iphone-pictures/pictures.sh setup mac      # macOS 27.3.1; about 40 GB, and an NVIDIA graphics card
```

If one is interrupted, run it again: it goes on with what is missing.

## A commit's iPhone app

```sh
scripts/iphone-pictures/pictures.sh check <commit>
```

It builds the commit's JavaScript, puts it into main's newest simulator build of the app, connects
both phones to a throwaway server with made-up projects, threads, tickets and workflow questions,
and walks the chats, a thread, Needs you, a question, answering it, the workflows, the settings, a
workflow's settings and the list of models for its planner. Last, in each way of holding the phone, it
answers the only question that waits. The Duo is folded, open, and open and
turned. The iPhone 17 Pro is only upright: the app turns only on a phone with a hinge. Every page is
taken in light and in dark.

The command ends with the folder it saved, under `~/.local/share/iphone-pictures/pictures`. Each
`.png` has a `.txt` beside it with what a screen reader reads there. `report.txt` names the commit and
any page that went wrong, whose last screen is `FAILED-….png`, and `log.txt` has the rest. The command
fails if any page did.

If the commit changes the app's native parts, no build of main has them, and the command says so and
stops. Fork CI keeps a build of main's native parts, and of each ready pull request's, for 90 days
(`simulator-build.yml`). To have one made for another branch, or again after it expired, and then use
it:

```sh
gh workflow run fork-ci.yml --repo horststaley/v3studio --ref <branch> -f simulator_build=true
scripts/iphone-pictures/pictures.sh check <commit> --builds-of <branch>
```

## A pull request, before it merges

```sh
scripts/iphone-pictures/pictures.sh gate <pull request's number>
```

Run it from a checkout of main: the script, the container and the walk come from the checkout it is
started from, with the garden project and its questions on the demo server. The pull request's are
the app, the server, [steps and demo data of its own](#steps-of-its-own), and what has to fit its
server: the demo threads (`scripts/mobile-showcase-environment.ts`), the helpers that fill the server
and pair with it (`scripts/mobile-showcase.ts`), and the loop's workflows. It takes the pull request's head as it is
on GitHub, walks the same pages as `check`, and posts the commit status `iPhone check` on that head:
pending while it runs, then success only if every step passed, or failure with what was missed. A
later push has no status until `gate` runs again. The status says that the steps passed, not that a
person looked at the pictures. The counts below, such as of crashes, are in the status of a success; a
failure names the missed steps instead, and `report.txt` has the counts of both.

- **Only this repository's own branches.** A run executes the pull request's code on the owner's
  machine, so a pull request from a fork is refused and gets no status.
- **A build of its native parts.** Fork CI makes one once the pull request is ready for review, unless
  main has the same parts. Wait for its "Simulator build" job; without a build the status is a failure.
  A draft with native changes needs one started by hand, as above.
- **A quiet machine.** It waits for another run to end, then up to two hours for 20 GB of free memory.
  Each phone starts only when the machine's load is under x86Sim's own limit (20 in this container). A
  phone that is refused after 40 minutes, or doesn't start or take the app, is started again, three
  times in all. If the machine stays too busy, the status is a failure that says so.
- **A second try.** Steps that were missed are tried again once, one phone at a time, and the status
  says how many passed only then. It also says how many tab presses were lost and pressed again.
- **A press that does nothing.** Now and then the way VoiceOver presses does nothing to a row on the
  simulated Duo, where a finger opens it. If a page doesn't come, what was pressed last is touched once.
  The status counts the steps that passed only then ("By touch"), and `report.txt` names them.
- **Crashes.** If the app ends by itself, the status counts it and `report.txt` says in which step and
  how, also when the step passed after a new start.
- **A black screen.** Now and then the simulated Duo's opened screen is dead until the next start. That
  isn't the app's fault: the phone is started afresh, twice at most, and goes on with the pose that was
  due. If the screen stays black, that pose's steps are missed. The status and `report.txt` say how
  often it was black.
- **Known faults.** A step is missed if the field that is typed in is covered, such as by the keyboard.
  Steps where the app is known to do that are in `KNOWN_FAULTS` in `check.ts`: they still pass, the
  status counts them and `report.txt` names them. The pull request that fixes one takes it off the
  list; its own report says that the field is no longer covered.
- **No run when nothing can change.** A pull request that only touches files listed in
  `scripts/iphone-pictures/cannot-change-the-apps.txt` gets a success at once.

The pictures are in a folder named `…-gate-pr<number>-<commit>`. Each `gate` run deletes those older
than 14 days, and downloaded builds of that age.

### Steps of its own

A pull request that changes a screen adds a file with a plain name of its own, such as
`scripts/iphone-pictures/steps/gen-1.json`. `gate` walks the files that the pull request adds or
changes, after the standing pages, on every phone in light and dark:

```json
[
  {
    "name": "keyboard",
    "press": ["control:Settings", "control:Keyboard"],
    "shows": "Return key",
    "on": ["duo-open", "pro-upright"]
  }
]
```

- `name`: up to 20 small letters, digits and hyphens, a letter first, and no other page's name.
- `press`: what to press, in order. The first is a tab: `control:` and `Chats`, `Needs you`, `PRs`,
  `Issues`, `Workflows` or `Settings`. PRs and Issues share a tab: the walk switches it to the one
  that is asked for. Usage is a row in Settings. `{ "gone": "…" }` between two presses waits until that
  is gone, and presses nothing.
- `shows`: what must be on the screen then. `gone`, if given, is what must not be.
  Most of the screen must also turn dark with the phone. `turns`, if given, is how much is enough, from
  5 to 50 percent: for a page with something on it that keeps its own colors, such as a website.
- `on`, if given, is where the page is: `duo-folded`, `duo-open`, `duo-open-turned`, `pro-upright`.

Text is what a screen reader reads, as in a picture's `.txt`, up to 120 characters; a part of a
longer one will do. It can't start with `-` or `@`, or be two numbers, which the simulator takes for
a place. After the merge nothing reads the file, and any later pull request may delete it. A page
worth walking every time belongs in `PAGES` in `check.ts`.

The demo server's data is all there is to press. A pull request that needs more, such as another
question or ticket, changes or adds `scripts/iphone-pictures/demo-*` files, again with plain names.
`gate` and `check` take those that the commit has changed, added or removed since it left main, whole,
and the rest from the checkout; `report.txt` names them. They are code that runs in the walk itself, so
a reviewer reads them as such. A walk whose steps press the chat "Which Node.js to use" also gets a
server's browser, which the first such walk downloads for each phone, with a made-up page open in that chat. The walk stays the checkout's: data that breaks a standing page misses
that step.

### Requiring it

GitHub itself holds the merge, with a ruleset on the repository. In Settings, Rules, Rulesets, make a
branch ruleset for the default branch with "Require status checks to pass", and add `iPhone check` from
any source. Or, signed in as the owner:

```sh
gh api repos/horststaley/v3studio/rulesets --method POST --input - <<'JSON'
{
  "name": "iPhone check",
  "target": "branch",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
  "rules": [
    {
      "type": "required_status_checks",
      "parameters": {
        "strict_required_status_checks_policy": false,
        "required_status_checks": [{ "context": "iPhone check" }]
      }
    }
  ]
}
JSON
```

From then on every pull request into main needs a `gate` run, also one that can't change the apps. A
direct push to main is refused too, unless its commit already has the status. To turn it off,
disable or delete the ruleset.

## The Mac app

```sh
scripts/iphone-pictures/pictures.sh mac v1.2.3      # a release
scripts/iphone-pictures/pictures.sh mac <commit>    # a commit whose release files were built
```

A commit needs its release files built in the last seven days: start Fork CI by hand on a branch at
that commit with `release_build` ([Release](./03_release.md)). The Mac needs 16 GB of free memory.

It takes the first page, the main window and the settings. The simulated Mac can't be read like the
phones, so the command compares each picture with the bare desktop and with the page before it. It
fails if the app isn't there or a page didn't open, and keeps what was there as `FAILED-….png`.

## What it may reach

Everything runs in a container without capabilities, with at most 10 processors and 20 GB of memory.
It reaches the public internet, for the commit's packages and Apple's downloads, but not this machine,
its home network or the tailnet. `gh` runs outside it, and no sign-in is passed in. One run goes at a
time. The container and the phones are gone when the command ends, also after a failure or Ctrl+C.
After a `gate` that ends early, the status is a failure; if the machine itself goes down, it stays
pending.

## Removing it

```sh
scripts/iphone-pictures/pictures.sh remove
```

This deletes the devices, Apple's systems, the container image and the downloaded builds. The pictures
stay until you delete `~/.local/share/iphone-pictures`.

## Known limits

- The pictures show main's native parts with the commit's JavaScript. A commit's own native change
  shows only with a build of its branch, as above.
- `gate` runs the pull request's head as it is, not merged with a main that has moved on since.
- A pull request that changes a text that `PAGES` looks for, in the app or in the demo threads, misses
  that step, since the walk is still main's. It changes `PAGES` too: read what it changes in
  `scripts/iphone-pictures`, then run `gate` from a checkout of that pull request.
- A dark picture is taken once most of the screen is dark and stands still. A small part that turns
  later, such as a bar at the bottom, can still be light in it.
- A demo file that both main and a pull request changed is the pull request's alone, until it has
  main's.
- Once a fault is off `KNOWN_FAULTS`, a branch without its fix misses that step until it has main's.
- Anyone who may push to this repository can also post a status by that name.
- Parts are pressed the way VoiceOver presses them, so a picture doesn't show that a finger would hit
  them.
- The simulated Mac is pressed by position: if the first page's layout changes, the places in
  `job.sh` need to change too.
