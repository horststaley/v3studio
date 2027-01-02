# Checks on the owner's own machine

A small service for a machine that has what V3 Studio's boxes and GitHub's runners don't, such as simulated iPhones or an
NVIDIA card. It finds the pull requests that ask for one of its checks, runs it, and posts the result to GitHub as a
commit status. A V3 Studio ticket waits for that as for any other check.

It has one program, `loop_checks.py`, which needs Python 3.11, git and `gh` signed in, and one systemd unit. It opens no
port. GitHub is the queue: every minute it reads the open pull requests, and what it keeps of its own is a small file.

## Asking for a check

Put the label `loop-check:NAME` on the pull request, `NAME` being the check's name in the service's settings:

```sh
gh api repos/OWNER/REPO/issues/NUMBER/labels -f 'labels[]=loop-check:x86Sim'
```

A box's builder can do that with its own token. A check with a `skip` command answers every pull request from
the repository's own branches, also without the label: one that it has nothing to do for passes within
minutes, and any other is told to add the label. The status has the check's name, and says:

| Status  | Its words                           | What it means                                                                           |
| ------- | ----------------------------------- | --------------------------------------------------------------------------------------- |
| pending | Add the label loop-check:NAME: …    | The commit needs a run, and no one has asked for it. Only from a check with `skip`      |
| success | Nothing to run: …                   | No file of it changes what the check looks at. Only from a check with `skip`            |
| pending | Waiting for the test machine: …     | Another run is going, GitHub has no app of the commit, or the machine has no room       |
| pending | Running on the test machine since … |                                                                                         |
| success | Passed in 31 min                    | The command ended with 0 and left the file that says it came to its end                 |
| failure | Failed in 31 min                    | The same, with 1                                                                        |
| failure | Timed out: stopped after …          | It took longer than the check's time limit                                              |
| error   | Couldn't run: … and the reason      | It never began, or stopped before its end; log.txt may say more. Never counts as passed |

- Only the newest commit counts. A newer one takes the place of one that waits, and stops a run of an older one.
- To have a commit checked again, push an empty commit on top. Taking the label off and putting it on again runs the
  check again too, but until the service has seen that, the old result still counts, and a ticket may go on with it.
- A result stays once its label is taken off.
- **A run started by hand counts.** If a commit has a status by the check's name that has no link, someone's
  own run posted it, such as `pictures.sh gate`. The service then leaves that commit alone, whatever the
  status says; its own statuses all have a link, to the pull request where there is no page. If a run by
  hand broke off and left its status pending, run it again or push.
- Bring the branch level with the main branch before you ask. GitHub builds a pull request merged with the main branch, and
  `x86sim.sh` takes only an app built from the very commit, so once the main branch has moved on, waiting doesn't help.
- Only the repository's own branches. The label does nothing on a pull request from a fork, which is looked at again
  right before the run.

**Its files.** Once the command has run, the status links to a page on GitHub, also while it waits to be run again. The page
has `result.txt`, the command's output in `log.txt`, and the run's logs and pictures in `files/`. They are one commit in
the repository, which no branch has. The link ends with its id, so in a box, whose git and `gh` reach GitHub:

```sh
git fetch origin COMMIT && git show --stat COMMIT && git show COMMIT:files/results.txt
gh api -H 'Accept: application/vnd.github.raw' 'repos/OWNER/REPO/contents/files/home-screen.png?ref=COMMIT' > home.png
```

A page can be large: the iPhone check's is up to about 150 MB, with 100 to 200 pictures. A box fetches the
files it needs with the second command, not the whole commit. What would make a page larger than 300 MB is left out,
and counted in `result.txt`.

The commit is kept by the ref `refs/loop-checks/NAME/NUMBER`, one for each check and pull request, with the name in small
letters and a `-` for anything but letters and digits. The next run takes its place, and it is deleted at the first run
after the pull request closed. Whoever can push to the repository can push such a ref too: what counts is the status and
the commit it links to.

**They are public where the repository is.** The account's name, its home folder, the host's name and the words in `hide`
are taken out of every text and of the status's words, and packed logs (`.gz`) are unpacked for that. So are ids of the
form a graphics card has, which hides a simulator's own id too, and the IPv4 addresses of private networks and tailnets.
Only texts and pictures go. The files that the check's `private` names are left out, and so is a picture with one of those
words of five letters or more in its bytes (shorter ones turn up there by chance), a hidden file, a link, or anything else.
`result.txt` says how many were. The service reads nothing but the folder it gave the command, so no play session of the
owner's.

## What is trusted

- **The account it runs as,** and that account's settings here. Only they say what runs.
- **The branch a check names,** such as Corncob's `master`. The command is taken from a clone of it that is brought up to
  date before each run, never from the pull request. What keeps the pull request's code away from the machine is that
  command: `x86sim.sh` runs it in a container without a network. Give the service no command that doesn't.

The `skip` command comes from the same clone. It only reads which files the commit changes, and runs outside a
container, so it must run nothing of the pull request's.

Not trusted: the pull request. Of it, only its number and its commit's 40 digits are used, once each has the right
shape, and only the commit goes into the command. Its title, branch and other labels go nowhere.

A box's token has no right to commit statuses, so a builder can't post a result itself. The service posts with the
account's own `gh` and needs no other key.

## V3 Studio's side

A ticket's run treats the label as a check that has to finish: it waits from the moment the label is on, also before the
service has seen it. The run's page then says what the status says, such as "x86Sim: Waiting for the test machine: another run is
going there". A failure goes back to the builder with the status's words and link.

How long it waits is the project's **Look at the checks every** times **Looks before it gives up**. The 2 minutes and 60
looks it starts with are 2 hours: enough for GitHub to build the app and for a run of 30 minutes behind another.

When the machine has no room, or the app is never built, one of the two gives up first:

- **The ticket, with 60 looks,** after 2 hours, as the example's `wait_hours` is 4. The run stops, and its page and a comment
  on the pull request say "CI didn't finish in time. x86Sim: Waiting for the test machine: too little memory, disk or
  processors are free". The service goes on, and a result it posts later stays on the pull request for whoever starts the
  ticket again.
- **The service, with 180 looks,** which are 6 hours. After its 4 it posts "Couldn't run in 4 h: too little memory, disk
  or processors are free", which goes back to the builder like any failed check.

Set 180 looks where the machine is often busy.

Tell the project's builder in its brief when to ask, for example:

> When you change the iPhone app, merge the main branch into yours, push, and put the label `loop-check:x86Sim` on your
> pull request. If that check says "Couldn't run", read its log.txt: if your change isn't the reason, push an empty commit
> to have it tried again.

To have a merge need the check always, name it in the repository's rules or in the warden's `required_checks`. Then every
pull request has to carry the label. With a `skip` command, only one that needs a run does.

**A check that takes pictures.** Name it in the project's `pictures.check` (`loop/workflows/README.md`), as the iPhone
check is. The run then waits for its answer on every pull request, and sends the builder back if the label is missing.
It brings the pictures that the page's `files/differs.txt` names, from `files/differs/`, to the reviewers and the merge
card, and its briefs tell the builder about the label. The run stops when its looks at the checks run out, so give the
project more of them than `wait_hours` and `minutes` take together. For the iPhone check's example that is 17 hours, 6
of waiting for a build or for room and 11 of walking: 540 looks, 2 minutes apart, are 18. A walk takes up to an hour
when all goes well. One that has to wait for other pull requests' walks first takes longer than the two settings say.

## Settings

`~/.config/loop-checks.toml`, as in `config.example.toml`. `machine` is what a waiting ticket calls the machine, and
`hide` are more words to take out of files. Each `[[check]]` has:

| Setting      | What it is                                                                                                             |
| ------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `name`       | The status's name, and the label's after `loop-check:`                                                                 |
| `repo`       | The repository, as `OWNER/NAME`                                                                                        |
| `branch`     | The branch the command is taken from                                                                                   |
| `command`    | The program and its words. `{commit}` becomes the commit, `{out}` an empty folder for its files                        |
| `skip`       | A command that says of every pull request's commit, `{commit}`, whether it needs a run: 0 for no, 3 for yes. Optional  |
| `minutes`    | The time limit. Then it is told to stop, with 2 minutes to clean up                                                    |
| `later`      | The exit statuses that mean "not now", each with its reason. It is tried again every 5 minutes                         |
| `wait_hours` | How long that goes on, from the first try, before it couldn't run                                                      |
| `finished`   | A file that a run leaves in `{out}` only when it came to its end. When it's missing, the check couldn't run. Optional  |
| `private`    | The files in `{out}` that never leave the machine, as patterns in which `*` stands for anything, folders too. Optional |
| `lock`       | The file the tool locks while it runs, so that a run started by hand or by loopd isn't taken for a slow one. Optional  |

A `skip` command that ends any other way is tried again at the next look. Until then a commit without the label has no
status, and one with it is run. Its answer stands for that commit, as a result does, also once the main branch has moved on.

The checks run one at a time, those of all repositories together, the longest waiting first. Whether the machine has room
is the command's to say, by an exit status in `later`, as `x86sim.sh` does with 4. A second check, such as one for frame
times on the graphics card, is another `[[check]]`.

The unit has a low `CPUWeight=` and `IOWeight=`. A podman container isn't in the unit, so they don't reach it: `x86sim.sh`
gives its own a low share.

## Setting it up

As the account it is to run as, from a checkout of `main`, with the simulators made (`x86sim.sh setup`):

```sh
install -D -m 0755 loop/checks/loop_checks.py ~/.local/lib/loop-checks/loop_checks.py
install -D -m 0644 loop/checks/loop-checks.service ~/.config/systemd/user/loop-checks.service
install -D -m 0600 loop/checks/config.example.toml ~/.config/loop-checks.toml      # then edit it
~/.local/lib/loop-checks/loop_checks.py try x86Sim NUMBER                           # posts and sends nothing
gh label create loop-check:x86Sim --repo OWNER/REPO
loginctl enable-linger
systemctl --user daemon-reload
systemctl --user enable --now loop-checks
journalctl --user -u loop-checks -f
```

A check's command gets the umask 022, whatever the service's own is, so that a container can read the files it makes as
another user. It gets the service's environment. When a tool needs a variable of its own, or a folder first in `PATH`, set
it with `systemctl --user edit loop-checks`, which keeps it apart from the unit here:

```ini
[Service]
Environment=PATH=%h/tools/bin:/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin
```

`try` has the environment of the shell it is started from. It doesn't run beside the service: stop that first, once it is
installed.

`try` makes one run of a pull request's newest commit, with or without the label, and prints what it would post and the
folder it would send. It keeps that folder in `~/.local/state/loop-checks`, for you to delete.

A restart of the service or of the machine stops a run and makes it again. A run that is cut short three times without the
service being stopped properly couldn't run.

**Updating it.** Install `loop_checks.py` again as above, and `systemctl --user restart loop-checks`. Statuses that a
version from before `skip` posted have no link where there was no page, and would be taken for a run by hand: update
while no check waits.

To remove it: `systemctl --user disable --now loop-checks`, and delete the files above and `~/.local/state/loop-checks`.

## Tests

```sh
python3 -B loop/checks/tests/loop_checks_test.py
```

They run the program with stand-ins for `gh`, for GitHub's git and for a check's command.
