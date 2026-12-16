# loop-box

`loop-box` runs each loop agent session in a rootless podman container of its own, as the agents'
user, `loop-agent`. V3 Studio names it as a provider's program, and it starts the provider inside
the box with V3 Studio's arguments, passing stdin, stdout, stderr, signals and the exit code
through unchanged.

## How a launch goes

The owner adds a provider instance (say "Claude (boxed)") whose binary path is
`/usr/local/bin/loop-box-claude`, and names it in the workflow steps that should run boxed. The
part of the name after `loop-box-` is the provider, looked up in the config. Only `claude` and
`codex` can be boxed: V3 Studio starts their steps' sessions as processes of their own, with the
step in their environment. Another provider's step could share the process of an ordinary
thread, which runs unboxed, so the config can name no other provider and the launcher starts
nothing under another name.

1. V3 Studio starts `loop-box-claude` in the session's worktree. A session that isn't a workflow
   step (no `T3CODE_WORKFLOW_RUN_ID`: a version probe, Claude's compaction, an ordinary thread)
   runs the provider's `host_program` unboxed, as it would without the launcher.
2. The worktree must be a direct child of a project's `worktrees` folder in the config. The
   launcher gives `loop-agent` that worktree by ACL (below).
3. It asks the warden for the session's credentials: `{"op":"credentials","run","step","repo"}`,
   the repo being the project's. A refusal, or no warden, ends the launch with the warden's
   reasons; nothing has started.
4. It runs `sudo -n -u loop-agent -- /usr/local/libexec/loop-box/loop-box inner run …`, with only
   the token, the proxy ticket and the thread id in sudo's environment. That inner half checks its
   arguments again, as `loop-agent`, against the root-owned config, and becomes
   `podman run` with options it builds itself. The provider's arguments come after the image,
   where podman reads none of them as its own.

Each step `exec`s the next (the launcher becomes sudo, the inner half becomes podman), so V3
Studio's signals reach sudo, which relays them, and podman's `--sig-proxy` passes them to the
program through `--init`. The program's stdio is podman's own (`--log-driver=passthrough`): no
copy, no log. The exit code is the program's, or 128 plus the signal that killed it. A failure of
the launcher's own exits 125, as podman's does.

## What the box enforces

- **Mounts:** the worktree, read-write, at its own path, and nothing else of the host. Its `.git`
  file, which names the owner's repository, is mounted read-only over itself, so the box can't
  change, rename or remove it, and a worktree whose `.git` isn't such a file of the worktree's
  owner starts no box. The image's root is read-only; `/home/box` (its `HOME`) and podman's `/tmp`, `/run` and `/dev/shm` are
  tmpfs, counted in its memory.
- **Network:** none. Every box runs with `--network=none`: a loopback interface and nothing
  else, so it reaches no other box, nothing on the host and nothing outside, the provider's own
  API included. The config has no setting that changes it. The egress proxy's ticket decides how
  each box reaches the proxy.
- **Who it runs as:** `loop-agent`'s rootless podman, with `--userns=keep-id` (inside, the
  program is `loop-agent`'s uid, not root), every capability dropped, and `no-new-privileges`.
- **Limits:** 16 GiB of memory and no swap beyond it, 4,096 processes, and a time limit (4 hours
  by default) after which podman's `--timeout` stops the container. Each is in the config.
- **Disk:** a user quota on `loop-agent` of 20 GiB and 2,000,000 files, on the filesystem of the
  owner's home, where the worktrees are, when that filesystem has user quotas on. It counts the
  bytes and files every box makes there, all boxes together, but not what a box adds to a file
  of the owner's it was given, which counts against the owner. The launcher looks at every name
  in the worktree at each launch, one at a time, and starts no box for a worktree of more than
  2,000,000 names. See "Disk".
- **Environment:** `GH_TOKEN` (the warden's token for the project's repo), `LOOP_PROXY_TICKET`,
  `T3CODE_THREAD_ID`, `T3CODE_WORKFLOW_RUN_ID`, `T3CODE_WORKFLOW_STEP` and `HOME`, beside the
  image's own. Values reach podman by name from its environment, never in its arguments. Nothing
  else of V3 Studio's environment, the owner's API keys among it, gets in.
- **The sudoers line** (`loop-box.sudoers`): members of `loop-callers` may run
  `/usr/local/libexec/loop-box/loop-box` as `loop-agent` with no password, and nothing else. sudo
  keeps three variables, starts no terminal, and neither logs nor mails a run, allowed or
  refused, nor its input or output, whatever the rest of sudoers sets: a session's arguments and
  stdio are its own. No credential is in any argument of the launcher, sudo or podman: V3 Studio
  gives Claude and Codex their MCP credentials over stdin, and the warden's grant travels in
  sudo's kept variables and podman's environment. The line names the launcher, not podman: a
  sudoers rule can't limit podman's options (its wildcards match spaces and any option), so the
  root-owned launcher builds them from its root-owned config, and refuses to run as anyone but
  `loop-agent`. Boxes serve one caller, the owner: `loop-callers` holds only the owner, and the
  inner half, which a member can ask for directly, past the outer half's ACL walk and warden,
  takes its caller from sudo's own `SUDO_UID` and refuses anyone but the owner the config names,
  before it reads a path. It also boxes only a worktree its caller owns, labels the box with the
  caller's uid, and `clean` and `stale` see only the caller's boxes.

The warden sees none of this: it hands out credentials. The box is the wall.

## What waits on later tickets

- **The egress proxy.** Until it exists a box has no network at all, so a provider in it can't
  reach its API or GitHub. The proxy will take the warden's proxy ticket, and its ticket decides
  how each box reaches it.
- **Git in a linked worktree.** V3 Studio's worktrees are `git worktree`s, whose `.git` names a
  folder in the project's checkout. The box mounts only the worktree, so git in it can't commit.
  Mounting the shared `.git` would let a box change hooks and config the owner's own git runs.
  GEN-100 gives each boxed step a self-contained checkout. Until then, a box writes the worktree
  the owner's own tools then read: run git, and tools that take settings from the folder they
  run in, at a boxed worktree's root only, never in a folder below it. M1 runs no boxes until
  GEN-100 lands.
- **Host paths in the provider's arguments** (an attachments folder, a settings file) don't exist
  in the box, and V3 Studio's MCP server, on the host's loopback, isn't reachable from it.
- **Credentials past the hour.** The warden's token lasts GitHub's hour; a box that runs longer
  keeps it, dead, until the proxy hands out fresh ones.
- **A step continued on a linked machine.** On this machine, a step that continues another step's
  thread gives it its own run and step, and a step can't continue a thread no step started. A
  linked machine can't be told either, so until GEN-101 lets it carry the step, a step that would
  continue a thread there is refused before anything is sent, and fails. Starting a new thread on
  a linked machine is unchanged, and so is asking that thread again for the result its step owes.
- **A per-box disk limit.** Rootless podman can't give a bind mount a quota, and its own
  `--storage-opt size` needs XFS or Btrfs and covers only the image's layer, which is read-only
  here anyway.

## Worktree access: ACLs

V3 Studio makes worktrees as the owner, and the box, as `loop-agent`, must write to its own. The
launcher, running as the owner, gives `loop-agent` read and write on everything the owner owns in
the one worktree but its `.git` (search on folders, and execute where the owner's file has it), a default ACL on
each folder so files either side makes there stay open to the other, and search alone on each
folder above the worktree that the owner owns and `loop-agent` can't search (the home, `~/.t3`,
`~/.t3/worktrees`, the project's folder). It does this at every launch, so files the owner made
since are covered, and changes only what differs. Adding `loop-agent` widens an ACL's mask, so
every other user and group in it first keeps only what the old mask let it have: no one else gains
access. A default ACL takes the place of the umask of whoever creates a file in the folder, so a
folder that has none gets one made from its mode less the owner's umask (the launcher's), not its
mode alone: with a umask of 077, new files there stay closed to the folder's group and others.

An idmapped mount would map the owner's files to the box without touching them, but making one
takes `CAP_SYS_ADMIN` in the filesystem's user namespace, which for a host filesystem is root's:
rootless podman can't, and the only root path here is the one sudoers line. ACLs need no root and
no new privileged code.

A box may have written to the worktree before, so the walk follows no link: each entry is opened
relative to its folder's descriptor with `O_NOFOLLOW`, and its ACL is set through that
descriptor, so a link swapped in mid-walk can't point it at another of the owner's files. It
doesn't cross into other filesystems, and leaves alone what the owner doesn't own (a box's own
files).

What's left: search on the owner's home lets a process running as `loop-agent` outside a
container open, by name, a file in the home whose own mode lets others read it. A box's program
can't: it sees only its mount. To close even that, keep boxed projects' worktrees outside the home.

## The config

`config.json` beside the installed binary, `/usr/local/libexec/loop-box/config.json`: a regular
file owned by root and writable by no one else, in a folder that is the same. Either half refuses
to start otherwise. `config.example.json` shows every field.

- `agent_user`, `warden_socket`, `sudo`, `podman`: as installed.
- `owner_uid`: the owner's uid, the one caller boxes serve. A config without it refuses
  everything; `setup.sh` writes it into the config it installs.
- `limits`: `memory_mib`, `pids` and `time_limit_secs`.
- `providers`: `claude`, `codex` or both, each with `host_program` (unboxed sessions) and
  `box_program` (its path in the image).
- `projects`: for each, `worktrees` (the folder V3 Studio makes its worktrees in), `repo`
  (`owner/name`, as the warden's policies name it) and `image`, pinned by digest
  (`name@sha256:…`). Podman pulls a missing image as `loop-agent`.

Paths that reach podman's options hold only letters, digits and `/ . _ + @ -`, so none can split
an option.

## Setup

Once, by the owner. As the owner, build both binaries:

```sh
cd loop/boxes && cargo build --release --locked
cd ../warden && cargo build --release --locked
```

Then, from `loop/boxes`, as root (`--dry-run` prints the commands instead, without root):

```sh
sudo ./setup.sh OWNER
```

It makes the `loop-callers` group, the `loop-agent` user (no shell, no password, a home in
`/var/lib/loop-agent` for its containers) and the `loop-warden` user; adds the owner to
`loop-callers` and `loop-warden`, and stops if `loop-callers` holds anyone else; sets the owner's home to mode 0750; lets `loop-agent`'s systemd
user instance run without a login and hands it the memory and pids cgroup controllers (restarting
it if it was already running without them, which stops the boxes it runs); sets the
disk quota; installs the launcher, its links
(`/usr/local/bin/loop-box`, `loop-box-claude`, `loop-box-codex`), the example config with the owner's uid
(if none is there; it says so if an existing config names another) and the sudoers line (checked with `visudo` first); and installs and enables the warden's
unit. It's safe to run again.

Then by hand: edit the config's paths, projects, repos and images; put the warden's policies,
config (with the owner's uid in `callers`), App key and V3 Studio token in `/var/lib/loop-warden`
as its README says, and `systemctl start loop-warden`; log out and in so the groups apply. Then
run this crate's tests once (`cargo test`): the podman tests run where podman can.

### Disk

The quota needs user quotas on the filesystem of the owner's home. For ext4 that is the `usrquota`
mount option and `quotacheck -cum` and `quotaon` once (or `tune2fs -O quota` while unmounted);
the setup only sets the limit, and says so when quotas are off.

The setup sets it on the filesystem of the owner's home. Worktrees on another filesystem, as
"Worktree access" suggests, need the same limit there, set once by hand:
`setquota -u loop-agent 0 20971520 0 2000000 FILESYSTEM`.

A box can also grow the owner's files it was given, which counts against the owner, not
`loop-agent`. Until GEN-100 gives each box a checkout of its own, keep an eye on that filesystem
(or give the owner a quota too).

## Cleanup and the health check

```sh
loop-box clean RUN   # stops and removes every box of RUN, running or not
loop-box stale       # one JSON line for each box made over a day ago
```

Both run the inner half as `loop-agent` through the same sudoers line. Each box is removed when
its program exits (`--rm`); one whose podman was killed outright keeps running until its time
limit, and `stale` lists what outlives a day.

## Checks

`cargo test` runs the unit tests and these, each against the built binary installed beside a
config in a test folder:

- `launch`: with stand-ins for sudo, podman and the provider. Arguments (options, empty, spaces,
  newlines), 300 KB of binary stdin to stdout, stderr, the exit code and SIGTERM pass through; a
  session that isn't a step runs unboxed; a step with no warden, outside a project, or with a bad
  run starts nothing; neither half starts a worktree whose `.git` is missing, a folder or a link;
  the inner half refuses other worktrees, links, `..`, unknown providers, missing tokens, any user
  but the agent's, a config others can write, no `SUDO_UID`, a caller who isn't the config's
  owner (in `run`, `clean` and `stale`), and a caller who doesn't own the worktree; `clean` and
  `stale` leave another caller's boxes alone; a config that names no owner starts nothing; a
  provider other than Claude or Codex starts nothing, step or not.
- `warden`: the whole launch through a stand-in warden on a Unix socket: granted, the grant
  reaches the box under its own names and sudo gets nothing else; refused or hung up, nothing
  starts.
- `acl`: the walk on a real filesystem, and with `sudo -n -u nobody` standing for `loop-agent`,
  that it writes the worktree but its `.git`, and reads nothing a link leads to.
- `sudoers`: `cvtsudoers` reads the file as one rule for `loop-callers`, as `loop-agent`, with no
  password, for the launcher alone, and `visudo` takes it.
- `podman`: real boxes: a first run's stderr, pass-through, the walls (the worktree alone, its
  `.git` read-only, read-only root, only loopback, the limits, no capabilities), a signal, the
  time limit, `clean`, and an image podman can't get.

Tests that need something this machine lacks (podman, a Unix socket, ACLs, `sudo -n`) skip and
say so. Fork CI's Loop Box job runs them all with real rootless podman on GitHub's Ubuntu runner,
as the runner's user, and sets `LOOP_BOX_CI=1`, which makes a skip fail. That shows the box works
on a stock runner; the owner runs the tests on their own machine once after the setup.
