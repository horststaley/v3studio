# v3studio-update

One command puts a new version of V3 Studio on its server, and keeps a way back:

```sh
sudo v3studio-update COMMIT                       # put a commit of main on the server
sudo v3studio-update --dry-run COMMIT             # name each step and do none
sudo v3studio-update --wait 240 COMMIT            # wait up to 4 hours for what is at work, not 1
sudo v3studio-update --back COMMIT                # go back to the copy of an earlier version
sudo v3studio-update --back --old-database COMMIT # and to that copy's database and settings
sudo v3studio-update --recover                    # finish what a power cut interrupted
```

`COMMIT` is all 40 hex digits. The user V3 Studio runs as needs no password for it.

## What is trusted

**Whoever can put code on `main` of the repository in `/etc/v3studio-update.conf` can put it on the
server.** There it runs as the server's user, and as the users of the box launcher, the egress proxy,
the warden and the login store, which can read every login. No password stands in between, only GitHub's rules for `main` and its checks. So protect
`main` as you would the server.

Trusted too: GitHub's answers over TLS, the packages the lockfiles on `main` name, and the build tools on
the machine, which only root may be able to change (`NODE` and `BUILD_PATH` in the config).

Not trusted:

- **The caller**, which agents run beside. The command takes options and a commit, nothing else. It does
  its work in a unit that systemd starts, so the caller's environment, folder and open files don't reach
  it.
- **The server user's files.** Root never opens one. What reads or writes them runs as that user, so a
  link planted there leads only where the user could go already.
- **What the build leaves.** An account of its own, `v3studio-build`, builds in an empty folder, in a unit
  that can write nothing else. Once nothing of it runs, root copies plain files, folders and links that
  stay inside, and refuses the rest. Root runs nothing that was built.

## What an update does

| Step                                                                                                                                                                                                         | If it fails                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| 1. Asks GitHub whether the commit is on `main`, newer than what runs, and has every check green                                                                                                              | Nothing changed                                                                                        |
| 2. Fetches and builds it as `v3studio-build`                                                                                                                                                                 | Nothing changed                                                                                        |
| 3. Checks that it changes no unit or `sudo` file, and that the disk has room                                                                                                                                 | Nothing changed                                                                                        |
| 4. Waits until no agent works (no workflow step of an agent, no thread's turn, no box) and no paid experiment is going: one is until its program says that all is stopped, also when its run was cancelled   | Nothing changed; it names what is at work                                                              |
| 5. Stops the server and looks again. If work started just then, it starts the server and goes back to 4                                                                                                      | The server starts again                                                                                |
| 6. Copies the database, `settings.json`, `keybindings.json` and the programs                                                                                                                                 | The server starts again                                                                                |
| 7. Puts in the server, the workflow files and their packages, and the box launcher, proxy, warden and login store where they differ. It restarts each of the last three if its own changed, or it had failed | The old programs go back, and the server starts. Its database goes back too if it had been replaced    |
| 8. Starts the server and waits for its answer, which comes only once its database steps are done                                                                                                             | The old programs, database and settings go back, and the server starts. It prints what the server said |
| 9. Checks that the workflow files loaded and the list of runs isn't empty                                                                                                                                    | It says so and ends with 3, but undoes nothing: the server has answered, so it may hold new work       |

A skipped check counts as green, since Fork CI skips some jobs on every commit; a commit with no check that
succeeded is refused.

The way back runs however the update ends, also when it is killed. It goes on when its caller goes away,
as a caller that runs under the server does when the server stops. A second update at the same time is
refused. Each run's log is in `/var/log/v3studio-update`, for the server's user to read.

When a database goes back, the one it replaces isn't deleted: it stays in `userdata/update-replaced-…`
until the next time one goes back.

## Going back

`--back` needs a copy: the last three are in `/var/lib/v3studio-update/copies`, each named by its time
(UTC) and the commit that ran then. It first copies the present state, like an update.

- If the database took no new step since, only the programs change, and today's database stays.
- If it did, the older server can't use today's database. The command stops and says so. With
  `--old-database` the copy's database and settings go back too: **what was done since that copy's time
  leaves the server**, and is only in the new copy.

## Setup

Once, by the owner, from the checkout the server runs from:

```sh
sudo loop/update/setup.sh          # writes /etc/v3studio-update.conf and stops
sudoedit /etc/v3studio-update.conf # this machine's service, port, folders and tools
sudo loop/update/setup.sh          # does the rest
sudo systemctl restart v3studio    # when no agent is at work
```

It sets up `v3studio-project` and `v3studio-root` too (below). It makes the `v3studio-build` account, copies the
version that runs now into `/opt/v3studio` (the files git tracks and what was built from them, so no config or
key in the checkout comes along), points the service at `/opt/v3studio/current` with a drop-in, and installs the
commands and their `sudo` rules.

**Before the restart, the service must set `LOOP_PROJECTS` to its projects file.** A `projects.json` beside
`ticket.ts` stays in the old checkout, where the server no longer looks, and without one no ticket starts a
workflow. The setup says so if it finds one there. And if the service has an `EnvironmentFile` that sets
`T3CODE_WORKFLOWS`, take that line out: it would win over the drop-in.

From then on the server's program and its workflow files are root's. V3 Studio can no longer change a
workflow file from the app, and "touch `ticket.ts`" needs `sudo`:
`sudo touch /opt/v3studio/current/loop/workflows/ticket.ts`.

### When it stops for a unit or sudo file

The command never installs a systemd unit, a `sudo` rule, a config, a key, a limit, a box image or a new
version of itself. A commit whose `.service`, `.socket`, `.timer`, `.mount` or `.sudoers` files differ from the
ones the setup last saw is refused, with their names, since its programs may need them. Then, as the user
V3 Studio runs as, from a fresh checkout of that commit:

```sh
git clone --filter=blob:none https://github.com/OWNER/REPO.git ~/v3studio-new
git -C ~/v3studio-new checkout --detach COMMIT
~/v3studio-new/loop/update/setup-version.sh COMMIT
```

The script builds the loop's programs, then asks for the password and runs `loop/boxes/setup.sh`,
`loop/vault/setup.sh` where the login store is installed, and `loop/update/setup.sh`, which notes that this
machine has the files. It refuses a version older than the one that runs, and so does `loop/update/setup.sh`.

The setup also leaves that list in `/opt/v3studio/units`, for V3 Studio to read: its card for an update
(`loop/workflows/README.md`, "An update of the server") then has these three lines in place of a Yes. Nothing is
decided by that copy.

The files are compared with those of the checkout the setup ran from, not with the ones in `/etc`, so a
change you made there by hand doesn't stop an update, and isn't looked at.

## v3studio-project

A second command adds a project to this machine's settings, once you said Yes to its setup in V3 Studio.
The workflow `loop-project-setup` runs it (`loop/workflows/README.md`, "Setting up a project"):

```sh
sudo v3studio-project add RUN            # set up the project you said Yes to in that run
sudo v3studio-project build RUN          # only build the workspace it needs, and try it
sudo v3studio-project rebuild            # build each project's own workspace again whose standard one changed
sudo v3studio-project back OWNER/NAME    # give a project the workspace it had before
sudo v3studio-project images [--remove]  # list the images built here that no project uses, or remove them
sudo v3studio-project list               # name the workspaces and site lists a project can pick
sudo v3studio-project packages NAME      # list the Ubuntu packages a standard workspace has
sudo v3studio-project --recover          # put back what a power cut interrupted
```

With `--now` at the end, `add`, `rebuild` and `back` don't wait for a quiet moment.

`add` and `build` take a run's id. Everything `add` adds comes from the run's question in V3 Studio, which
`loop-warden project` reads by the rules a merge's Yes has: from one of your confirmed sessions, to this
asking, on a card that showed exactly these settings (`loop/warden/README.md`, "A project's setup"). The
caller, the workflow and the repository can't add a word. As with an update, the work runs in a unit of
systemd's.

What it adds, all or nothing:

| File                                            | What                                                                                                                                |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `/var/lib/loop-warden/config.json`              | The repository in `gate.repos`, the project in `daily_floors` and maybe `builders_change_ci`, its account in `github.installations` |
| `/var/lib/loop-warden/policies/project-*.cedar` | Tokens, branches and PRs for its agents, and no push to its base                                                                    |
| `/var/lib/loop-proxy/config.json`               | The repository in `projects`, with a site list that is there already                                                                |
| `/usr/local/libexec/loop-box/config.json`       | The project's folders in `projects`, with the images of a workspace that is there already                                           |
| `/var/lib/v3studio-project/workspaces.json`     | What the project's own workspace is made of, if it has one (below)                                                                  |
| `/var/lib/loop-homes`                           | A home of 20 GiB for its dispatcher, when the workspace has an image for one and `homes` is set (`loop/boxes/README.md`)            |

- **It only adds.** Another project's values and the shared ones stay as they are. A value of this project
  that is there and differs is a refusal: change it by hand. Only the packages added to its workspace, or its
  image file, may be others. A repository in `gate.repos` without checks counts as having none yet. The files
  come out with their JSON laid out afresh.
- **It restarts nothing while an agent works.** `add` looks every 5 seconds for a moment without one, for
  15 minutes, and reads the Yes and the files again after it. Then it ends with 4, and the workflow tries
  again later. Only the services whose files changed restart: the warden, the proxy or both.
- **Each program reads its new settings before they are in force.** If a service doesn't start with them,
  or the command is killed, every file goes back, the home it made goes, and the services start again. A
  file that someone else changed meanwhile stays as they left it.
- Run again, it adds what is missing, and does nothing when all is there. A dispatcher's home that is there
  but isn't mounted gets mounted.
- `add` ends with 3 when the warden's GitHub App has no access to the repository. `build` needs none.

### A project's own workspace

The setup's card can name Ubuntu packages to add to a workspace for that project alone. `build` and `add`
then make an image for each role from the standard one and these packages, as `BOX_USER` of
`/etc/v3studio-update.conf`, never as root (`loop/boxes/README.md`, "A project's own packages"). Without a
`BOX_USER` the setup offers none.

Or it names an image file in the project's repository, at a commit. The images are then built from that file
with that commit's files, which the server's user takes from the project's folder here
(`loop/boxes/README.md`, "A project's own image file").

- `workspaces.json` keeps, for each project, the standard workspace, the packages or the image file (its path,
  its commit and its text's digest), the standard images it was made from, its own images, and the same of the
  one it had before, if there was one. The launcher reads only its own config, which names the images by their
  digests.
- **Building disturbs nobody.** It needs no idle moment and changes no setting. If one image can't be built,
  none is put in. One build or update runs at a time: a second one ends with 4.
- **Switching waits.** A project that is set up gets its new images once no agent is at work anywhere on the
  server, for which `add`, `rebuild` and `back` wait alike. Its boxes start from them from then on.
- **Going back:** `back` swaps the project's images with those it had before, once they start and no agent is at
  work. Run again, it swaps them back. No Yes is read for it, so it is the one thing here that asks for your
  password.
- **A new standard image** goes in the launcher's config by hand, as before. The workflow
  `loop-workspace-rebuild` runs `rebuild` each day at 04:30, which builds each project's own workspace on it
  from the saved list, or from the same image file at the same commit. A project whose build fails keeps what
  it has, and the run says why. One you took back to an older workspace stays there until there is a newer
  standard one. A project with neither packages nor an image file isn't touched.
- Images you put in a project's settings by hand count as its new standard ones: `rebuild` adds its packages
  to them, or builds its image file on them.
- `images` names those no project uses now or can go back to, with their sizes. `--remove` removes them.

`list` prints names, and each project's image file by its path in the repository and its commit. It prints no
path on the server, no image and no key. Its logs are in `/var/log/v3studio-project`, for the
server's user to read; a try that ended with 3 or 4 leaves none. No update can start while it waits.

## v3studio-root

A third command runs one command as root, once you said Yes to exactly it in V3 Studio, so nobody types
the server's password for it. The workflow `loop-root-command` puts up the card and runs it
(`loop/workflows/README.md`, "A command as root"):

```sh
sudo v3studio-root run RUN  # run the command you said Yes to in that run, or say how it went
```

It takes a run's id and nothing else. The command, its scripts and its time limit come from the run's
question in V3 Studio, which `loop-warden root` reads by the rules a merge's Yes has
(`loop/warden/README.md`, "A command as root").

**It runs nothing until you add your phone**, once, with `sudo loop-warden phone add CODE` and the code the app
shows in Settings, Sharing & access. V3 Studio keeps your answers as the server's own user, and a thread that
isn't in a box runs as that user too, so it could make up a Yes. It can't make up your phone's signature, and the
warden takes a Yes to a root command only with one ("Signed answers" there). With no phone added, it takes none.

- **A Yes gives that command all of root's rights.** Nothing checks what it does, and nothing holds it in:
  your Yes is the decision, and the card says so.
- **What runs is what the card showed.** The scripts are written new from the card's text into
  `/var/lib/v3studio-root/runs/RUN/files`, which only root can enter, and compared with the digests on the
  card. The command starts there, as a list of words that no shell reads.
- **A Yes counts for 15 minutes and for one start.** V3 Studio says when you gave it. Whatever it says, a Yes
  that your phone signed more than an hour ago doesn't count. The start is noted on the disk before it
  happens. Asked again, the command only says how it went, or that it goes on. If the start is noted and no end
  ever was, as after a power cut, it says `unknown`, names the log, and starts nothing: a second try is a new
  card.
- **It runs in a unit of its own**, `v3studio-root-command`, with only `PATH`, `HOME` and `LC_ALL` set and no
  input. At the end, or at the time limit, systemd ends every process left in the unit, by force after 10
  seconds.
- One command runs at a time. It holds up no update and no project's setup, and may start either.

The whole output is in `/var/lib/v3studio-root/runs/RUN/output`, for root alone. The last 4000 bytes go to
the workflow, and so to the agent that asked, and into `/var/log/v3studio-root`, for the server's user to read.
In both, each byte that isn't plain ASCII is a `?`.

## Known limits

- `v3studio-root` ends what is in the command's unit. What a command has another service start, as
  `systemctl start`, `systemd-run`, `su -` or a container's daemon do, goes on after it.
- Nothing limits how much a command prints, and the folders in `/var/lib/v3studio-root/runs`, with each whole
  output, stay until root removes them. A run's folder holds the notes of its command's start and end, so leave
  it until the run in V3 Studio has ended. In `/var/log/v3studio-root`, only the newest 20 logs stay.
- A paid experiment can hold an update up for hours, and one that doesn't stop holds it up until it does:
  the owner is told of that.
- A busy loop may leave no moment without an agent. Then the wait runs out and nothing changes. A thread
  that waits for an answer counts as at work.
- After a power cut in the middle, the server starts with the version it was at. The next run, or
  `--recover`, puts it right, without waiting for agents. If a database was just being put back, that starts
  over: what the server did since the cut is then only in `userdata/update-replaced-…`.
- If the way back fails too, say on a full disk, the command says so. The next run or `--recover` tries
  again. The server stays stopped only if it can't start, or if its database is missing, since it would
  begin an empty one.
- `v3studio-project` looks for agents just before it restarts a service, and the server goes on meanwhile. An
  agent that starts in that moment may find the warden or the proxy away; its step then fails and says so.
- The server's own user could answer in the server's place, or change its database, at any time. That can
  make an update look better or worse than it went. It gives no more than that user has. For `v3studio-root` it
  can hold a signed Yes back for up to an hour, or keep it from counting, but not make one or change it.

## Checks

`tests/container.sh` runs `tests/update.sh` in a container with a systemd of its own, by rootful podman
(Fork CI's Loop Box job): the setup and the real command, against a stand-in GitHub, server and build tools.
It covers each refusal, a hostile caller, a changed lockfile, a build that fails or leaves odd files,
agents and a paid experiment at work, a second update, a version that crashes, an update killed midway, a warden that doesn't
start, planted links, going back with and without the old database, the three copies, an empty workflow
list, a changed unit file, and a recovery from what a power cut leaves.

`tests/project.sh` does the same for `v3studio-project`, in a container of its own, with the loop's own
warden, proxy and launcher: a caller's odd words, a No, another session's answer, another asking, a changed
body, an App without access, an agent and an update at work, a service that doesn't start, a kill midway, a
file a program refuses, the project added and nothing else, the same again, other settings for it, and a
recovery. For a project's own workspace: a build that fails, one that is killed, a second one while it runs,
the switch only when no agent works, the way back, a changed standard image, and the images that are left
over. For an image file: a build that fails, a No, a commit the server doesn't have, the build for each role,
a later commit without a Yes and with one, a changed standard image, and the way back. `home.sh` and
`packages.sh` are stand-ins there (`loop/boxes/tests` tries the real ones).
`loop/workflows/test/projectSettings.test.ts` covers what is added to each file, and each refusal.

`tests/root.sh` runs after it, in the same container, for `v3studio-root`: a caller's odd words, no answer, a
No, another session's Yes, another asking's, a late one, a changed command, a changed script, another
server's card, no phone added, a Yes that isn't signed, or was signed by a phone that isn't added, for another
run, asking, question, answer, server or text, or more than an hour ago, a phone that was removed, words a
shell would change, the environment, a used Yes, a failed command, a process that ignores the time limit, a
caller and a watching unit that are killed, a second command meanwhile, and a crash before and after the start
is noted. `loop/workflows/test/rootProgram.test.ts` tries the crashes and the changed script with stand-ins for
systemd.
