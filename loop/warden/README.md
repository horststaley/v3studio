# loop-warden

The loop's warden decides what the loop may do, by Cedar policy, and records why. It's a small
service on a Unix socket, run as its own user, `loop-warden`, whose files only that user can read.
It also mints each boxed agent session's GitHub tokens for one repo, an hour each, for the egress
proxy to add on the box's behalf and renew while the box may run, and decides what each project
may spend in a day.

It holds the loop's merge gate too: it posts the `loop/gate` commit status on a PR's head only
when everything it reads for itself allows it, through a GitHub App whose key only it can read,
and keeps the owner's holds, which stop the gate until the owner releases them.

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
- `permit` adds the permit the owner approved by answering a `permit` question in a workflow run:
  `{"op":"permit","run":"run-41","question":"widen-comments"}`. The policy is the question's,
  never the request's: the warden reads the question step named `question` from V3 Studio and
  checks the answer (see "The owner's answers" below). The answer's choice must be
  `Permit`, and the question's `data` holds the policy as `{"policy": "permit (…);", "body": …}`,
  with the body exactly the policy in a `cedar` block (see "What the owner is shown" below). It must be
  exactly one static permit that the validator passes in strict mode without a warning, within the
  same limits as a forbid, its text no longer than 51 KiB (52,428 bytes, so the question, which
  carries it twice, fits one 256 KiB step read however its text escapes). It's saved, recorded and put in force as a forbid is, and a forbid still
  wins over it. It's added as the answer read: an answer changed or the question asked again
  after that read is no different from one changed after the permit is in force. To take a
  permit back, send a forbid.
- `gate` posts `loop/gate` on a PR's head: `{"op":"gate","run":"run-41","pr":"owner/repo#7","head":"<40 hex>"}`.
  See "The gate" below.
- `hold`, `release` and `holds` set, end and list the owner's holds on a PR. See "Holds" below.
- `settings` shows what the config holds that is safe to show, for V3 Studio's workflow settings
  page: `{"op":"settings"}` answers with `settings`, holding each project's `daily_floors`, what
  each of them `spent` on each of the last eight UTC days it spent on (`day` counts from 1970-01-01;
  open reservations count, as they do against the floor), the `builders_change_ci` projects (all
  three null without a config), the gate's `reviewers` (a number), its `repos` with their
  `required_checks` and how many `confirmed_sessions` it takes answers from (`gate` is null without
  one), and the policy files' names in `policies`. `project_tickets` is always true: a warden from
  before it can't read a setup's card that says where the tickets live (see "A project's setup"). So
  is `project_image`, for a card with an image file. It never shows a key, a token, the App's or an
  installation's id, or a session id, and reads neither GitHub nor V3 Studio. What it shows of the
  config changes only as the config does: edit it as root, then restart the warden. The spending is
  kept in memory, read from the log once, at start.
- `explain` returns the newest 100 recorded decisions, or as many as fit in 1 MiB, for one `run`,
  one `pr`, or a time range `from`/`to` in Unix seconds, inclusive (either end may be left out),
  with `truncated` set when older ones matched too. It searches only the log's newest 64 MiB, so
  a long log can't make it slow, and sets `truncated` once there is older log it didn't search.

- `credentials` is the box launcher's, as an agent session starts; see "Credentials" below.
- `spend` asks whether a session may spend an amount, and `usage` settles what the egress proxy
  reserved for a model request; see "Spending" below.
- `ticket`, `renew`, `revoke` and `end` are the egress proxy's, for a box's session; see "A box's
  session" below.
- `sites` is the egress proxy's too: the internet sites a project's dispatcher may reach; see "A
  dispatcher's sites" below.
- `confirm` is the login store's: whether one of the owner's confirmed sessions asked for a change to the
  logins; see "A change to the logins" below.
- `login` and `use` are the login store's too: whether the owner said Yes to the use of a login, and whether
  V3 Studio asks for that use right now; see "The use of a login" below.

Every reply has a `decision` (`allow` or `deny`), its `reasons`, the `policy_version` it was made
under, and `seq`, the audit record it made (absent when it made none: a connection over the limit,
an allowed `sites`, or a record that couldn't be written). `allow` on `forbid` and `explain` means it was done. A
decision gives at most 20 policy reasons, each cut to 500 characters, then how many more there
were. A `credentials`, `ticket` or `renew` reply may add the warden's own lines after those: the
grant, or a token it couldn't revoke.

Gate and permit requests read GitHub and V3 Studio, so the warden takes them one at a time, and
all connections share one rate for them: 10 at once, then one every 9 seconds. A gate makes at
most 9 calls on the installation's limit (an App token, the PR twice, one page each of branch
rules, check runs and statuses, the commit's check suite count, the post, and revoking the token
if an answer quotes it). Each list comes in one page of 100: read over pages, a list can shift as
it changes, and an entry still in force, a rule or a failing run, could go unread. So rules that
fill the page, and check runs or statuses GitHub counts past it, are refused. The rate
keeps a runaway client under about 3,700 calls an hour, within GitHub's 5,000 for an
installation (the App's own id, read with the App's JWT and kept once read, is on the App's
limit), and a client that reconnects gets no fresh tokens. Sessions' tokens come from the
same installation and share that limit, so a runaway gate client can slow them. One sent while another is under way is
refused at once rather than queued, so waiting gates hold no connection a `forbid` needs, and
other requests keep their own per-connection rate.

Each request is bounded: 64 KiB a line, JSON nested 8 deep, 20 requests at once then 10 a second
on one connection, 16 connections at once, 60 seconds to send each whole line and 10 seconds to
read each whole reply, so a client can't hold a connection by trickling bytes either way. A
malformed request is refused and recorded; an over-long line or a request over the rate is
refused, recorded (an over-rate request under its own op, run and PR), and closes the connection.

## Credentials

```json
{"op":"credentials","run":"run-41","step":"build","repo":"owner/repo","role":"builder","time_limit_secs":14400}
{"decision":"allow","reasons":["permit base.cedar#4: sessions work in the fork","builder proxy ticket for owner/repo until 2026-12-14T13:00:00Z, its session until 2026-12-14T16:00:00Z at the latest"],"policy_version":"9f2c…","seq":13,
 "credentials":{"repo":"owner/repo","proxy_ticket":"wpt_…","proxy_ticket_expires_at":"2026-12-14T13:00:00Z","deadline":"2026-12-14T16:00:00Z"}}
```

The launcher gets a proxy ticket and no token: the egress proxy trades the ticket for the
session's first token, adds it on GitHub's routes, and renews it while the box may run (see "A
box's session"). `role` is the step's role as the launcher was told it (`T3CODE_WORKFLOW_ROLE`):
`builder`, `reviewer`, `dispatch` or `dispatcher`. A request naming no role, or another, is refused
as it's read. `time_limit_secs` is the box's time limit, at least 1: the session ends then, or four hours
after the request, whichever is sooner (its `deadline`), and no renewal starts past that.
The warden issues the ticket only when the first five of these hold, in this order, and mints
the token, when the ticket is claimed and at each renewal, only when every one holds again:

1. The caller's uid, from the socket, is one of the config's `callers`, the box launcher's, for
   `credentials`; one of its `proxies`, the egress proxy's, for a mint at `ticket` or `renew`.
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
5. V3 Studio names the step's role (the read's `role`), and it's the one asked. V3 Studio reads
   it from the workflow origin of the step's own thread, which only its server writes, and names
   none for a thread another step started, one a link started for another machine's run, or a
   step with no thread on that server. A step with no role, or a role the table below doesn't
   name, gets nothing; so does a session asking as another role than its step's.
6. GitHub mints an installation token for that one repo (the request names it alone) with the
   role's permissions, each the least that role's work needs:
   - **builder:** `contents: write`, to push the session's branch; `pull_requests: write`, to
     open its PR and answer review comments on it; `checks: read` and `actions: read`, to read
     its PR's CI results and logs.
   - **reviewer:** `contents: read`, to read the code at the head it reviews; `pull_requests:
     read`, to read the PR and its discussion; `checks: read`, to read its CI results. Nothing it
     can write: a review can't change what it reviews. Its verdict goes to V3 Studio as the
     step's result, where the gate reads it, never to GitHub.
   - **dispatch:** `contents: read`, to read the code it judges a ticket against.
   - **dispatcher:** for a project's dispatcher to use `git` and `gh` on its own repo: `contents:
     write` and `pull_requests: write`, to push branches and to open, update and comment on PRs;
     `actions: write`, to read CI logs and rerun jobs; `checks: read` and `issues: read`. It
     can't merge into the base, as no session can: GitHub's rule there keeps this App's tokens
     from updating it (see "The rules the owner sets on GitHub"). Its tickets and runs go through
     V3 Studio, never this token.

   GitHub adds `metadata: read` to every token. Nothing else is asked for: not `workflows`, so a
   session can't push a change to CI, unless it's a builder in a project `builders_change_ci`
   names, which gets `workflows: write` beside the builder's list; nor `statuses` (the gate's),
   `administration` (branch rules), `issues: write` (labels) or `secrets`, which no session gets. Holds
   live in the warden, out of any token's reach. Both builder lists and the table are constants
   in the code: config only picks a project's builders' list, and can't widen any other role's
   token or add any other permission. GitHub's answer
   is checked against the permissions asked for: a token that isn't limited to that one repo, lacks
   a permission asked for or has one not asked for, or doesn't expire within the hour is revoked
   and refused, and so is a token in a refusal. An answer that gives the App's own JWT back as the token is refused, and so is a token that is text the record holds anyway (the run, step or repo asked for, or the chain digest the line carries): handed out, it would be a live token the log spells out. The refusal's record still holds that text, as every record must, so such a token is only refused and revoked; it was never secret. GitHub's tokens last an hour, which can't be shortened. V3 Studio is then asked
   again, and a run stopped, or a step's role, or its project's builders' list, changed while
   GitHub answered gets nothing: its token is revoked. A reason
   quotes V3 Studio's words only when they're ones the contract names (a run's status, a step's
   kind or status), and names a project only once it's one `daily_floors` names, so V3 Studio
   can't put anything else, a secret included, in the record.

7. The grant is recorded, with the role the token was minted for. The policies are checked again first, and held until the record is
   written, so a forbid that landed while GitHub was asked still wins. If the record can't be
   written, the token is revoked.

For `credentials`, steps 1 to 5 hold, then the warden issues a proxy ticket for the session,
which the egress proxy claims once. It lasts an hour, or to the deadline if that is sooner. The
warden keeps only each live ticket's SHA-256, in memory, so a restart ends them; at most 10,000
live at once. Its record is written as step 7's is, the policies held, and if it can't be, the
ticket is withdrawn.

The ticket is in that one reply alone, to the caller that asked, and a token only in the
`ticket` or `renew` reply to the proxy, over the socket.
Neither, nor the App's key, nor the JWT signed with it, is ever written to the audit log, a reply's
reasons, an error, or stderr: the record keeps the repo, the role and the token's expiry (`grant`), and the
digests of the request as every record does. In memory they're held in a type that prints as
`Secret(redacted)` and is wiped when dropped, and every reason is checked against them before it's
recorded. GitHub's answer and the reply that carries the token are wiped too, and the token is
moved out of the parsed answer, not copied; the `Authorization` header the warden builds is held
the same way. (The HTTP client keeps its own copies of each request's
`Authorization` header and of what it reads, which the warden can't wipe.) GitHub's message on a refusal is quoted, clipped, unless it holds any of the JWT. A
config error names the field, not a refused URL.

## A box's session

The egress proxy holds a box's GitHub token, and the box never does. These requests are the
proxy's alone (a uid in `proxies`), and each is recorded under its op, with the run and step
once its ticket or key names a session, never a ticket, key or token.

- `ticket` claims a ticket as the proxy opens the box's socket: `{"op":"ticket","ticket":"wpt_…"}`.
  Each ticket is answered once, so it opens one box's socket, and a copy of it opens nothing. The
  warden mints the session's first token as "Credentials" says, every check made again, and
  answers with `"session":{"run","step","repo","expires_at","deadline","key","token"}` (Unix
  seconds): `expires_at` is when the token stops serving the box (its hour, or the deadline if
  sooner), and `key` (`wps_…`) the session's, which the proxy alone holds. A dispatcher's session
  also has `"sites":true`, here alone and for no other role: its box may open tunnels to the sites
  `sites` names. The warden keeps the
  key's SHA-256 alone, and each live token of the session, so that ending it revokes them all,
  in memory alone and wiped as it's dropped. A refusal spends the ticket; one whose record
  couldn't be written leaves it as it was, to expire. A minted token that isn't handed out is
  revoked.
- `renew`, `{"op":"renew","session":"wps_…"}`, mints the session's next token for the same run,
  step, repo and role, every check made again as for the first: a step that has ended, a run
  forbidden since, a step whose role or repo V3 Studio now names otherwise, or GitHub's token
  not as asked gets none, with its reason. The answer is `"session":{…,"expires_at","token"}`,
  never past the deadline. No renewal starts once the deadline has passed; a token GitHub
  answers with after it serves nothing, as the proxy's session ends at the deadline, and is
  revoked with the session's end. A session the
  warden doesn't know (one it didn't open since it started, one ended, or one past its
  deadline) is refused: a restarted warden renews nothing, and the proxy ends the box's access.
- `revoke`, `{"op":"revoke","session":"wps_…","token":"ghs_…"}`, revokes a token the proxy
  renewed past, once the requests that carried it are done. Only a live token of that session is
  revoked, once; it can only take access away.
- `end`, `{"op":"end","session":"wps_…","token":"ghs_…"}`, ends the session as the box's access
  ends (its process exits, its time is up, a renewal is refused or never came): every live token
  of the session is revoked, the last one the proxy held, named in the request, among them, and
  the session renews nothing more. It is allowed only once all are revoked; a token named that
  isn't the session's, or a revoke GitHub refuses, ends the session with a deny, which the proxy
  logs as a token left to live out its hour. A session is kept for GitHub's longest token life
  (an hour and five minutes) past its deadline so it can still be ended; at most 10,000 at once.

A session lasts at most four hours, and never past the box's time limit; each token is GitHub's
hour, and none ever has more than the first grant's repo and role. A `ticket` or `renew` reply
that can't be sent (the proxy gave up waiting, or went away) reaches no one: its token is
revoked and taken from the session, a claim's session is ended too, since no one has its key,
and the record says so under the op `undelivered`. A token GitHub answers with that a live
session holds already is refused and not revoked, as it is that session's, unless it is text the
refusal's record holds anyway (its run, step or repo), which would spell out a live token: that is
revoked, and taken from the session that held it; if GitHub won't revoke it, it stays that
session's, to be revoked at its end. A token taken from a session to be revoked still counts as
held until GitHub has revoked it, so no other session is handed it meanwhile; one GitHub won't
revoke goes back to its session, or, that session ended, counts as held until its hour is surely
over.

## A dispatcher's sites

```json
{"op":"sites","run":"run-52","step":"wake/3/0"}
{"decision":"allow","reasons":["the sites the project's owner allows its dispatcher"],"policy_version":"9f2c…","sites":{"all":false,"allowed":["docs.example.com","*.example.org"],"refused":["tracker.example.net"]}}
```

The egress proxy asks this before it opens a tunnel for a dispatcher's box, and again while one is
open (`loop/boxes/README.md`, "A dispatcher's sites"). The caller must be one of `proxies`, and the
step live, as for spending. V3 Studio is asked each time, so the owner's change counts at the next
request. It gives sites only for a step whose role is `dispatcher`, while the project's dispatcher
is on, and the warden takes them only for a thread on V3 Studio's own server. The lists go on
exactly as V3 Studio has them: the proxy judges a site by them, and no policy is asked. An answer
whose `sites` isn't whole lists is unreadable, for every request that reads the step.

An allowed `sites` makes no audit record, as the proxy asks every few seconds while a box is busy;
the proxy's own log has each site a box reached. A refusal is recorded, with its reason and never a
site.

## A change to the logins

```json
{"op":"confirm","change":"5d0c…"}
{"decision":"allow","reasons":["the confirmed session session-phone asked for it"],"policy_version":"9f2c…","seq":14,"session":"session-phone"}
```

`loop-vault` keeps the logins the owner's agents may use (`loop/vault/README.md`). It asks this before it
adds, changes or deletes one, so the rule for confirmed sessions stays here alone. `change` is the random
number V3 Studio gave the change; V3 Studio's `GET /api/logins/changes/<change>` says once which session
asked for it, while the change is under way. These are its rules:

1. It allows only if all of this holds: the config has a gate; `change` is exactly 64 of `0-9a-f`; V3 Studio
   answered 200 with a readable answer; that answer is for exactly this change; and its session is one of
   `gate.confirmed_sessions`, to the letter.
2. It denies everything else: a change V3 Studio doesn't know, another status, no answer in time, an answer
   that is too long or doesn't parse, an unconfirmed session, and an empty list of them.
3. A malformed `change` is refused before V3 Studio is asked, so nothing but 64 hex digits gets into the path.
4. An allow names the session. A deny has no `session`, and its reasons don't quote the one V3 Studio named.
5. Each request is one audit record, written before the reply: the change, the decision and, on an allow, the
   session. If the record can't be written, it's a deny.
6. It changes nothing: no policy, hold, spending, session or gate state. It takes no turn from the gate and
   waits for none.
7. Whoever may connect to the socket may ask. It hands out no credential, and only V3 Studio's server and
   the store know a change's number.

## The use of a login

```json
{"op":"use","use":"5d0c…","run":"41"}
{"decision":"allow","reasons":["V3 Studio asks for it now"],"policy_version":"9f2c…","seq":15}
{"op":"login","run":"41"}
{"decision":"allow","reasons":["the owner's phone signed a Yes for login 3 on shop.example, for the thread t-1"],"policy_version":"9f2c…","seq":16,
 "login":{"use":{"login":3,"name":"Garden shop","user_name":"","site":"shop.example","reason":"…","thread":"t-1","thread_title":"…","project":"…","target":{"tab":"tab-1"}},"lasts":"once","signed_at":1798559161}}
```

`loop-vault` gives a login's password, key or code out for nothing else than a Yes this reads. How long a Yes
then lasts, and what it covers, are the store's rules (`loop/vault/README.md`, "The use of a login").

`login` reads the Yes in a run of `loop-login`. It takes one by the same function as a command as root,
`runs::owner_yes`, so a phone of the owner's must have signed it within the hour ("Signed answers"). There is no
switch for that, and with no phone added there is no Yes. Besides, all of these must hold:

1. The answer is "Yes, once" or "Yes, for this thread". The second counts for a browser tab only.
2. The question's `data` is `use` and `body` and nothing else. The use has every field and no other, each of a
   form a card shows as written and within its limit.
3. `body` is, to the letter, the text the warden writes for that use. No two uses have the same text. The text
   is the workflow's too, in `loop/workflows/lib/loginCard.ts`, and both sides' tests read
   `tests/login-cards.json`.

`signed_at` is the phone's time, or V3 Studio's as it took the answer if that is earlier: a phone whose clock is
ahead doesn't make its Yes newer than it is.

`use` asks V3 Studio's `GET /api/logins/uses/<use>`, which names the run while V3 Studio itself is asking the
store. It is allowed only if V3 Studio names exactly this use and this run. So a program that reaches the
store's socket but isn't V3 Studio gets nothing with the id of a run whose Yes holds.

Both only read. Each is one audit record, written before the reply, and a deny if it can't be. A deny's
reasons don't quote what the question held.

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

The egress proxy asks before each request on a model route (`loop/boxes/README.md`, "Model
routes and spending"), in two steps:

```json
{"op":"spend","run":"run-41","step":"build","usd_micros":2000000,"reserve":true}
{"decision":"allow","reasons":["project \"p1\" has spent 2451500 of its 20000000 today, this reservation included"],…,"seq":57,"spend":{…}}
{"op":"usage","run":"run-41","step":"build","reservation":57,"usd_micros":1500,"basis":"usage","model":"example-model"}
{"decision":"allow","reasons":["reservation 57 of 2000000 for project \"p1\" settled: 1500 charged, by the answer's usage, model example-model"],…}
```

- A **reservation** is a spend only a uid in `proxies` may ask, of the most the request may cost.
  It's allowed as any spend is, against the project's total with every open reservation in it, so
  requests sent at once can't pass the floor together, and its record (`spend.reserve`) counts
  until it's settled. The reply's `seq` names it. At most 10,000 are open at once; one left open
  five hours, past the end of any box's session and its last token, is forgotten and stays
  charged in full.
- **`usage`**, from a uid in `proxies` alone, settles an open reservation of the same run and step,
  once: its record (`spend.settles`) charges `usd_micros` to the reservation's project in its
  place, past the floor if need be, as the cost has happened, on the day the reservation was
  made. A request reserved before UTC midnight is that day's however late it ends, so it never
  adds to the next day's total on top of what that day reserves. A report for a reservation that
  isn't open (unknown, settled, past its five hours, or another step's) is refused, and the
  reservation stays as it was. It asks V3 Studio nothing,
  so a step that ended as its answer did is still charged. `basis` says how the proxy read the cost
  (`usage`, `unbilled` or `reserved`), and `model` is its price table's name for the model, letters,
  digits, `.`, `_`, `:` and `-` alone (the proxy writes a `/` in a table's name, as in Fireworks'
  `accounts/fireworks/models/NAME`, as `:`); both go in the record's reason, and nothing else of the
  request does.

At start the warden adds up the day from the log: allowed spends and reservations made that day,
each settled reservation's `usage` counted in its place, and opens again the reservations of the
last five hours, so a report after a restart still settles.

## A project's setup

```sh
loop-warden project RUN --config FILE
```

reads whether the owner said Yes to setting up a project in a run of `loop-project-setup`, and prints the
settings they said Yes to. `v3studio-project add RUN` (`loop/update/README.md`) runs it as `loop-warden`,
before it changes a file, and so does `build RUN`, before it builds. The command is a reader: it changes
nothing, writes no record, and doesn't talk to the running warden. The Yes counts by the rules a merge's
does (see "The owner's answers"), and only when all of these hold:

- the run is one of `loop-project-setup`, and is `running` or `waiting`;
- its step `setup` is a question of kind `project`, answered `Set up`, from a confirmed session, to
  the asking V3 Studio has now;
- the question's `data` is `settings` and `body` and nothing else, and the settings have every field
  and no other, each of a form a card shows as written;
- `body` is, to the letter, the text the warden writes for those settings: what you decide on in short
  words, then every exact name;
- they name at least `gate.reviewers` reviewers.

Four fields may be left out, but not null. An app from before them leaves them out, and the text then
says nothing of them. `tickets` is the list the project's tickets live on, as `tracker` and `scope`: a
start of V3 Studio's own ticket numbers (`v3studio`, `GEN`), a repository's issues (`github`,
`owner/name`), or what another tracker calls it. `from`, in the same form and only beside `tickets`, is
the list the project leaves, and is never that same list.

`packages` are the Ubuntu packages added to the project's workspace. Each is a package's name of 2 to 100 small
letters, digits, `+`, `.` and `-`, the first a letter or digit, so none is an option. There are at most 100,
no two the same, and the text names every one.

`image` is the project's own image file, which its workspace is built from in place of packages, so the two
are never both there. It holds the `path` in the repository, the `commit`, all 40 digits of it, and the
`text` of the file, at most 16000 characters, which the card shows whole. It has only plain English letters
and signs, tabs and line ends, and no backtick, `**` or `__`, so the card shows it as it is.

The text and the forms are the workflow's too, in `loop/workflows/lib/projectCard.ts`. Both sides'
tests read `tests/project-cards.json`, so a change to one alone fails.

It prints one line of JSON: the `settings`, and the `app` as GitHub has it: its `id` and `slug`, its
`installation` on the repo (null when it has none, or a suspended one), and the permissions it `lacks`
there. On a No, or anything it can't read, it prints nothing, says why on stderr and exits 1.

## A command as root

```sh
loop-warden root RUN --config FILE
```

reads whether the owner said Yes to one command as root in a run of `loop-root-command`, and prints that
command. `v3studio-root run RUN` (`loop/update/README.md`) runs it as `loop-warden`. It is a reader like
`loop-warden project`, and both take a Yes by one function, `runs::owner_yes`: what a Yes needs to count is
changed there. Besides, all of these must hold:

- one of the owner's phones signed the Yes (see "Signed answers"), so with no phone added there is none;
- the answer's time, as V3 Studio stamped it, is at most 15 minutes ago and not to come;
- the question's `data` is `command` and `body` and nothing else, and the command has every field and no
  other, each of a form a card shows as written and within its limit;
- `body` is, to the letter, the text the warden writes for that command, with each script whole and its
  SHA-256.

The text and the limits are the workflow's too, in `loop/workflows/lib/rootCard.ts`, and both sides' tests
read `tests/root-cards.json`. It prints one line of JSON: the `machine`, the `words`, the `scripts` with their
digests, and the `minutes`. On anything else it prints nothing, says why on stderr and exits 1.

## The config

Credentials, spending and the gate need `--config FILE`, a JSON file only the warden's user can
read (mode 0600, owned by `loop-warden`); without it, all three are refused, and the gate and
`permit` are refused too when the config has no `gate`. The key and token it names must be the
same: regular files, not links, owned by the warden's user, mode 0600 or narrower, each in a
folder owned by the warden's user that no one else may write. The warden never writes any of
them, and won't start if any of them isn't so; its errors name the file, never what's in it.

```json
{
  "callers": [1001],
  "proxies": [998],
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
  "daily_floors": { "<V3 Studio project id>": 20000000 },
  "builders_change_ci": [],
  "gate": {
    "confirmed_sessions": ["<the phone's session id>"],
    "reviewers": 2,
    "repos": {
      "owner/repo": { "required_checks": ["Lint", "Test"] }
    }
  }
}
```

- `callers`: the uids that may ask for credentials or spend, the box launcher's.
- `proxies`: the uids that may claim a proxy ticket, renew, revoke and end a box's session, reserve spending and report usage, the egress
  proxy's (`loop-proxy`). Neither root nor a caller; empty unless given, so no one may.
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
- `daily_floors`: the most each project may spend in a UTC day, its model requests' usage
  included. Floors stay in the config on the machine.
- `builders_change_ci`: the projects, by the same V3 Studio project ids as `daily_floors`, whose
  builders' tokens also get `workflows: write`, so their pushes may add or change the repo's CI
  files (`.github/workflows`). Empty unless given, and a config without it works as before.
  Reviewers, dispatchers and the gate never get `workflows`, whatever it names. A project
  `daily_floors` doesn't name, or a value that isn't a list of ids, stops the warden at start.
  The risk: a builder that can change CI can also weaken the checks its own PR must pass, by
  editing or removing a workflow in its branch, so CI going green on such a PR says less. The
  owner still answers every merge; read a chosen project's CI changes before saying yes. It
  needs the App to have the Workflows permission (below).
- `gate.confirmed_sessions`: the owner's own devices (see "Adding a device").
- `gate.reviewers`: the fewest reviewers a run may merge with, 1 or more. Which reviewers a run has
  is set in V3 Studio, and every one of them must approve whatever this says; a run with fewer than
  this is refused. A list of names, as configs had before, counts as that many.
- `gate.repos`: the repos the gate serves, in lower case; it refuses any other, including one
  named in another case. GitHub's names ignore case and Cedar's don't, so a policy names a gated
  repo and its PRs in lower case too. Each needs an installation in `github.installations`.
  `required_checks` may not name `loop/gate`. There is no `hold_labels` any more: a label doesn't
  hold a PR (see "Holds"), and a config that still names one is refused at start.

Each address must name a host of letters, digits, `-` and `.`, or a bracketed IPv6 address, with
any port a number from 1 to 65535, and no user part, query, fragment or space, or the warden
doesn't start. `studio.url` is `https://` unless it's on this machine: V3 Studio's answers stand
in for the owner's in the gate.

**The GitHub App** is the owner's to create, and serves both credentials and the gate. Beside the
permissions sessions get, the gate needs Commit statuses: read and write, installed on the repos it
serves. For the gate the warden asks for a token of its own for one repo with only
`checks: read`, `pull_requests: read` and `statuses: write`, checked as a session's is, kept in
memory and minted again ten minutes before it expires; one GitHub gives with less than that
left is revoked and the gate refused, so a gate never mints for every call. One GitHub answers
with HTTP 401 is dropped, and the next gate mints another. An answer from
GitHub that quotes that token, even behind JSON escapes, is refused and the token revoked, so it
can't reach a reason or the audit log. It never hands that token out, and no
session's token has `statuses`, so a session can't post `loop/gate` itself. Make `loop/gate`
required from this App alone (see "The gate"), so no other status writer can stand in for it.
To check a rule that does, the warden reads the App's own id once, with the App's JWT
(`GET /app`).

For a project `builders_change_ci` names, the App needs Workflows: read and write too, granted
on GitHub in the App's settings and accepted on each installation. Until it has it, GitHub
refuses those builders' tokens (HTTP 422), and the warden refuses the grant with GitHub's words
and a note that the App needs the Workflows permission; every other token is as before.

For a project's dispatcher, the App needs Actions: read and write, and Issues: read, granted and
accepted the same way. Until it has both, GitHub refuses the dispatcher's token (HTTP 422) and its
box doesn't start; every other token is as before. Actions: write is GitHub's only permission for
rerunning a job, and it also starts any workflow with a manual trigger (`workflow_dispatch`), with
the secrets that workflow uses. So put a workflow that releases or deploys behind a GitHub
environment that needs your approval, with its secrets in that environment.

**V3 Studio's token** is the one credentials use, with only `orchestration:read`. The gate
reads a run's step names with `GET /api/workflows/runs/:runId/steps`, then each step it needs
with `GET /api/workflows/runs/:runId/steps/:step`, the name escaped as one path segment; a list
over 4 MiB is refused, never read in part. For a question
step V3 Studio gives what was asked (`request`: title, choices, kind, data) and which asking of
the question that is (`asking`) beside the answer (`result`: choice, `answeredBySession`,
`answeredAt`, and the `asking` it answered).

Neither client follows a redirect or takes a proxy from the environment, and each call gives up
after 15 seconds. An answer over 256 KiB is refused, except to the gate's reads from GitHub with
its own token (the PR, check runs, check suites, statuses and branch rules) and V3 Studio's list
of a run's steps, which may run to 4 MiB.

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

`merge` takes one more context attribute, `owner_answered`: whether the owner answered a merge
question for the head, from a confirmed session. Only the gate sets it; a `check` always sends
`false`. So a forbid can say `unless { context.owner_answered }`, as the example's does.

A policy's id in reasons is its file and its place in the file (`base.cedar#2`), followed by its
`@reason("…")` annotation if it has one. The policy version is a SHA-256 over every file's name and
contents; it changes when a forbid is added, or when the warden restarts after a file was changed.

## The gate

`gate` posts a `loop/gate` success status on `head` only when all four hold, each read by the
warden itself, never taken from the request:

1. **The head.** `head` is the PR's current head, and the PR is open, as GitHub says.
2. **The checks.** Every required check passed on `head`, as GitHub reports it: the checks the base
   branch's rules name as required status checks, plus the repo's `required_checks` in the config.
   Name there the checks a branch requires in the older protection settings, which the App can't
   read without admin rights, and those of a ruleset's required workflow or code scanning rule,
   which name a workflow or a tool rather than checks, so the gate reads no checks from them.
   Name only checks the branch's own rules or protection also require: GitHub enforces those at
   merge, which covers a check failing after the gate read it (see below); a check only the
   config names has no such backstop.
   A check passes only as `success`; neutral, skipped, pending or missing ones don't. Every
   check run and status of a required name must pass: GitHub's latest check run from each check
   suite and the latest status of that context. That can refuse a head where an older suite's run
   of a name failed; re-run it or leave the name out of what's required. A check a rule requires
   from one GitHub App counts only when that App ran it. `loop/gate` itself never counts, but a
   ruleset on the base must require it from the warden's own App, or the gate refuses: unrequired,
   a merge needn't wait for it. The older protection settings may require it too, but the App
   can't read them, so they alone hold every gate. If the rules require it from any source (even
   beside a rule that requires it from the warden's App), or from an App other than the warden's
   own, the gate refuses too: then something else could post it with no gate at all. With nothing
   required, the gate refuses: nothing could say the head is green. No hold is set: the warden
   has none of the owner's holds in force on the PR (see "Holds"), whatever the PR's labels say.
3. **The reviews.** Every review step of the run's latest round approved `head`, as V3 Studio
   has the run. Review steps are agent steps named `review/<round>/<reviewer>`, rounds counting
   from 1, one for each of the run's reviewers. Which those are the run's `reviewers` step says, a
   list of their names it journals once from the settings it started with, so changing them in the
   app changes only later runs. There must be at least `gate.reviewers` of them, each under a name of its own. The warden
   lists the run's steps (`GET /api/workflows/runs/<run>/steps`) and reads every review step there,
   in any round, so the latest round is the run's own: neither a request nor a gap in the numbering
   can point it at an older one. If the list or the `reviewers` step can't be read, a review step has
   no reviewer's name or a round that isn't a number from 1 up (such as `01`), a listed review can't
   then be read, or reading the run takes V3 Studio longer than 60 seconds (a read under way then
   runs on to its own 15-second timeout, so the gate waits at most about 75 seconds), the gate
   refuses. Each of the run's reviewers must have a step in that round, and every review step in it
   must be completed with `{"verdict": "approve", "head": "<head>"}` as its result.
4. **The merge.** A Cedar permit allows `Loop::Action::"merge"` on `Loop::PullRequest::"owner/repo#7"`
   (in its `Loop::Repo`), for the principal `Loop::Agent::"<the run's workflow>"`; or the owner
   answered the run's merge question for this head, the question step named `merge/<head>`, of
   kind `merge`, whose `data` is `{"pr": "owner/repo#7", "base": "<base>", "head": "<head>",
   "body": "Merge owner/repo#7 into <base> at <head>"}`, `<base>` being the branch the PR merges
   into now, as GitHub says (see "What the owner is shown" below), with `Merge`, from a
   confirmed session. A PR retargeted since the owner answered, or a question naming no base,
   holds: the owner agreed to merge into the base they were shown. A forbid that matches, or a policy that errors, refuses
   either way. A run that asks about the same head again names that question `merge/<head>/2`, then
   `/3` and on, and only its newest asking counts: an older `Merge` never stands in for a newer
   question, whatever came of that one. A name under `merge/<head>/` that isn't a whole number from
   2 up refuses. Where the run has a step named `merge/<head>`, anything in the newest short of the
   owner's `Merge` to that question holds the merge even where a permit allows it: another
   answer, an answer from a session that isn't confirmed, the question still open, or another
   question or step under the name, or a body other than the one above. A newest asking the
   run lists but that can't then be read refuses too. Asking anything again under the name
   drops the earlier answer, so a `Hold` taken away that way still holds.

The warden names every step it reads itself, from the config and the head; the request names
only the run. So an answer holds within its own run: V3 Studio's one-step route can't list a
PR's runs, so the warden can't see a later run's reviews or its `Hold`. To take back a `Merge`
already given in one run, don't count on a newer run's answer: set a hold (see "Holds"), add a
forbid, or take the device's session off the list.

The reply and the record give one reason for each, saying whether it held and why. When all that
stops the gate is that the answer came from a session that isn't confirmed, the reply also has
`"unlisted_device": true`, so the run can ask the question again and say why. No other reply has it.

Then, in this order: the decision is recorded; the run is read again; the holds are read again;
the PR is read again, last, as reading the run takes longest; and only if the run's reviews and
merge question are as they were, no hold is in force, and the PR is still open at `head`, on the
same base, is the status posted. A head that moved, a PR that closed, was held or
got a new base, a run that changed, or a post that failed is recorded as a second, refusing record
that names the first, and the reply refuses. The checks aren't read again: a check that fails after
they were read is caught at merge by the base branch's rules or protection, which require it,
as long as `required_checks` names only checks they require too. Reading them again would
narrow that window, never close it. A step added to the run after
its last read, such as a new review round, is a change after the decision, as one added after the
post would be: the status names the run and the record, and what merges must gate again when
anything changed. Policies can't change from the decision to the post: a forbid sent meanwhile waits, then
takes effect.

The status belongs to the commit, not the PR: GitHub shows it on any PR whose head is that commit,
and it stays when a PR's base changes or the owner holds it later. Its description starts with the
warden's record, which names the PR, the base and the head, and goes on to name the PR, the base
and the run. So whatever merges must merge only that PR, into the base it was
gated on, and gate again first when anything changed.

A head can still move after the post. The status names a commit, never a branch, so it stays on
the old commit, and the new head has no `loop/gate`. That's why the loop merges with the exact
head it gated (GitHub's expected head SHA), and why the base branch must require `loop/gate`
from the warden's GitHub App alone: in the ruleset's required status checks, set its source to
that App. Required from any source, a status from any other writer, a CI integration or a token
with `statuses: write`, would satisfy it. A rule the gate can read that requires it from any
source, or from another App, refuses every gate, and so does a base no ruleset requires it on.

### The rules the owner sets on GitHub

GitHub's merge names the head it merges but not the base, and a status belongs to the commit, so
a `loop/gate` on a head would satisfy the same requirement on any branch. Sessions' tokens come
from the warden's App and can push and open PRs. So only the branch rules close the rest, and the
owner sets them, in rulesets whose enforcement is Active (GitHub reports no rule of a ruleset
that only evaluates, so the gate holds on one), on each repo the gate serves:

- **Every protected branch** (the project's base, `main`, and any other): merges and pushes only
  by the loop's own App (the one the ticket workflow merges with) and the owner, never by the
  warden's App. In a ruleset, restrict updates, with only those two as bypass actors.
- **The project's base:** `loop/gate` required as a status check, with the warden's App as its
  source, in a ruleset of its own that the loop's App can't bypass. A bypass actor skips every
  rule of its ruleset, so in the same ruleset as the first rule the loop's App would skip this one.
- **The loop's App:** a bypass actor of the first rule on the project's base alone, so it can't
  merge into any other branch.

## Holds

A hold stops the gate on one PR until the owner releases it, whatever else allows the merge.
Holds live in the warden, not on GitHub, so nothing a session's token can do on GitHub sets or
clears one. Only the owner sets or releases a hold, in one of two ways:

- **From the apps,** by answering a question from a confirmed session (see "The owner's
  answers"), as for a merge or a permit. A workflow asks it, then sends the warden the run and
  the question's name; the warden reads the question from V3 Studio itself, never from the
  request:
  - `{"op":"hold","run":"run-41","question":"hold/7"}` sets a hold when the question is of kind
    `hold`, answered `Hold`, with `data` `{"pr": "owner/repo#7", "body": "Hold owner/repo#7"}`.
  - `{"op":"release","run":"run-41","question":"release/7"}` ends one when the question is of
    kind `release`, answered `Release`, with `data` `{"pr": "owner/repo#7", "hold":
    "42-1f0c9a7e3b2d", "body": "Release hold 42-1f0c9a7e3b2d on owner/repo#7"}`. A release
    names one hold, by its number and its code: 12 random hex digits the warden draws as it
    records the hold, which `holds` lists. No one can know the code before the hold is set, so
    a question asked before then, and an answer given to it, can't release that hold, whatever
    the clocks say.

  The body must be exactly that text, with nothing around it, and one the apps show as written
  (see "What the owner is shown"), or the request is refused. So a PR whose repo's name has a `_`
  next to anything but a letter or digit, which the phone could show as other text, is held and
  released only from the command line. Each question sets or releases a
  hold once: sent again, even after a restart, it's refused, so an old answer can't set again a
  hold the owner has released.

- **From the command line,** as root or as the warden's own user, either of which can already
  change the warden's config and files:

  ```sh
  sudo loop-warden hold owner/repo#7 -- "waiting on the release notes"
  sudo loop-warden holds [owner/repo#7]
  sudo loop-warden release owner/repo#7 42
  ```

  Each sends one request over the socket and prints the reply; `--socket PATH` names another
  socket, given before any `--`: after `--` every word is an argument, so a reason may start with `--`. They send `{"op":"hold","pr":"owner/repo#7","reason":"…"}`, with a reason of 1 to 200
  characters, and `{"op":"release","pr":"owner/repo#7","hold":42}`. The warden takes either only
  from a peer whose uid, as the kernel reports it, is root's or its own. Anyone else is refused,
  the box launcher and every session among them, so keep the warden running as its own user.

A hold is in force once its record is written. Hold and release requests read only V3 Studio, so
they don't take a gate's or permit's turn, nor count on their shared rate. A PR may have several,
and the gate refuses while any is. Holds are for the repos the gate serves; a PR named in any case is held under its name in
lower case, as GitHub's names ignore case.

`{"op":"holds"}` lists the holds in force, or one PR's with `"pr"`, for any client: each hold's
number (`hold`, the seq of the record that set it) and `code`, which a release names, its PR,
when it was set, and who set it and how (`why`). A gate a hold refuses says the same, so the owner sees why a
PR is held wherever they read the gate's reply, and `explain` for the PR shows each hold and
release.

**Every hold and release is an audit record,** op `hold` or `release`, its `hold` field naming
the PR and the hold's `code`, or, for a release, the hold it ends (`releases`), and its reason saying who: the confirmed session and
the question and run it answered, or the uid over the socket and the reason it gave. The log is
where holds are kept: the warden replays it as it opens it, so a restart forgets none. A hold
whose record may be in the log after a failed write is put in force anyway, as the next start may
find it there; a release is put in force only once its record is surely written.

**Holds and a gate under way.** A gate reads the holds as it decides, and again once it has read
the run again, and keeps them from that second read until its post is done. A hold set before
that read refuses the gate; one sent after it waits for the post, then takes effect, and is
recorded after it. A hold doesn't take back a `loop/gate` already posted, as a forbid doesn't:
the status stays on that commit, so whatever merges must gate again when anything changed (see
"The gate").

**Why not a label.** The gate used to read a hold label on the PR. But builders' tokens have
`pull_requests: write`, which can take a label off, and the loop's own GitHub sign-in can be the
owner's account, so GitHub's record of who removed a label can't tell the owner from an agent.
So the gate reads no label: a label on the PR holds nothing, and taking one off releases nothing.

## The owner's answers

The warden acts on an answer only when V3 Studio recorded it from one of the owner's **confirmed
sessions**, the `confirmed_sessions` list in the config. That list is the only trust root:

- An answer counts only for the asking of its question it answered. V3 Studio names each asking
  afresh, takes an answer only when it names the asking open, and stamps that asking on it, so an
  answer still on its way when a question is asked again under its name is refused. The warden
  refuses an answer whose `asking` isn't the step's, for a merge, a permit, a hold or a release
  alike.
- V3 Studio records `answeredBySession` from the signed-in app connection that sent the answer, and
  drops any session an answer's own value names. Answers from the `v3studio workflow signal`
  command, an MCP client, a thread or a token from `v3studio auth session issue` record none, and
  the warden refuses an answer with none.
- But anything running as the owner on V3 Studio's machine, an agent with a shell among them, can
  mint a pairing link and sign in a new client, whose answers record a session like any app's.
  The server can't tell that client from the owner's own. So the warden **never adds a session
  to the list itself**, and never writes the config: only the owner does, by hand, as root or as
  `loop-warden`.
- To add a device to the list, see "Adding a device" below. Take a session off the list when you
  sign that device out or lose it, and restart the warden.
- V3 Studio keeps a step's result only up to 8,000 characters and stores a longer one cut short,
  so an answer whose reason runs past that can't be read as an answer, and holds. Answer
  `Merge` or `Permit` with a short reason, or none.
- The config, the App's key and V3 Studio's token must each be owned by `loop-warden` with no
  group or other bits (mode 0600), in a folder no one else may write; the warden won't start
  otherwise.

### Adding a device

A card that says your answer came from a device V3 Studio doesn't take merges from means that
device isn't on the list. Answer on one that is, or add it. No app can: it takes root on the server.

1. On the device, answer any question of a run. A merge that was just refused will do.
2. On the server, run `v3studio workflow show <run> --json`, find the step of the card you answered in
   step 1, and copy `answeredBySession` from its `result`. Take it only from an answer that you gave
   yourself, on that device, just now: the `answeredBy` beside it should name the device. Each time a
   merge is asked again it has a step of its own, `merge/<commit>`, then `merge/<commit>/2`,
   `merge/<commit>/3` and so on, and an earlier one may hold another device's answer.
3. As root, add it to `gate.confirmed_sessions` in `/var/lib/loop-warden/config.json`. The file must
   stay `loop-warden`'s with mode 0600, or the warden won't start.
4. Run `sudo systemctl restart loop-warden`.
5. On the device, answer the card that is open now.

A device that is signed out and in again has a new session, so add that one and take the old one off.
A command as root and the use of a login also need the phone's key on the server (see "Signed answers").

### What the owner is shown

The apps show a question's title, its choices and `data.body`. Of the rest of `data` they show only
what informs, each marked with who wrote it: a run's pictures, a dispatcher's advice, and a merge
question's `data.change`, which says what the merge changes. None of it is part of what is agreed to. So the
warden takes an answer as consent only to what its body showed, and requires the body to be
exactly this, with nothing around it:

- A `permit` question: the policy in `data.policy`, verbatim, in a fenced `cedar` block, which
  is `"```cedar\n" + policy + "\n```"`. A policy holding a backtick is refused, since no
  fence could show it whole, and so is one holding `**` or `__`, which the phone drops even
  inside the block, or anything but printable ASCII, tabs and newlines: bidi and other
  invisible controls, even in a comment or annotation, can reorder or hide what the owner reads.
- A `merge` question: `Merge <owner/repo#n> into <base> at <40-hex head>`, naming the same PR,
  base and head as `data.pr`, `data.base` and `data.head`, for example
  `Merge owner/repo#7 into main at 0123…cdef` with the head in full. The base must be the one the
  PR merges into when the gate runs. The web app renders a body as Markdown and the phone drops
  `**`, `__` and backticks, so the body may hold only letters, digits, spaces, `.`, `/`, `#`, `-`,
  and `_` between two letters or digits: a base with anything else, such as `` `main` `` or
  `_main_`, which would show as `main`, holds the merge.

The match is exact: a body that holds the text among other Markdown, or shows another policy,
PR, base or head, is refused, never taken as consent. Workflows that ask these questions put any
explanation in the question's title or its choices' descriptions, not the body.

### Signed answers

V3 Studio could make up an answer, and so could anything that runs as its user. Where that is too much to
risk, the owner's phone signs the Yes with a key that no server ever has. `src/signed.rs` checks it. These
are its rules; `tests/signed-yes.json` holds the phones' code and the warden's to the same bytes.

**Which answers.** Every answer but `No` to a question of kind `root` (a command as root) or `login` (a stored
login). A `No` needs no signature, as it lets nothing happen, but it still has to pass all the checks above. The
list is a constant in `src/signed.rs`. Nothing in a question, an answer or the config adds to it or takes
from it. A question of another kind is answered as ever, and a signature on it is not read.

**What is signed.** All of this, in this order, as the warden itself read it from the question:

1. the server's name, which is the kernel's host name (after a change of it, restart V3 Studio and the warden);
2. the run's id;
3. the question's name;
4. the question's asking;
5. the choice;
6. the time by the phone's own clock, in UTC and whole seconds, as `2026-12-29T10:00:00Z`;
7. the question's title;
8. its `data.body`, whole;
9. for each of its choices, in order, the choice and then its description (empty when it has none).

The bytes are the line `v3studio signed yes 1`, then each text as its length in bytes, a colon, the text and a
line feed:

```text
v3studio signed yes 1
13:garden-server
5:run-1
4:root
```

and so on. The length comes first, so no text can pass for two, or for the next one. A question whose title
or body isn't text, whose choices aren't a list of at most 10 texts, or whose choices don't hold the answer has
no such bytes, and so no Yes. The rest of a question's `data` isn't signed, as the phone doesn't show it: what acts on
a signed Yes must hold that data to the body, to the letter, as `root` does.

The signature is ECDSA on P-256 with SHA-256, in DER, as lower-case hex in the answer's `signature`; the time is
beside it as `signedAt`. A key is its 65-byte uncompressed point, as lower-case hex. `ring` checks the one with
the other.

**When it is refused.** The signature is one more condition: all of those above still hold, so the answer
also names this asking and comes from a confirmed session. There is no Yes when

- there is no signature, or it isn't lower-case hex;
- it was made with a key that isn't one of the owner's phones here, one that was removed among them;
- it is too old: at the moment something acts on the Yes, more than one hour has passed since the time
  signed. It is also refused when that time is more than 5 minutes ahead of the server's clock, missing, or
  written in any other way. Both limits are constants in `src/signed.rs`;
- the server, the run, the question, the asking, the choice, the time, the title, the body or any choice or its
  description differs in one byte from what was signed. So a server that shows one text and keeps another
  gets nothing;
- it was used before: it is good for the one asking of the one run it names. A Yes acts once for a run, which
  whoever acts on it notes for good before it starts;
- there is no phone here, or the file of phones can't be read, isn't the warden's alone or isn't whole.

A caller that doesn't hand over the phones gets no Yes to these kinds at all.

**How a phone is added and removed.** Root on the server does either, and nobody else can but the warden's
own user:

```sh
sudo loop-warden phone add CODE     # CODE is on the phone: Settings, Sharing & access
sudo loop-warden phone list
sudo loop-warden phone remove CODE
```

- The phone makes the key in its own security chip, which signs only after Face ID, a fingerprint or the
  passcode, each time, and never gives the key out. It gives V3 Studio the public half.
- `add` asks V3 Studio for the keys it was given and works each one's code out itself. It adds the one key
  that has CODE and shows its code and the phone's name. Without one it adds nothing. The name is what V3
  Studio says; the code is what counts.
- The code is the first 100 bits of the SHA-256 of the line `v3studio phone key 1`, a line feed and the
  key's 65 bytes, as 20 of the signs `0123456789ABCDEFGHJKMNPQRSTVWXYZ`. A server that wants another key added
  would have to find one with the same 100 bits. Case, spaces and `-` don't matter in what is typed;
  everything else does.
- The phones are in `phones.json` beside the config, of mode 0600 and the warden's user's own. The commands
  write it as that user. The running warden never does, and nothing has to be restarted.
- A phone that lost its key, as after its passcode was turned off, makes another one and is added again.
  Remove the old one, and remove a phone that is lost or sold.

**What it rests on:** the phone, its system and our app on it; root on the server. **What it doesn't stop:**
someone who has the phone and its passcode; a V3 Studio that holds a Yes back and lets it through within
the hour, in the same live run, though the owner has taken it for failed; and two servers with the same
host name, which one phone can't tell apart.

## The audit log

One JSON record per line: `seq`, `time`, the peer's `uid`, `gid` and `pid` from the socket, the
`op`, `run`, `pr`, a `check`'s principal, action and resource as `subject` (a gate's head, a
forbid's or permit's policy id, a release's hold, a usage report's reservation), a credentials,
spend, usage or `sites` request's `step` (a hold or release question's name), a hold or release's `hold`
(see "Holds"), an allowed spend or usage's `spend` (see "Spending"), the SHA-256 of each
input (`request` is the whole line, or for an over-long one its first 64 KiB and a byte), the
`decision`, the `policy_version`, the `reasons`, and `prev`, the SHA-256 of the line before. A
record is written and synced (with the log's folder, when the log is new) before its reply is sent,
and nothing is allowed if its record can't be written, but for `sites`, which has none when
allowed. A write that fails partway is cut back off the file, so the log stays whole; if that fails too, every request is denied until a restart.
`explain` reads the file without holding up other requests. A forbid or permit is saved before
its record is written, so a crash between the two leaves it saved but unrecorded; on start the
warden finds any such policy and records it under the op `recover`. A forbid stays in force, as
it can only narrow; a permit is taken back out, as nothing widens without a record. The `recover`
record for a permit is written before the file is removed, and the warden doesn't start if it
can't be, so a crash between the two leaves the file to be found again. If the file can't be
removed, a second record says so, and the warden doesn't start. A forbid or permit whose
record can't be written is taken back out of the folder, unless the failed write couldn't be cut
back off: then the record may be in the log, so the policy stays saved. At the next start a
forbid takes effect either way, and a permit takes effect only if its record is in the log, and
is taken back out if not, so the log and the folder agree either way. If taking it back out fails, the next
start settles it as it would after a crash: a forbid stays, and a permit goes.

What makes it append-only:

- The warden opens it with `O_APPEND` (and `O_NOFOLLOW`), so its writes only ever add to the end,
  and it never opens it for writing any other way. It holds an exclusive `flock` on it, so a second
  warden started on the same log refuses to run rather than interleave records, and it won't
  replace a socket another warden is still listening on: it holds a lock on `sock.lock` beside the
  socket while it checks, replaces and binds it, and as long as it runs. It locks the policy folder
  the same way, so no second warden keeps deciding by a set the first one has narrowed.
- The file is mode 0600, in a folder of mode 0700, both owned by `loop-warden`: no other user but
  root can read or change it.
- The unit's sandbox lets the warden write only its own state folder. It has the network, for
  GitHub and V3 Studio, but no other way out.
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
# The config, the GitHub App's private key and the V3 Studio token (see "The config").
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
says why if it won't start. Files named `forbid-` or `permit-` and 32 hex digits are the ones `forbid` and
`permit` requests saved, so give your own files other names. The warden never overwrites one:
once you edit a saved policy, the same request is refused until you rename or remove the file.
After editing the config, restart the warden too.

## Checks

`cargo test` runs the unit and property tests, the schema validation, the gate, permit, hold and
release requests against a fake GitHub and a fake V3 Studio, the real clients against a local HTTP server,
and a test of the built binary over its socket. No test calls the real GitHub or holds a real key;
the ones that sign need `openssl` to make a throwaway key. `cargo clippy --all-targets` and
`cargo fmt --check` run in Fork CI too.

The credentials tests run against a fake GitHub on a loopback port, which checks each JWT's
signature, and a fake V3 Studio.

`fuzz/` holds `cargo-fuzz` targets for the request parser (`parse_request`), for credentials and
spend requests (`credentials_request`), for GitHub's token answer (`github_answer`), for gate
requests and the runs the gate reads (`gate`), for permit requests and the policy text a
permit question holds (`permit`), and for hold and release requests and the holds a run of
records leaves in force (`holds`). Running them needs nightly:

```sh
cargo +nightly fuzz run parse_request -- -max_len=70000
cargo +nightly fuzz run credentials_request -- -max_len=70000
cargo +nightly fuzz run github_answer -- -max_len=4096
cargo +nightly fuzz run gate -- -max_len=70000
cargo +nightly fuzz run permit -- -max_len=70000
cargo +nightly fuzz run holds -- -max_len=70000
```
