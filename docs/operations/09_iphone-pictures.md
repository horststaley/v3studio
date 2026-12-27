# Pictures of the iPhone app without a Mac

`scripts/iphone-pictures/pictures.sh` shows a commit's iPhone app in pictures. It runs the app on a
simulated iPhone Duo and iPhone 17 Pro on a Linux machine, using
[x86Sim](https://github.com/x86sim/x86sim). It can also take pictures of the Mac app on a simulated
MacBook Air. It takes pictures and nothing else: it doesn't sign or release an app, and GitHub's
checks stay as they are.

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
both phones to a throwaway server with made-up projects, threads, tickets and workflow questions, and
walks the chats, a thread, Needs you, a question, answering it, the workflows, the settings, a
workflow's settings, the list of models for its planner, and a project's tickets. The Duo is folded, open, and open and turned. The
iPhone 17 Pro is only upright: the app turns only on a phone with a hinge. Every page is taken in
light and in dark.

The command ends with the folder it saved, under `~/.local/share/iphone-pictures/pictures`. Each
`.png` has a `.txt` beside it with what a screen reader reads there. `report.txt` names the commit and
any page that went wrong, whose last screen is `FAILED-….png`, and `log.txt` has the rest. The command
fails if any page did.

If the commit changes the app's native parts, no build of main has them, and the command says so and
stops. Fork CI keeps a build of main's native parts for 90 days (`simulator-build.yml`). To have one
made for a branch, or again after it expired, and then use it:

```sh
gh workflow run fork-ci.yml --repo horststaley/v3studio --ref <branch> -f simulator_build=true
scripts/iphone-pictures/pictures.sh check <commit> --builds-of <branch>
```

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

## Removing it

```sh
scripts/iphone-pictures/pictures.sh remove
```

This deletes the devices, Apple's systems, the container image and the downloaded builds. The pictures
stay until you delete `~/.local/share/iphone-pictures`.

## Known limits

- The pictures show main's native parts with the commit's JavaScript. A commit's own native change
  shows only with a build of its branch, as above.
- Parts are pressed the way VoiceOver presses them, so a picture doesn't show that a finger would hit
  them.
- The simulated Mac is pressed by position: if the first page's layout changes, the places in
  `job.sh` need to change too.
