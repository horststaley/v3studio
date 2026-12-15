# loop-warden

The loop's warden decides what the loop may do, by Cedar policy, and records why. It's a small
service on a Unix socket, run as its own user, `loop-warden`, whose files only that user can read.

This is its core. The gate that asks it before the loop acts, the owner-answer check that lets
`permit` requests through, and credentials come later.

## Requests

One JSON object per line, answered by one JSON object per line:

```json
{"op":"check","run":"run-41","pr":"owner/repo#7","principal":"gen-82","action":"push","resource":{"type":"Branch","id":"gen-82-warden","repo":"owner/repo"}}
{"decision":"allow","reasons":["permit base.cedar#0: agents push their branches"],"policy_version":"9f2c…","seq":12}
```

- `check` asks whether `principal` (a `Loop::Agent`) may do `action` on `resource` in run `run`.
  The resource is a `Repo`, or a `Branch` or `PullRequest` with its `repo`. `pr` is optional, and
  only labels the record for `explain`.
- `forbid` adds one Cedar forbid policy at once, since a forbid can only narrow what's allowed:
  `{"op":"forbid","policy":"forbid (principal, action, resource) when { context.run_id == \"run-41\" };","reason":"stop run-41"}`.
  It's saved to the policy folder, takes effect once its record is written, and lasts across
  restarts. A permit, a template, more than one policy, or one the validator rejects or warns
  about is refused, and so is any forbid once the folder holds 1,000 files or would pass 1 MiB of
  policy in all. The validator doesn't evaluate conditions, so a forbid that can never hold, such
  as `unless { 2 > 1 }`, is accepted and matches nothing: read a forbid before trusting it.
- `permit` asks to add a permit policy. Every one is refused until the owner-answer check exists.
- `explain` returns the newest 100 recorded decisions, or as many as fit in 1 MiB, for one `run`,
  one `pr`, or a time range `from`/`to` in Unix seconds, inclusive (either end may be left out),
  with `truncated` set when older ones matched too. It searches only the log's newest 64 MiB, so
  a long log can't make it slow, and sets `truncated` once there is older log it didn't search.

Every reply has a `decision` (`allow` or `deny`), its `reasons`, the `policy_version` it was made
under, and `seq`, the audit record it made (absent when it made none: a connection over the limit,
or a record that couldn't be written). `allow` on `forbid` and `explain` means it was done. A
decision gives at most 20 reasons, each cut to 500 characters, then how many more there were.

Each request is bounded: 64 KiB a line, JSON nested 8 deep, 20 requests at once then 10 a second
on one connection, 16 connections at once, 60 seconds to send each whole line and 10 seconds to
read each whole reply, so a client can't hold a connection by trickling bytes either way. A
malformed request is refused and recorded; an over-long line or a request over the rate is
refused, recorded (an over-rate request under its own op, run and PR), and closes the connection.

## Policy

Policies are the `*.cedar` files in the policy folder, checked in strict mode against the schema
in `schema/loop.cedarschema`, which names the loop's principals, actions and resources. The
warden won't start if any file fails to parse or validate, or if the folder holds over 1 MiB of
policy in all: a forbid builds a whole new policy set beside the old one, and 1 MiB keeps that
under the unit's `MemoryMax`. `policies.example/` shows the form.

- Everything is denied unless a permit allows it.
- A forbid always wins over a permit.
- A policy that errors while being evaluated denies the request. Cedar itself would skip it, which
  would let a permit through a forbid that errored.

A policy's id in reasons is its file and its place in the file (`base.cedar#2`), followed by its
`@reason("…")` annotation if it has one. The policy version is a SHA-256 over every file's name and
contents; it changes when a forbid is added, or when the warden restarts after a file was changed.

## The audit log

One JSON record per line: `seq`, `time`, the peer's `uid`, `gid` and `pid` from the socket, the
`op`, `run`, `pr`, a `check`'s principal, action and resource as `subject`, the SHA-256 of each
input (`request` is the whole line, or for an over-long one its first 64 KiB and a byte), the
`decision`, the `policy_version`, the `reasons`, and `prev`, the SHA-256 of the line before. A
record is written and synced (with the log's folder, when the log is new) before its reply is sent,
and nothing is allowed if its record can't be written. A write that fails partway is cut back
off the file, so the log stays whole; if that fails too, every request is denied until a restart.
`explain` reads the file without holding up other requests. A forbid is saved before its record
is written, so a crash between the two leaves it saved but unrecorded; on start the warden finds
any such forbid, keeps it in force, and records it under the op `recover`. A forbid whose record
can't be written is taken back out of the folder, unless the failed write couldn't be cut back
off: then the record may be in the log, so the forbid stays saved and takes effect at the next
start, and the log and the folder agree either way.

What makes it append-only:

- The warden opens it with `O_APPEND` (and `O_NOFOLLOW`), so its writes only ever add to the end,
  and it never opens it for writing any other way. It holds an exclusive `flock` on it, so a second
  warden started on the same log refuses to run rather than interleave records, and it won't
  replace a socket another warden is still listening on: it holds a lock on `sock.lock` beside the
  socket while it checks, replaces and binds it, and as long as it runs. It locks the policy folder
  the same way, so no second warden keeps deciding by a set the first one has narrowed.
- The file is mode 0600, in a folder of mode 0700, both owned by `loop-warden`: no other user but
  root can read or change it.
- The unit's sandbox lets the warden write only its own state folder.
- On start the warden checks every record's `seq` and `prev`, and won't start if a record is
  missing, changed, reordered or cut short.

What it doesn't stop: root, or anything running as `loop-warden`, can rewrite or truncate the file.
The chain shows a change to any record but the last ones, unless whoever changed them rewrote every
record after too. For a log even the warden's user can't rewrite, have root mark it append-only:
`sudo chattr +a /var/lib/loop-warden/audit.log` (the warden's `O_APPEND` writes still work), and copy
it off the machine now and then. The cost: the warden can no longer cut a write that failed partway
back off the log, so it denies every request until it restarts, and it won't start on the cut-short
record. Root then removes the last, unfinished line by hand (`chattr -a`, truncate, `chattr +a`).

## Running it

Installing is by hand, as root. On a systemd machine:

```sh
cargo build --release --locked
sudo install -m 0755 target/release/loop-warden /usr/local/bin/loop-warden
sudo useradd --system --user-group --no-create-home --shell /usr/sbin/nologin loop-warden
sudo install -m 0644 loop-warden.service /etc/systemd/system/loop-warden.service
sudo install -d -m 0700 -o loop-warden -g loop-warden /var/lib/loop-warden /var/lib/loop-warden/policies
sudo install -m 0600 -o loop-warden -g loop-warden policies.example/base.cedar /var/lib/loop-warden/policies/
sudo systemctl daemon-reload
sudo systemctl enable --now loop-warden
```

Edit `base.cedar` to the loop's own repos and protected branches first. The warden refuses to
start if the policy folder, the audit log or its folder is owned by another user or open to others,
and it makes the socket mode 0660 in `/run/loop-warden` (mode 0750). Whoever asks the warden must
be in the `loop-warden` group: `sudo usermod -aG loop-warden <user>`. That reaches the socket
alone; the group can't read the policies or the log.

After editing a policy by hand, `sudo systemctl restart loop-warden`; `journalctl -u loop-warden`
says why if it won't start. Files named `forbid-` and 32 hex digits are the ones `forbid` requests
saved, so give your own files other names. The warden never overwrites one: once you edit a saved
forbid, the same `forbid` request is refused until you rename or remove the file.

## Checks

`cargo test` runs the unit and property tests, the schema validation, and a test of the built
binary over its socket. `cargo clippy --all-targets` and `cargo fmt --check` run in Fork CI too.

`fuzz/` holds a `cargo-fuzz` target for the request parser. Running it needs nightly:

```sh
cargo +nightly fuzz run parse_request -- -max_len=70000
```
