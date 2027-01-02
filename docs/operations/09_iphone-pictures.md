# Pictures of the iPhone app without a Mac

`scripts/iphone-pictures/pictures.sh` shows a commit's iPhone app in pictures. It runs the app on a
simulated iPhone Duo and iPhone 17 Pro on a Linux machine, using
[x86Sim](https://github.com/x86sim/x86sim). It can also take pictures of the Mac app on a simulated
MacBook Air. A service on that machine walks each pull request that can change the app the same way,
tells GitHub whether every step passed, and keeps the pictures where a ticket's run reads them. It
doesn't sign or release an app.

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
stops. Fork CI keeps a build of main's native parts, and of each ready or labelled pull request's, for 90 days
(`simulator-build.yml`). To have one made for another branch, or again after it expired, and then use
it:

```sh
gh workflow run fork-ci.yml --repo horststaley/v3studio --ref <branch> -f simulator_build=true
scripts/iphone-pictures/pictures.sh check <commit> --builds-of <branch>
```

## A pull request, before it merges

Every pull request from this repository's own branches gets the status `iPhone check`; one from a
fork gets none. [The check service](../../loop/checks/README.md) makes it, once it is [set
up](#the-service):

- **A pull request that can't change the apps passes by itself,** within minutes. It touches only files
  that main lists in `scripts/iphone-pictures/cannot-change-the-apps.txt`.
- **Any other waits for the label `loop-check:iPhone check`,** and its status says so. The label has its
  newest commit walked, and each later one for as long as it stays on. A newer commit stops the walk of
  an older one.

### If you build the pull request

1. Add [steps of its own](#steps-of-its-own) for each page that you add or change, so that it is in the
   pictures.
2. Put the label on as soon as the pull request is open, and leave it on:

   ```sh
   gh api repos/horststaley/v3studio/issues/NUMBER/labels -f 'labels[]=loop-check:iPhone check'
   ```

3. Then push once more, with the newest main merged in, or an empty commit if nothing is left to push. If
   the change has native parts of its own, they need a simulator build, and for a draft Fork CI starts one
   only at a push with the label on. Until there is a build, the status says that it waits for one. A walk
   can take some hours and one goes at a time, so push when you are done, not in between.
4. Read a walk that failed. Its status links to the page with its files, a commit that no branch has.
   Fetch single files, as the whole page can be 150 MB:

   ```sh
   gh api 'repos/horststaley/v3studio/git/trees/COMMIT?recursive=1' --jq '.tree[].path'
   gh api -H 'Accept: application/vnd.github.raw' \
     'repos/horststaley/v3studio/contents/files/report.txt?ref=COMMIT'
   ```

   - `files/status.txt` counts the steps that were missed, and `files/report.txt` names each and says why.
   - `files/<phone>/FAILED-….png` is the screen that a step was missed on, and the `.txt` beside it is
     what a screen reader reads there. A failed step was tried twice, so it is rarely chance.
   - `files/log.txt` has the rest. `files/differs.txt` names the pictures that
     [aren't as main's](#which-pictures-differ).

   Fix what your change broke, or correct your step's words if it is the step that is wrong, and push.
   If the status says "Couldn't run", where the page's own `log.txt` may say more, or the reason isn't
   your change, push an empty commit.

### Which pictures differ

The walk compares its pictures with those of main's last walk: the newest walk on this machine that
passed and whose pull request has merged, at the commit that merged. `differs.txt` lists the
pictures that differ, and `differs/` has each of them with main's beside it, main's
first: on the left, or on top. The list starts with the steps that were missed, then the pictures main has none of, then
those that changed. With no walk of main's on the machine, every picture counts as different.

Two walks of the same commit are never the same to the last pixel: ages and times move on, a cursor
blinks, a scroll bar fades. So `compare.ts` lets small differences pass. A picture counts as changed
if a patch that differs is more than 24 pixels wide and high, and over 240 wide or over 60 high, or
if the words on the page differ other than in a time or an age. On real walks, two of one commit and
one of a later commit of that pull request, at most 0.3% of a picture's pixels differed. The patches
were up to 48 pixels high, but for a cursor and a scroll bar, which were 12 wide. To measure again,
compare two walks of the same commit, which should list nothing but steps that only one of them has:

```sh
node scripts/iphone-pictures/compare.ts <walk> <other walk> <empty folder>
```

A change smaller than that, such as the color of one short word, isn't listed. All the pictures are
on the page.

In a ticket's run, up to 24 of these pictures come to the run once every check passed, which is mostly
after the reviews. The reviewer that looks at pictures then gets a look at them alone, and says what it
saw, and the merge card shows them and links to the page (`pictures.check` in [the workflows' settings](../../loop/workflows/README.md#setting-it-up)).
Only the page of the very commit under review counts.

### By hand

```sh
scripts/iphone-pictures/pictures.sh gate <pull request's number>
```

This makes the same walk without the service, which then leaves that commit alone: what `gate` says
counts. Its pictures stay on the machine. Only one walk runs at a time, so `gate` waits for the
service's to end, and the service for `gate`'s.

Run it from a checkout of main: the script, the container and the walk come from the checkout it is
started from, with the garden project and its questions on the demo server. The pull request's are
the app, the server, [steps and demo data of its own](#steps-of-its-own), and what has to fit its
server: the demo threads (`scripts/mobile-showcase-environment.ts`), the helpers that fill the
server and pair with it (`scripts/mobile-showcase.ts`), and the loop's workflows. It takes the pull
request's head as it is on GitHub, walks the same pages as `check`, and posts the commit status
`iPhone check` on that head: pending while it runs, then success only if every step passed, or
failure with what was missed. A later push needs a walk of its own. The status says that the steps
passed, not that a person looked at the pictures. The counts below, such as of crashes, are in the
status of a success; a failure names the missed steps instead, and `report.txt` has the counts of
both.

Both ways of walking have these rules. Where one of them makes `gate` fail or wait, the service says
what it waits for, tries again every 5 minutes, and gives up after 6 hours.

- **Only this repository's own branches.** A run executes the pull request's code on the owner's
  machine, so a pull request from a fork is refused and gets no status.
- **A build of its native parts.** A push with the label on starts one, or to a pull request that is
  ready for review, as does marking it ready, unless main has the same parts. Before `gate`, wait for
  the "Simulator build": without a build the status is a failure.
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

The pictures are in a folder named `…-gate-pr<number>-<commit>`. Each walk deletes those older than 14
days, and downloaded builds of that age. Main's last walk is kept apart, in `main` beside `pictures`,
until a newer one takes its place.

### Steps of its own

A pull request that changes a screen adds a file with a plain name of its own, such as
`scripts/iphone-pictures/steps/gen-1.json`. The walk takes the files that the pull request adds or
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
  Most of the screen must also turn dark with the phone.
- `on`, if given, is where the page is: `duo-folded`, `duo-open`, `duo-open-turned`, `pro-upright`.

Text is what a screen reader reads, as in a picture's `.txt`, up to 120 characters; a part of a
longer one will do. It can't start with `-` or `@`, or be two numbers, which the simulator takes for
a place. After the merge nothing reads the file, and any later pull request may delete it. A page
worth walking every time belongs in `PAGES` in `check.ts`.

The demo server's data is all there is to press. A pull request that needs more, such as another
question or ticket, changes or adds `scripts/iphone-pictures/demo-*` files, again with plain names.
Each walk takes those that the commit has changed, added or removed since it left main, whole,
and the rest from the checkout; `report.txt` names them. They are code that runs in the walk itself, so
a reviewer reads them as such. The walk stays the checkout's: data that breaks a standing page misses
that step.

### The service

It runs as the account that has the phones, and [its own guide](../../loop/checks/README.md) says how to
install it. Its `iPhone check` is the second one in `loop/checks/config.example.toml`: copy that to
`~/.config/loop-checks.toml`, and run `setup phones` above once. Then make the label, and restart the
service if it was running:

```sh
gh label create 'loop-check:iPhone check' --repo horststaley/v3studio
systemctl --user restart loop-checks
```

It uses two commands of the script, which post nothing themselves:

- `skip <commit>` ends with 0 if the commit can't change the apps, and with 3 if it can.
- `run <pull request> <commit> --out <folder>` walks it and puts the files in the folder. It ends with 0 if every step
  passed, 1 if some were missed, 3 while GitHub has no build of the native parts, 4 while the machine is
  too busy, and 5 during another walk.

The script always comes from main, in a clone that the service keeps. So a change to the walk counts once
it is merged.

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

From then on every pull request into main needs the status, which the service posts. Without the service,
each needs a `gate` run, also one that can't change the apps. A direct push to main is refused too, unless its commit already has the status. To turn it off,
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
- The walk takes the pull request's head as it is, not merged with a main that has moved on since.
- A pull request that changes a text that `PAGES` looks for, in the app or in the demo threads, misses
  that step, since the walk is still main's. It changes `PAGES` too: read what it changes in
  `scripts/iphone-pictures`, then run `gate` from a checkout of that pull request. The service can't do
  that: its walk is main's.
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
