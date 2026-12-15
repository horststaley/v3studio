# loop-warden

The loop's warden decides what the loop may do, by Cedar policy, and records why. It's a small
service on a Unix socket, run as its own user, `loop-warden`, whose files only that user can read.
It also hands each agent session a GitHub token for one repo, good for an hour, and decides what
each project may spend in a day.

The gate that asks it before the loop acts, and the owner-answer check that lets `permit`
requests through, come later.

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

- `credentials` is the box launcher's, as an agent session starts; see "Credentials" below.
- `spend` asks whether a session may spend an amount; see "Spending" below.

Every reply has a `decision` (`allow` or `deny`), its `reasons`, the `policy_version` it was made
under, and `seq`, the audit record it made (absent when it made none: a connection over the limit,
or a record that couldn't be written). `allow` on `forbid` and `explain` means it was done. A
decision gives at most 20 policy reasons, each cut to 500 characters, then how many more there
were. A `credentials` reply may add the warden's own lines after those: the grant, or a token it
couldn't revoke.

Each request is bounded: 64 KiB a line, JSON nested 8 deep, 20 requests at once then 10 a second
on one connection, 16 connections at once, 60 seconds to send each whole line and 10 seconds to
read each whole reply, so a client can't hold a connection by trickling bytes either way. A
malformed request is refused and recorded; an over-long line or a request over the rate is
refused, recorded (an over-rate request under its own op, run and PR), and closes the connection.

## Credentials

```json
{"op":"credentials","run":"run-41","step":"build","repo":"owner/repo"}
{"decision":"allow","reasons":["permit base.cedar#4: sessions work in the fork","token and proxy ticket for owner/repo until 2026-12-14T13:00:00Z"],"policy_version":"9f2c…","seq":13,
 "credentials":{"repo":"owner/repo","token":"ghs_…","expires_at":"2026-12-14T13:00:00Z","permissions":{"contents":"write",…},"proxy_ticket":"wpt_…","proxy_ticket_expires_at":"2026-12-14T13:00:00Z"}}
```

The warden hands them out only when every one of these holds, in this order, and asks GitHub for
nothing until the first four do:

1. The caller's uid, from the socket, is one of the config's `callers`: the box launcher's.
2. The policies permit `Loop::Agent::"<step>"` the action `credentials` on `Loop::Repo::"<repo>"`
   in the run. The repo is named in lowercase, so write it so in policies. Default deny applies,
   so each repo needs a permit, and a forbid for the run stops its credentials too.
3. V3 Studio, asked `GET /api/workflows/runs/<run>/steps/<step>` with a token that holds only
   `orchestration:read`, says the run is `running` or `waiting` and the step is an `agent` step
   that is `running`. A paused, finished, stopped, skipped or cancelled run, a finished or failed
   step, or a step V3 Studio doesn't know is refused, and so is an answer for another run or step,
   or one that quotes the warden's token.
4. The repo asked for is the one V3 Studio names for the step: the GitHub repo that the project of
   the step's thread pushes to, read from its checkout's `origin` remote (not `upstream`, which a
   fork's checkout fetches from), by the host an SSH host alias resolves to. A step with no thread
   on that server, or a project whose remote isn't on the host of `github.api`, gets nothing.
5. GitHub mints an installation token for that one repo (the request names it alone) with these
   permissions, each the least the session's work needs:
   - `contents: write`, to push the session's branch;
   - `pull_requests: write`, to open its PR and answer review comments on it;
   - `checks: read` and `actions: read`, to read its PR's CI results and logs.

   GitHub adds `metadata: read` to every token. Nothing else is asked for: not `workflows`, so a
   session can't push a change to CI, nor `administration`, `issues` or `secrets`. GitHub's answer
   is checked: a token that isn't limited to that one repo, lacks a permission asked for or has
   one not asked for, or doesn't expire within the hour is revoked and refused, and so is a token
   in a refusal. An answer that gives the App's own JWT back as the token is refused, and so is a token that is text the record holds anyway (the run, step or repo asked for, or the chain digest the line carries): handed out, it would be a live token the log spells out. The refusal's record still holds that text, as every record must, so such a token is only refused and revoked; it was never secret. GitHub's tokens last an hour, which can't be shortened. V3 Studio is then asked
   again, and a run stopped while GitHub answered gets nothing: its token is revoked. A reason
   quotes V3 Studio's words only when they're ones the contract names (a run's status, a step's
   kind or status), and names a project only once it's one `daily_floors` names, so V3 Studio
   can't put anything else, a secret included, in the record.

6. The warden issues a proxy ticket for the session, which the egress proxy (a later piece) will
   take. It expires with the token. The warden keeps only each live ticket's SHA-256, in memory,
   so a restart ends them; at most 10,000 live at once.
7. The grant is recorded. The policies are checked again first, and held until the record is
   written, so a forbid that landed while GitHub was asked still wins. If the record can't be
   written, the token is revoked and the ticket withdrawn.

The token and the ticket are in that one reply alone, to the caller that asked, over the socket.
Neither, nor the App's key, nor the JWT signed with it, is ever written to the audit log, a reply's
reasons, an error, or stderr: the record keeps the repo and the token's expiry (`grant`), and the
digests of the request as every record does. In memory they're held in a type that prints as
`Secret(redacted)` and is wiped when dropped, and every reason is checked against them before it's
recorded. GitHub's answer and the reply that carries the token are wiped too, and the token is
moved out of the parsed answer, not copied; the `Authorization` header the warden builds is held
the same way. (The HTTP client keeps its own copies of each request's
`Authorization` header and of what it reads, which the warden can't wipe.) GitHub's message on a refusal is quoted, clipped, unless it holds any of the JWT. A
config error names the field, not a refused URL.

## Spending

```json
{"op":"spend","run":"run-41","step":"build","usd_micros":1500}
{"decision":"allow","reasons":["project \"p1\" has spent 451500 of its 20000000 today"],…,"spend":{"project":"p1","spent_today":451500,"daily_floor":20000000}}
```

Amounts are in millionths of a US dollar. The caller must be one of `callers`, and the run and
step live, as for credentials; the project is the step's thread's in V3 Studio, never the
caller's word. A spend is allowed while the project's total for the UTC day, this one included,
stays within its `daily_floors` entry. A project with no entry may spend nothing. Each allowed
spend is recorded with its project and amount (`spend`), and the log is the ledger: at start the
warden adds up the day's allowed spends from it, so a restart forgets nothing. A spend asked
before UTC midnight and answered after the ledger has moved to the new day is refused, to be asked
again, so each allowed spend is recorded on the day it's counted against.

## The config

Credentials and spending need `--config FILE`, a JSON file only the warden's user can read (mode
0600, owned by `loop-warden`); without it, both are refused. The key and token it names must be
the same: regular files, not links, owned by the warden's user, mode 0600 or narrower. The warden
won't start if any of them isn't, and its errors name the file, never what's in it.

```json
{
  "callers": [1001],
  "github": {
    "api": "https://api.github.com",
    "client_id": "Iv23…",
    "installations": { "owner": 12345678 },
    "private_key": "/var/lib/loop-warden/github-app.pem"
  },
  "studio": {
    "url": "http://127.0.0.1:3773",
    "token": "/var/lib/loop-warden/studio-token"
  },
  "daily_floors": { "<V3 Studio project id>": 20000000 }
}
```

- `callers`: the uids that may ask for credentials or spend, the box launcher's.
- `github.api`: GitHub's REST API, `https://api.github.com` unless given; for GHE.com,
  `https://api.NAME.ghe.com`, and for a GitHub Enterprise Server, `https://HOST/api/v3`. The
  host its repos are on is read from it (`github.com`, `NAME.ghe.com` or `HOST`), never set
  apart, so a token can't be minted on one server for a repo on another. A repo V3 Studio places
  on another host gets nothing, even with the same owner and name. V3 Studio knows a remote as
  GitHub's only on `github.com`, a `*.ghe.com` host, or a host with a `github` label, so a GitHub
  Enterprise Server on another name gets nothing either. Plain `http://` is taken only for a
  server on this machine, such as the tests' stand-in; whatever listens on that port is sent the
  App's JWT, so give a real GitHub's `https://` address.
- `github.client_id`: the App's client ID (or App ID), which its JWTs are issued as.
- `github.installations`: the App's installation id on each account whose repos it serves.
- `github.private_key`: the App's private key, PEM, as GitHub hands it out.
- `studio.url`: V3 Studio; `https://`, or `http://` to this machine only.
- `studio.token`: a V3 Studio access token, 16 to 4096 characters, with only `orchestration:read`, such as
  `v3studio auth session issue --scope orchestration:read --label loop-warden --token-only`
  prints. Revoke it with `v3studio auth session revoke` when the warden no longer needs it.
- `daily_floors`: the most each project may spend in a UTC day.

Neither client follows a redirect or takes a proxy from the environment, each call gives up after
15 seconds, and an answer over 256 KiB is refused.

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
# The credentials config, the GitHub App's private key and the V3 Studio token (see "The config").
sudo install -m 0600 -o loop-warden -g loop-warden config.json github-app.pem studio-token /var/lib/loop-warden/
sudo systemctl daemon-reload
sudo systemctl enable --now loop-warden
```

Edit `base.cedar` to the loop's own repos and protected branches first. The unit lets the warden
reach the network, for GitHub and V3 Studio, but no link-local address (where the IPv4 cloud
metadata services are), not AWS's IPv6 metadata address `fd00:ec2::254`, and no multicast. The warden refuses to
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

The credentials tests run against a fake GitHub on a loopback port, which checks each JWT's
signature, and a fake V3 Studio. They make a throwaway RSA key with `openssl`; nothing calls the
real GitHub or holds a real key.

`fuzz/` holds `cargo-fuzz` targets for the request parser (`parse_request`), for credentials and
spend requests (`credentials_request`), and for GitHub's token answer (`github_answer`). Running
them needs nightly:

```sh
cargo +nightly fuzz run parse_request -- -max_len=70000
cargo +nightly fuzz run credentials_request -- -max_len=70000
cargo +nightly fuzz run github_answer -- -max_len=4096
```
