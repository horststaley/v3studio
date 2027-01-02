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
2. The step must have a role, `T3CODE_WORKFLOW_ROLE` (`builder`, `reviewer`, `dispatch` or
   `dispatcher`), which V3 Studio sets from the thread's workflow origin, held by the server alone.
   The worktree must be a direct child of a project's `worktrees` folder in the config, and that
   project must name an image for the role. A step with no role, or whose role has no image, starts no box,
   and nothing runs unboxed in its place. The launcher reads where the worktree starts, its
   commit and branch, from the owner's repository, which must be the project's `checkout`, and
   gives `loop-agent` that repository's objects to read, by ACL (below). The box gets a
   checkout of its own of that commit (see "The box's checkout"), never the worktree.
3. It asks the warden for the session's credentials:
   `{"op":"credentials","run","step","repo","role","time_limit_secs"}`, the repo being the
   project's and the time limit the box's. The warden grants by the role V3 Studio names for the
   step, and refuses one asked as another role, so the box's GitHub access is its role's: a
   reviewer's reads and can't push. It answers with a proxy ticket, and no token: the egress
   proxy holds the session's token (see "The box's session"). A refusal, or no warden, ends the
   launch with the warden's reasons; nothing has started.
4. It runs `sudo -n -u loop-agent -- /usr/local/libexec/loop-box/loop-box inner run …` (the
   provider, run, step, role, worktree, commit and branch, then V3 Studio's arguments), with only
   the proxy ticket and the thread id in sudo's environment. That inner half checks its
   arguments again (the role and its image among them), as `loop-agent`, against the root-owned
   config.
5. It pulls the role's image unless podman has it, so a box that can't start doesn't spend its
   ticket; a podman that fails to say whether it has the image stops the launch with what podman
   said, and pulls nothing. Every podman the inner half starts works in `/`: the folder sudo
   leaves it in is the step's worktree, in the owner's home, which `loop-agent` can't enter.
   Last, the inner half hands the proxy ticket to the egress proxy's control socket and gets the
   box's own socket back (see "How a box reaches it"), then becomes `podman run` with options it
   builds itself. The image's entrypoint, the relay, starts the provider's program, which is the
   first argument after the image; the provider's arguments follow it, where podman reads none
   of them as its own.

Each step `exec`s the next (the launcher becomes sudo, the inner half becomes podman), so V3
Studio's signals reach sudo, which relays them, and podman's `--sig-proxy` passes them to the
program through `--init`. The program's stdio is podman's own (`--log-driver=passthrough`): no
copy, no log. The exit code is the program's, or 128 plus the signal that killed it. A failure of
the launcher's own exits 125, as podman's does.

## What the box enforces

- **Mounts:** the box's own checkout, read-write, at the worktree's path, in a podman volume
  made for this box alone and removed with it; the project's objects, read-only, at
  `/run/loop-box/objects`; and its proxy socket. Nothing of the worktree, and nothing else of the
  host. A worktree whose `.git` isn't a file of the worktree's owner naming the project's
  repository starts no box. The image's root is read-only; `/home/box` (its `HOME`) and
  podman's `/tmp`, `/run` and `/dev/shm` are tmpfs, counted in its memory. A project's dispatcher
  has its project's lasting home at `/home/box` instead (see "The dispatcher's home").
- **Network:** none. Every box runs with `--network=none`: a loopback interface and nothing
  else, so it reaches no other box and nothing on the host directly. Its one way out is the
  socket the egress proxy made for its ticket, mounted at `/run/loop-box/proxy.sock`, nothing
  else of the proxy's folder. The config has no setting that changes either.
- **Who it runs as:** `loop-agent`'s rootless podman, with `--userns=keep-id` and `--user`
  naming `loop-agent`'s uid and gid, whatever user the image names (inside, the program is
  `loop-agent`'s uid, not root, and the files it makes count against its quota), every capability dropped, and `no-new-privileges`.
- **Limits:** 16 GiB of memory and no swap beyond it, 4,096 processes, and a time limit (4 hours
  by default) after which podman's `--timeout` stops the container. Each is in the config.
- **Disk:** a user quota on `loop-agent` of 20 GiB and 2,000,000 files, on the filesystem of its
  home, where its containers' storage keeps every box's checkout, when that filesystem has user
  quotas on. It counts all boxes together. See "Disk".
- **Environment:** `GH_TOKEN` (a placeholder, `added-by-the-loop-proxy`, for git's credential
  helper and gh: the proxy drops it and adds the session's token), `T3CODE_THREAD_ID`,
  `T3CODE_WORKFLOW_RUN_ID`, `T3CODE_WORKFLOW_STEP`, `HOME`, and `LOOP_BOX_COMMIT`,
  `LOOP_BOX_BRANCH` and `LOOP_BOX_REPO` for its checkout, beside the image's own. The proxy
  ticket isn't there: the inner half spends it on the box's socket before podman starts. Values reach podman by name from its environment, never in its arguments. Nothing
  else of V3 Studio's environment, the owner's API keys among it, gets in.
- **The sudoers line** (`loop-box.sudoers`): members of `loop-callers` may run
  `/usr/local/libexec/loop-box/loop-box` as `loop-agent` with no password, and nothing else. sudo
  keeps two variables, starts no terminal, and neither logs nor mails a run, allowed or
  refused, nor its input or output, whatever the rest of sudoers sets: a session's arguments and
  stdio are its own. No credential is in any argument of the launcher, sudo or podman: V3 Studio
  gives Claude and Codex their MCP credentials over stdin, and the warden's ticket travels in
  sudo's kept variables. The line names the launcher, not podman: a
  sudoers rule can't limit podman's options (its wildcards match spaces and any option), so the
  root-owned launcher builds them from its root-owned config, and refuses to run as anyone but
  `loop-agent`. Boxes serve one caller, the owner: `loop-callers` holds only the owner, and the
  inner half, which a member can ask for directly, past the outer half's ACL walk and warden,
  takes its caller from sudo's own `SUDO_UID` and refuses anyone but the owner the config names,
  before it reads a path. It also lends a box only objects its caller owns, labels the box with
  the caller's uid, and `clean` and `stale` see only the caller's boxes.

The warden sees none of this: it hands out credentials. The box is the wall.

## What waits on later tickets

- **Host paths in the provider's arguments** (an attachments folder, a settings file) don't exist
  in the box. V3 Studio's MCP server is reachable only through the proxy, at the one endpoint the
  project's allowlist names; wiring the box's MCP config to it waits on a later ticket.
- **A per-box disk limit.** Rootless podman can't give a volume a quota of its own, and its
  `--storage-opt size` needs XFS or Btrfs and covers only the image's layer, which is read-only
  here anyway.

## The egress proxy

`loop-proxy` (in `proxy/`) is each box's only way out to the network, and the one place the
model's and registries' credentials are: a service of its own user, `loop-proxy`, outside every
box. It takes a box's connections on a Unix socket made for that box alone (see "How a box
reaches it"). The proxy makes every connection itself: the box sends it plain http, and for each
request it does one of two things, or refuses it. A project dispatcher's box can open tunnels
besides (see "A dispatcher's sites").

- **A route** (`http://<route>.loop.internal/…`, or one of the route's local names): the proxy
  sends the request on over https to the route's host, which it names itself in the TLS hello
  and the `Host` header, checking the host's certificate against the public roots. A route
  either adds a credential of its own in its header, or the session's GitHub token, as
  `authorization: Basic` for `x-access-token`, which git and gh both take (see "The box's
  session"). The box's own `authorization`, `x-api-key` and the route's header are dropped first,
  on every route, so the box's placeholder never reaches the host, and the box
  never holds the real key. So are headers that name a host or URL in place of `Host`
  (`forwarded`, `x-forwarded-*`, `x-host`, `x-original-host`, `x-original-uri`, `x-original-url`,
  `x-rewrite-url`). The image points Claude Code at `anthropic` (or the route its build names,
  see "The image"), Codex at `openai`, git and gh at `github` and `github-api`, npm at `npm` and
  cargo at `crates-index`.
- **V3 Studio's MCP endpoint** (`http://127.0.0.1:PORT/PATH`, as the allowlist names it): that
  path and the paths under it, passed on as they are, with the box's own MCP credential, which V3 Studio gave it.
  That credential carries the step's role, and V3 Studio answers it with the role's tools alone
  (`docs/user/workflows.md`, "Roles"): none acts with the server's sign-ins or runs on this
  machine, a builder's tasks run on its own provider instance, and it reads only its run's threads.
  The box gets none of the owner's own MCP servers, and V3 Studio's relay to them refuses it.

Anything else is refused with a `403` that says why, and logged: a `CONNECT`, whatever it names,
from any box but a dispatcher's; a
route off the list, or on any port but 80; plain http to any other host or address.

What it holds to:

- **DNS:** a route's host is resolved by the proxy, and refused if any address it resolves to is
  off the public internet: this machine, private, shared (Tailscale's among it) or link-local
  networks, cloud metadata addresses, multicast, reserved ranges, IPv6 outside global unicast,
  and IPv6 forms that carry or tunnel to an IPv4 address (IPv4-mapped, -compatible and
  -translated, NAT64's well-known prefixes, 6to4, Teredo, ISATAP). A name that leads there,
  beside public addresses or not, reaches nothing. It connects to the address it checked, so a
  second lookup can't change it. One form no address check can see: a NAT64 prefix of the
  network's own, taken from ordinary global space, looks public. The proxy's host must not
  route such a prefix (nor any IPv6 to IPv4 translation or tunnel of its own); where it does,
  turn off the proxy's IPv6 rather than trust the check.
- **Redirects:** never followed. A route passes a redirect back to the box, whose next request is
  judged afresh. A `Location` or `Link` that names a route's host (its upstream's URL, its
  scheme and host in either case, with its scheme's own port written out or not; past an
  upstream's own path, only at a path under it, after a `/`) names that route instead, so the
  box's next request goes to it. A `Location` with no scheme (`//host/...`) is read as https,
  as the host that sent it meant. One naming any other host, or an upstream's path any other
  way, is passed on as it is, and reaches nothing.
- **Rewritten answers:** a route with `rewrite_urls` does the same to the body of its answers, for
  an index that names its download host (crates.io's names `static.crates.io` in its
  `config.json`). The body then has no `Content-Length` (see "Answers' length"). An answer in a
  content coding is passed on as it came.
- **Answers' length:** a body the host chunked, or gave a length the proxy can't pass on because
  it rewrites the body, goes to the box chunked, and gets its last chunk only if the host's body
  ended whole, so the box can tell an answer cut short from a whole one. A body the host ends by
  closing the connection ends the same way at the box: nothing tells whether it was whole, so
  the proxy claims nothing about it. An answer whose `Connection` header names its `Content-Length`, as if the
  length were that connection's own, is refused.
- **Requests on a route:** HTTP/1.1 only, one request a connection, no protocol upgrade, a path
  with no `.` or `..` segment or escaped dot, slash or backslash, and a body framed one way
  (both `Content-Length` and `Transfer-Encoding`, or a coding other than `chunked`, is refused),
  each checked before the host is dialled. The proxy frames the body itself, so nothing the box
  sends after it reaches the host, and answers the box's `Expect: 100-continue` itself.
- **Credentials:** read at start from files only `loop-proxy` can read, held in memory that is
  wiped when dropped and never printed. The proxy reads an answer as the box will: a chunked
  body is decoded and chunked afresh for the box, so no chunk's framing comes between two
  pieces of it, and the answer of a route with a credential of its own, in any content coding
  but identity (the host is asked for one uncompressed), is refused whole, and so is one on a
  route that adds the session's token. A route that adds neither has no secret of the proxy's to
  find in its answers, and passes a compressed one on. An answer that quotes any 16 characters
  in a row of the credential (for the session's token, of the token or of its base64) is cut: the box gets none of the quote or what follows, and the log says so.
  (The last 15 bytes of each piece read wait for the next, so a quote split between two reads
  is withheld whole.) They never reach a log line or an error: the log
  names hosts and routes, never a path, a header or a body.
- **The log:** one JSON line for every request, allowed or refused, with the run, step and repo
  of the box's ticket, the host, port and route, and why. The line is written before anything is
  reached, and a request whose line can't be written reaches nothing. A model request has a
  second line (`usage`) once its reservation is settled (see "Model routes and spending"). The
  log has 4 GiB of its own; see "The log's room" for what happens when it's full.
- **Limits:** a request's head within 64 KiB, its end included, and 30 seconds; a connection idle for 10 minutes is
  closed; 64 connections a box, 1,024 in all, 256 boxes, and a thread that can't be made
  drops its connection, not the proxy; and everything ends when the box's session does: no read
  or write, of the box or the host, in a request or an answer, waits past the session's end, as
  renewals move it, none starts after it, save a connection taken as it ends, whose head is waited
  for a second or so to be refused; a connection or TLS handshake that completes after it carries nothing;
  and what of a request's body is still in the proxy's buffer when it ends is dropped, not sent.

### A dispatcher's sites

A project dispatcher's box may also open tunnels: a `CONNECT` to port 443 of a site its owner
allows, which the box speaks https to itself, so the proxy sees the site's name and never what is
said, or to port 22 of one they allow over SSH (see "Over SSH"). The warden's answer to a ticket
says whether its session is a dispatcher's; every other session's `CONNECT` is refused.

- **Which sites:** the proxy asks the warden for the step's lists, which the warden reads from V3
  Studio (`loop/workflows/README.md`, "The sites a dispatcher's box may reach"). A refused name
  wins over an allowed one, and over all sites. With no lists, or one it can't read, nothing is
  allowed. The answer serves the session for five seconds, and an open tunnel is judged again
  at least that often, so once the owner refuses its site or turns the dispatcher off, it closes
  within about ten seconds.
- **Never, whatever the lists say:** an IP address, a `.localhost` or `.loop.internal` name, a port
  but 443 and 22, GitHub's SSH (port 22 of `github.com` and every name under it, and `ssh.github.com`
  on 443 too), or a site any of whose addresses is off the public internet (as for a route), this
  machine's, in the network of one of its interfaces, or one of the config's `own_addresses`.
  Nothing is resolved before the lists allow the site, the address checked is the one dialled,
  and only if the lists allow the site still.
- **What the lists don't cover:** the routes. The image's `git`, `gh`, npm and cargo, and the model,
  go through those the project's allowlist names, as in every box, whatever the lists say: to close
  one, take it out of the allowlist, for every box of the project.
- **How long:** a tunnel ends with its session, or after ten minutes with nothing from either side.
  It counts as one of its box's connections.
- **What the box is told:** one line, in the answer's status line and its body: that the owner
  hasn't allowed the site and how to ask, that the owner said no, or what else is wrong.
- **What's logged:** one `connect` line for each `CONNECT`, before anything is dialled, with what
  was decided, and for a tunnel that opened a `tunnel` line at its end with how many bytes went each
  way. One allowed that then fails, or whose site is closed as it is dialled, has the first alone.

#### Over SSH

The owner opens a site over SSH apart from https, each by its whole name: the lists' `ssh`. Only it
opens port 22, and it opens nothing else: no `allowed` entry and not "all sites" includes SSH. A
refused entry closes both. The tunnel has the same checks, log lines and end as one to port 443.

- **In the box:** the dispatcher image's `ssh_config` sends every `ssh` through the proxy
  (`ssh-connect`, a `ProxyCommand` that asks for the tunnel and hands `ssh` the connection).
  `/usr/bin/ssh`, which git, scp and sftp run too, is a line that has OpenSSH read that file alone,
  whatever a `.ssh/config` in the checkout or the home says, and `GIT_SSH_COMMAND` names it, whatever
  a repository's `core.sshCommand` says. OpenSSH itself is as Ubuntu has it, its `ssh` diverted to
  `/usr/bin/ssh.openssh`, where a project's own image file may upgrade it.
- **Its keys:** the dispatcher makes one for each site, `~/.ssh/sites/<site>`, and `ssh` offers a site
  that one alone. They are in its home (see "The dispatcher's home"), which no other project's box,
  and no builder's or reviewer's, has mounted. No passwords: public keys alone.
- **The site's key:** known before the first connection, or there is none. `ssh` takes a whole key from
  `~/.ssh/known_hosts`, or one whose fingerprint is in `~/.ssh/fingerprints`, as sites mostly
  publish those (`ssh-host-key`, a `KnownHostsCommand`). It adds none itself. What the dispatcher
  writes there is its own doing, from the site's https page or the owner, as its instructions say.
- **What it can do there** is the site's to say. A tunnel carries whatever SSH does, forwarding
  included, as far as the site lets that key: the proxy sees the name and the bytes' number.
- **Parts of different ages:** a proxy, warden or V3 Studio older than this opens no port 22, and https
  goes on as before; `ssh` then says that the server needs an update. An older image has no such
  set-up. The change is in the dispatcher's image alone, which each project with a dispatcher
  builds anew.

### Model routes and spending

A route with `usage` is a model API's: each request on it is reserved with the warden's `spend`
before anything reaches the host, and charged what its answer says it used after
(`loop/warden/README.md`, "Spending"). The warden decides the project from V3 Studio, by the
box's run and step, so a box can't have another ticket's project charged.

- **Before:** the route takes only its API's model requests (Anthropic's `POST /v1/messages`;
  OpenAI's `POST /v1/responses` and `POST /v1/chat/completions`), token counts (`POST
  /v1/messages/count_tokens`, `POST /v1/responses/input_tokens`) and model lists (`GET
  /v1/models[/<id>]`), each with any query. Anything else (a batch, a file, a job, another
  version's path) is refused with a `403` before anything is asked or sent: the proxy can't read
  what it costs. A route whose API sits under a path on its host (Fireworks' under `/inference`)
  sends these to that path followed by the box's, and nothing else: the box names the API's own
  paths, never the prefix, and can't climb out of it (see "Requests on a route"). Then the proxy
  reserves the route's `reserve_usd_micros` for the request. When
  the project's day has no room for it, the box gets a `403` that says so, with the warden's
  reasons; when the warden can't be asked (it has 10 seconds to take the connection, as every
  one the proxy makes to it, and 10 to answer), or made no record, a `503`. Either way the host is
  never dialled.
- **After:** the proxy reads the answer as it passes to the box: a JSON body whole, or a stream of
  server-sent events (`text/event-stream`) event by event, keeping each count's largest value.
  Only the protocol's own fields count, never text in the model's content.
  - Anthropic: the message's `usage`, or a stream's `message_start` (input, cache reads and
    writes) and `message_delta` (output so far; the `message_stop` after it ends the stream, so
    a stream cut between them, or with a delta that carries no usage, is charged as one cut
    short): `input_tokens`, `output_tokens`, `cache_read_input_tokens`,
    `cache_creation_input_tokens` (split by `cache_creation` into 5-minute and 1-hour writes;
    writes the split doesn't name are priced as 1-hour), and `server_tool_use.web_search_requests`;
    `output_tokens_details.thinking_tokens` is a part of `output_tokens`, priced as it. When a model declined and another
    served the turn, `usage.iterations` lists each attempt, billed at its own model's prices,
    while the message's own usage covers the last alone: the proxy prices each attempt and
    charges the larger of their sum and the message's usage. That charges an attempt refused
    before any output too, which Anthropic bills only for some kinds of refusal: the proxy
    counts it rather than read the rules that decide.
  - OpenAI: a finished response's `usage` (its `status` `completed`, `incomplete` or `failed`),
    whole or in a stream's `response.completed`, `response.incomplete` or `response.failed`, with
    its `output`'s web search calls; or a chat completion's `usage`, whole or in the stream's chunk
    that carries it (asked for with `stream_options.include_usage`). Cached input (`cached_tokens`)
    is priced as a cache read and the rest as input; reasoning is in the output. A chat completion's
    usage doesn't count the web searches a search model makes, so the proxy can't charge them: leave
    such a model out of the table, and its requests are charged their reservation.
- **The charge**, reported to the warden, settles the reservation:
  - the usage, priced by the route's table, when it was read whole and the table prices all of it;
  - nothing, when nothing of the request was written to the host (once its first byte is, the
    host may get all of it, whatever fails after), the host answered with an error status and
    the box got all of an answer that names no usage, its end shown by its length or its
    chunks (a provider bills no refused request), or the path is free;
  - otherwise the reservation, or the usage read so far if that comes to more: a request cut once
    some of it was written, an answer with no usage, a stream cut short (by the host, the box, or
    the session's end) before the usage that ends it, a body or event past 8 MiB, a count that isn't
    a whole number, a part of usage details past the total it splits (OpenAI's cached input past the
    input, or Anthropic's thinking past the output, among them), a count in the usage or its details, or a field of any shape in the usage, of
    a kind the proxy doesn't price (OpenAI's audio tokens and cache writes among them, or a kind not
    known yet), input past a price's `max_input_tokens`, Anthropic's tiers but the standard one (a
    `usage.service_tier` but `standard`), fast mode (a `usage.speed` but `standard`) or inference
    kept to one region (a `usage.inference_geo` but `global`), OpenAI's priority processing (a
    `service_tier` but `default`, `auto` or `flex`, in any part of the answer), usage that isn't
    JSON or that the proxy doesn't read (in an error answer too), usage in the names of both of
    OpenAI's APIs or with a `total_tokens` past its counts, a JSON key given twice in what's read
    for usage, an error answer the box didn't get all of or that ends only at the host's close, an
    answer naming two models (in any of its parts) or a model that isn't a name, a model the table
    doesn't price (an attempt's included), an Anthropic server tool other than web search and web
    fetch, an OpenAI `output` that isn't a list or holds an item other than a message, reasoning, a
    web search, or a call the caller runs itself or on its own MCP server (so a file search, code
    interpreter, image generation or hosted shell call, or a kind of item the proxy doesn't know
    yet), or a response that isn't finished or has no `output` list (a background response answers
    before it's run).

  So set a route's reservation at the most one request on it can cost: what's reserved is what
  keeps requests sent at once within the floor, and what an unread answer costs. A request that
  costs more is still charged in full, and can take the project's day past its floor by the
  difference. Each request counts on the day it was reserved, however late it ends.

- **Fail closed:** no reservation, no request. A charge the warden can't be told of (it's down, or
  the reservation is gone) leaves the reservation charged in full, and the log says the charge
  wasn't shown settled; the warden's log is the ledger, and an answer lost after it recorded the
  charge leaves the reservation settled.
- **No other way:** a box's only way out is the proxy, where `CONNECT`, a host that's no route
  and every header naming another are refused (above), and each connection carries one request.
  A dispatcher's tunnels cost the project nothing and carry no credential of the proxy's, to a
  model API's host as to any other.
  The proxy won't start with a route that adds its own credential to a host of Anthropic's,
  OpenAI's or Fireworks' (`anthropic.com`, `openai.com`, `fireworks.ai` or a name under one)
  unless the route has `usage`, and a route with `usage` adds its own credential and rewrites
  nothing. It names its host with no path, but for an `anthropic` API another host serves under
  a fixed prefix of plain segments (letters, digits, `.`, `_` and `-`). No route to Anthropic's or
  OpenAI's own hosts names a path, metered or not: their APIs are at the root. A route to any
  other model API needs `usage` too: name it in the config.
- **What's logged:** the warden's record, and the proxy's lines, name the run, step, project,
  amounts, the reservation and the price table's name for the model (in the warden's, each `/`
  written `:`, as the warden takes a model's name), and why a request is charged its
  reservation, by at most the key of a usage field it doesn't know; never a path, a header, a
  prompt, an answer or a credential.

#### Fireworks' models

Fireworks serves an Anthropic API under `https://api.fireworks.ai/inference`, which Claude Code
speaks as it speaks Anthropic's, with Fireworks' names for the models
(`accounts/fireworks/models/NAME`). `proxy/config.fireworks.example.json` has a `fireworks` route
for it, kept out of `proxy/config.example.json` so a proxy set up without a Fireworks key still
starts (the proxy reads every route's credential at start): add its route to the config's
`routes`, and append `"fireworks"` to the `routes` of the project's allowlist.

- `upstream` `https://api.fireworks.ai/inference`; a `credential` of `authorization`, prefix
  `Bearer `, from a file holding a Fireworks API key; and `usage` with `api` `anthropic`, a
  reservation, and `prices` by Fireworks' whole model names, as its answers name them. A model
  the table doesn't price is charged its reservation. No two names in a table may be one name
  to the warden (`a/b` and `a:b`).
- The route takes the paths every `anthropic` route takes, under the prefix. A model's id in
  `GET /v1/models/<id>` is one segment, so asking for one of Fireworks' models by its whole name
  is refused; the list, `GET /v1/models`, isn't.
- The project's allowlist names the route, and its reviewer image is built to reach its model
  there (see "The image"); its builder image keeps Anthropic's.
- The step names the model, as V3 Studio's provider settings do outside a box.

### How a box reaches it

Every box keeps `--network=none` and gets a socket of its own. Before podman starts, the
launcher's inner half sends the box's ticket to the proxy's control socket (`proxy_socket` in the
launcher's config, `/run/loop-proxy/control.sock`). The proxy has the warden claim it (the
warden's `ticket` request, which answers each ticket once), makes a socket for that session alone,
`/run/loop-proxy/box-<32 hex>.sock`, and names it in its answer. The inner half mounts it only if
it is a socket, not a link, named so, directly beside the control socket and owned by the control
socket's owner; then podman mounts just that socket at `/run/loop-box/proxy.sock`. A refusal, or
no proxy, starts no box. Inside, the image's entrypoint, `relay`, listens on the box's loopback
at `127.0.0.1:3128` (the image's `HTTPS_PROXY`) and carries each connection to the socket; then
it runs the provider's program as its child, passing on signals and the exit code.

The ticket never enters the box, and the socket, which only that box mounts, is what ties the
session to it: the folder is the proxy's, with the agents' group allowed to pass through but not
list it, so a box's socket is found only by its random name, and no box sees the folder. Every
socket is the agents' group's to connect to and no one else's, and the proxy checks each
connection's uid against its `callers` too. A box's socket goes, with every connection through
it, when its session ends (see "The box's session").

### The box's session

The box never holds a GitHub token. When the proxy claims the box's ticket, the warden mints the
session's first token, GitHub's hour, for the step's repo and role, and gives the proxy the
session's key. The proxy adds the token on the routes that take `session_credential` (GitHub's
and its API's) and holds it in memory alone: it reaches no log, no answer and no box. A
session lasts the box's time limit at most, and never more than four hours from the launch: a
box given a longer limit has no network past them.

With 10 minutes of a token left, the proxy asks the warden to `renew` it, and waits 90 seconds
for the answer, past the warden's longest, so no token is minted that the proxy doesn't hear of. The warden decides
each renewal as it did the first token, the policies, V3 Studio's step and role, and GitHub's
answer all checked again, and records it; the new token is the same run's, step's, repo's and
role's, and lasts no longer than an hour or the session's deadline. Nothing in the box can ask
for a renewal, prolong one or widen one. A request in flight keeps the token it started with;
once none carries a token the proxy renewed past, the proxy has the warden revoke it. A request's
waits follow the session's end as renewals move it, so a model stream that runs across a renewal
goes on, and its spending is reserved and settled once, as any request's.

The session ends, closing every connection through the box's socket and removing it, within a
second of the first of these, and the proxy log says why (a request still resolving its host's
name is refused within that second too, the lookup left to finish on its own; one reserving its
spending or dialling finishes that first, within seconds, and then carries nothing and is logged
as refused, a dial's after the line that allowed it):

- the warden refuses a renewal: the step has ended, the run is forbidden, V3 Studio names
  another role or repo, or GitHub's token isn't as asked;
- the box's time limit, or the four hours, is up;
- the token's hour ends with no renewal, because the warden couldn't be asked (the proxy asks
  again 30 seconds after each try fails, a try waiting 90 at most) or couldn't record one;
- the process that asked for the socket ends: the launcher's inner half, which became the box's
  `podman run`. The proxy follows it by the pidfd the kernel gives for the control socket's
  caller, so a container or `conmon` that outlives podman has no network either.

Then the proxy sends the warden `end` with the session's last token, and the warden revokes every
token the session still holds, that one and any renewed past and not revoked yet.

**A restart of either service never leaves access open:**

- **The proxy:** the sessions and tokens it held are gone with it. As it starts again it
  removes every box socket it left, so a running box has no network from then on: the relay
  answers each connection `502`, and the box's ticket was claimed, so it gets no other session.
  The tokens the stopped proxy held reach no box and expire within their hour.
- **The warden:** it forgets every session. A running box keeps the token it has until its next
  renewal, which a restarted warden refuses ("opened before the warden started"): the proxy
  ends the box's session then, at most 50 minutes after the restart, and no token is minted for
  it again.

Credentials are added on the proxy's own plain-http routes, and every TLS connection is the
proxy's own, to a host it named itself: the proxy intercepts no TLS, and the image holds no
certificate authority of the proxy's.

### The proxy's config

`/var/lib/loop-proxy/config.json`, owned by `loop-proxy`, mode 0600; `proxy/config.example.json`
shows every field with a generic example allowlist. Real allowlists, and anything naming a
private project or registry, stay on the machine.

- `callers`: the agents' uid, `loop-agent`'s, which alone may open a box's socket or use one.
- `warden_socket`, `run_dir`, `log`: as installed.
- `own_addresses`: public addresses that lead to this machine or its network and are on no
  interface of its own, such as the router's where the machine is behind NAT. No dispatcher's
  tunnel goes to one; list them before a dispatcher is turned on.
- `projects`: each project's allowlist, by the repo the warden's tickets name.
- `routes`: each route's `upstream` (`https://host[/path]`) and either its `credential` (the
  `header` to set, a `prefix` such as `Bearer `, and the `file` holding the credential, owned by
  `loop-proxy`, mode 0600, one line of printable characters) or `session_credential`, which
  adds the session's GitHub token (see "The box's session"). The proxy won't start with
  `session_credential` on a route to any host but `github.com`,
  `api.github.com` or a GHE.com tenant's (`NAME.ghe.com`, `api.NAME.ghe.com`), over https, or a
  stand-in on this machine's loopback; `rewrite_urls` (see "Rewritten answers"); and
  `local_names`, names under `.localhost` the box may reach the route by too, for a tool that
  picks its host's name itself: gh speaks plain http only to a GitHub named `github.localhost`,
  whose API it reaches at `api.github.localhost`. Only the names listed answer, never a pattern
  of them, and the proxy resolves and dials the route's own host for them, never the name. A
  route's `upstream` can't be under `.localhost` or `.loop.internal`.
- `usage`, on a model API's route (see "Model routes and spending"): its `api` (`anthropic` or
  `openai`), `reserve_usd_micros`, and `prices` by model name (letters, digits, `.`, `_`, `:`,
  `-` and `/`, 64 at most), each matching that model and its
  dated snapshots (a day of the calendar, `-20250101` or `-2025-01-01`, after the name) and no
  other, so a model the table doesn't name is charged its reservation: `input` and `output`, and
  `cache_write`, `cache_write_1h`, `cache_read` where the API has them, in millionths of a US dollar
  a million tokens, and `web_search` in millionths a search; and `max_input_tokens`, the most input
  (cached and written input with it) the prices hold for, where a model bills long prompts at rates
  of their own: an answer past it is charged its reservation. Real prices and reservations stay on
  the machine; the example's are placeholders.
- `allowlists`: each one's `routes`, by name, and `studio_mcp`, V3 Studio's MCP endpoint on this
  machine's loopback. A registry the images use gets a route of its own here.

## The image

`image/Containerfile` builds the box image from the dev container's base, pinned by digest, with
its tools: Node (the repo's version), GitHub's CLI and Rust; Claude Code and Codex; the relay;
git's credential helper; and the role's Claude Code managed settings, instructions and skills.
`image/pins` names every version and the digest of each download, checked before anything of it
is unpacked: bumping Claude Code or Codex is a change to its two lines there, nothing else.

```sh
cd loop/boxes
podman build --build-arg ROLE=builder -f image/Containerfile -t loop-box:builder .
podman build --build-arg ROLE=reviewer -f image/Containerfile -t loop-box:reviewer .
```

A reviewer image whose Claude Code reaches its model on Fireworks' route (see "Fireworks'
models") adds the route as the model's base URL:

```sh
podman build --build-arg ROLE=reviewer \
  --build-arg ANTHROPIC_BASE_URL=http://fireworks.loop.internal \
  -f image/Containerfile -t loop-box:reviewer-fireworks .
```

- **Roles:** `image/roles/<role>/` for a builder and a reviewer holds `managed-settings.json` (deny rules: a reviewer edits,
  commits and pushes nothing; neither merges, marks a pull request ready, or force-pushes, by
  `--force`, `--force-with-lease`, `-f` or a `+` refspec, wherever on the line),
  `CLAUDE.md` and `skills/`, which the image puts in `/etc/claude-code`, Claude Code's managed
  folder: root's, read-only to everyone else, under a root that is read-only in a box anyway.
  These are Claude Code's rules, matched on the command's text, a guard for the agent rather
  than a wall; Codex reads none of them. Whichever provider runs, a box writes only its own
  checkout, which nothing of the owner's reads, and the warden's token is its role's: a
  reviewer's reads the repo and writes nothing on GitHub.
- **git:** `/etc/gitconfig` sends `https://github.com/` to GitHub's route, as
  `http://github.localhost/`, fetches and pushes alike; names one credential helper,
  `git-credential-loop`, which answers that route alone with the box's `GH_TOKEN`, a
  placeholder the proxy replaces with the session's token, stores nothing and erases nothing;
  and names
  `loop-box <loop-box@loop.invalid>` as the author of a box's commits, since a box's `HOME` is
  empty.
- **gh:** `GH_HOST` is `github.localhost`, which gh reaches over plain http, its API at
  `api.github.localhost`, GitHub's API route, where the proxy adds the session's token in place
  of `GH_TOKEN`'s placeholder. It finds the repo from the
  checkout's `origin`, which git shows as GitHub's route.
- **npm and cargo:** `/usr/local/etc/npmrc` names npm's route as the registry (npm names it in
  place of the registry's host in tarballs' URLs too), and `/.cargo/config.toml` replaces
  crates.io with its index's route, whose answers name the download route.
- **The model:** `ANTHROPIC_BASE_URL` and `OPENAI_BASE_URL` name the proxy's routes, and the
  `*_API_KEY` variables hold a placeholder the proxy drops. `ANTHROPIC_BASE_URL` is the build's
  argument of that name, `http://anthropic.loop.internal` unless named, and must be a route's
  own URL, `http://<route>.loop.internal`, with no path: the route adds its own.

### The dispatcher image

A project's dispatcher works with ordinary tools, so its image is the project's own builder image,
plain or with a browser, with Python added: it can build and test the project as a builder can.
`image/dispatcher/Containerfile` puts the dispatcher's settings and instructions in the builder's
place, and points npm, pip and cargo at its home for what they install. Its settings deny nothing:
what it may not do is held by the box, the proxy and GitHub.

```sh
podman build --build-arg BUILDER=loop-box:builder -f image/dispatcher/Containerfile \
  -t loop-box:dispatcher .
```

### The browser image

A project whose changes have screens names a browser image for its roles instead: the role's
image with a headless Chrome, the Playwright that drives it, and `box-browser`, the command an
agent uses to open the app it starts on the box's loopback, click through it, read the page and
its errors, and take pictures, wide (1440x900) and narrow (390x844), light and dark, into
`~/pictures`. Other projects keep the plain image, which has none of it.
`image/browser/Containerfile` builds it on the role's image, and `image/browser/pins` names
Playwright's version, the Chrome headless shell it drives, and their digests, checked before
anything of them is unpacked, and the Ubuntu snapshot Chrome's libraries and fonts come from:

```sh
podman build --build-arg ROLE=builder -f image/Containerfile -t loop-box:builder .
podman build --build-arg BOX=loop-box:builder -f image/browser/Containerfile \
  -t loop-box:builder-browser .
```

- **No new reach:** the box is the same box, `--network=none` and all. Chrome starts with none
  of the proxy variables and sends every connection, from a page or any worker, loopback's too,
  through a SOCKS gate in `box-browser`, which carries one to `127.0.0.1`, `localhost` or `::1`
  and refuses any other, the relay's port and its own among them; WebRTC sends no UDP outside
  it. `box-browser` also aborts a page's requests to other hosts, and lists each host refused
  either way; it opens nothing else. A page that needs the internet loads without those parts,
  and the agent says which it couldn't see.
- **Chrome's own sandbox is off.** It needs new user namespaces, which podman's seccomp profile
  refuses a box with no capabilities, or a setuid helper, which `no-new-privileges` stops. The
  box is the wall, as it is for everything else the agent runs: a page that took over the
  renderer would hold what the agent holds already, the box's user, its checkout, no key and no
  network. Nothing of the box is loosened for it.
- **Pictures** stay in the box, where the agent reads them, until it sends them to V3 Studio. A
  picture over 4 MB isn't written, and a whole page is cut at 4,096 px wide and 16,384 px tall,
  which is what a run will keep. The agent asks `t3_picture_slots` for one-time upload addresses
  under the MCP endpoint's path (`/mcp/pictures/<token>`), which the proxy already passes, and
  posts each PNG to one with `curl`. An address is good once, for 10 minutes, and stops working
  when its step ends; both picture tools answer only a step of a run on this machine. V3 Studio
  checks each picture by its bytes (a whole PNG, every chunk's CRC, its image data inflated in
  full, the limits above, 24 a step and 120 a run), keeps only the image's own chunks, and shows
  it on the step with who took it, the commit the step's checkout started at and when; it refuses
  the rest and says so on the step. It keeps them among its attachments for 30 days after the run
  ends, served only by the short-lived signed links its other attachments use; never in a guest
  share, never on GitHub. A reviewer reads the run's other steps' pictures with
  `t3_pictures_view`.
- `box-browser selftest` serves a page on the box's loopback, drives and pictures it, and checks
  that its outside requests are refused. `tests/browser-vm.sh` builds both images in a podman
  store of its own on the machine that runs the boxes, and runs it in a box with the launcher's
  options, as the boxes' user, then removes everything it made.

### A project's own packages

A project can have a workspace of its own: a standard one, whose images are built as above, with packages
from Ubuntu's archive added. You pick them in the project's setup in V3 Studio, and the card you say Yes to
names them. `v3studio-project` (`loop/update/README.md`) then runs `packages.sh` as the user that owns the
boxes, never as root, once for each image the project's roles have:

```sh
./packages.sh build STANDARD NAME <list   # STANDARD with the listed packages, as localhost/NAME
./packages.sh file STANDARD NAME COMMIT SHA256 PATH <pack
                                          # the same from a project's own image file (below)
./packages.sh installed IMAGE             # the packages an image has
./packages.sh starts IMAGE                # whether an image starts as a box does
./packages.sh images                      # the images built here
./packages.sh remove IMAGE...             # removes images built here
```

- **Names only.** The list is 1 to 100 names of packages, one a line, and nothing else: no version, option,
  address or command. `image/packages/add-packages` looks each up in Ubuntu's index to the letter before
  it is a word of apt's, since apt takes `gcc-` or `xvfb+` for an order to remove or add.
- **Where they come from:** `main` and `universe` of Ubuntu 24.04, as the archive was at
  `UBUNTU_SNAPSHOT` in `image/browser/pins`. apt checks each package against Ubuntu's signed index. Other
  archives, npm, pip, downloads and services that run as root are not for this. A project that needs those,
  but for the services, brings an image file.
- **A short outage of the archive** is waited out: apt tries each failed download again for about five minutes,
  here and in the browser's and the dispatcher's images. After that an image's build ends with apt's own
  error. `packages.sh` says that the archive couldn't be read, and the setup in V3 Studio builds the
  workspace again by itself. A name Ubuntu doesn't have fails at once.
- **Two stages.** The first has a network, which isn't limited to Ubuntu's archive, and only downloads. The
  second installs, which runs the packages' own scripts as root of the build's container, and has no
  network.
- **Tried before it counts.** The new image is started as a box is, with no network, and must have every
  package of the list. Only then it gets its name, `localhost/v3studio-project/<project>`, and the config
  names it by its digest. A build that fails or is cut off leaves no such image.
- A build needs 6 GiB of free disk and an hour at most, and there is one for each different image of the
  workspace's roles. It says which package it failed at and why. The same list on the same image isn't built
  twice.

The images take `loop-agent`'s disk, so look now and then for those no project uses:
`sudo v3studio-project images`, and with `--remove` they go.

### A project's own image file

A project that needs more than Ubuntu's packages, such as a newer compiler or sources its build would
download, can bring an image file in its own repository: `loop/Containerfile`, or one of another name you
pick in the setup. It is built in place of the packages. A small one:

```dockerfile
ARG BASE

# Built once for all roles, since it doesn't start from the workspace.
FROM docker.io/library/ubuntu:24.04 AS tools
COPY loop/build-tools.sh /src/
RUN /src/build-tools.sh /opt/tools

FROM ${BASE}
COPY --from=tools /opt/tools /opt/tools
ENV PATH=/opt/tools/bin:$PATH
```

- **It ends on the workspace.** The build passes the standard image in as `BASE`, and the last stage starts
  from it. `UBUNTU_SNAPSHOT` is passed too, for a file that adds packages of Ubuntu's as the images above do.
- **What has to stay:** the relay as the entrypoint and all of `/usr/local/libexec/loop-box`, Claude Code's
  managed settings and instructions in `/etc/claude-code`, `/etc/gitconfig`, `/usr/local/etc/npmrc`, each
  variable of the standard image but `PATH`, and its volumes, which are none: a volume would lie over what the
  image has in that place. New variables that git, npm or Claude Code read as settings aren't taken either:
  `GIT_…`, `NPM_CONFIG_…`, `CLAUDE_…`, `ANTHROPIC_…`, and `XDG_CONFIG_HOME` and `PREFIX`, by which git and npm
  find theirs. After the build `packages.sh` compares the two images, with the standard one's own tools. If a
  part differs, it refuses the new one and names the part. It doesn't put parts back: the file's author
  should know that a line does nothing.
- **From the commit you agreed to.** The setup's card shows the file's text and the commit, which is on the
  branch finished changes merge into. The build gets the files of that commit as git's own objects, which git
  names by what is in them, and checks the file's text against the one on the card. A later commit is built
  only after a new Yes. The other files are as git checks them out, so `.gitattributes` counts for their line
  ends. Files that it leaves out of archives are there. Submodules and the contents of Git LFS files are not.
- **How it is built:** by `packages.sh file`, as the user that owns the boxes, never as root, once for each
  different image of the workspace's roles. The build's network is the open one of that user on the server,
  not the box's sites. So it also reaches what the server itself reaches, such as the cloud's metadata address
  and the owner's private network. That is taken as trusted, because the commit is on the branch finished
  changes merge into and its image file has the owner's Yes. The box's proxy isn't there yet, so a step that
  downloads in a stage on `BASE` first runs `unset HTTPS_PROXY HTTP_PROXY https_proxy http_proxy`.
- **Tried before it counts,** as with packages: started as a box is, by its own entrypoint and with no
  network. A build that fails, is refused or is cut off leaves the project on the image it had.
- **Limits:** 25 GiB of free disk, two hours for each image, one build at a time. The packages' 6 GiB and one
  hour don't hold for this. Measured in December 2026 with 8 jobs: g++ 16.2 from source took 6 minutes and
  8 GB, a cross toolchain for the N64 (binutils, gcc, newlib) 3 minutes and 4 GB, and Boost 1.90 a minute and
  2 GB. That is 11 minutes, or about an hour with one job, and podman writes each layer twice.
- **Three roles aren't three full builds.** Layers are kept from one role's image to the next, so a stage that
  doesn't start from `BASE` runs once, and what it made is copied into each. Only the steps in a stage on
  `BASE` run for each role, since each has its own standard image. So put what takes long in a stage of its
  own. When the command is over, the layers no image is made of go. An image that such a stage starts from
  stays in podman's store until you remove it.
- **A step may not run again.** podman takes a layer of an image built here before, also another project's,
  when the image it starts from, the steps before it and the files it copies are all the same. So a step
  that downloads whatever is newest may give what it gave then. Name a version in it, and change that to
  get another.

A box runs nothing as root and can't download at will, so what the file puts in is all there is.

## The box's checkout

V3 Studio's worktrees are linked `git worktree`s, whose `.git` names a folder in the project's
main checkout: git in a box that saw only the worktree couldn't commit, and a box that could
write the shared `.git` could change hooks and config the owner's own git runs. So the box never
sees the worktree. It gets a checkout of its own, of the commit and branch the worktree starts
at, which it can write in full:

- **Where:** an anonymous podman volume, made empty for each box and given to its user
  (`--mount=type=volume,…,U=true`), mounted at the worktree's own path, so the provider's
  folder and paths are as V3 Studio gave them. It lives in `loop-agent`'s containers' storage,
  which only `loop-agent` can read, and goes with the box: `--rm` removes it when the program
  ends, and `loop-box clean` removes it with the box (`podman rm --volumes`). A box whose podman
  was killed outright keeps its checkout until its time limit ends it, and `stale` lists it.
- **Objects:** borrowed, not copied. The project's `.git/objects` is mounted read-only at
  `/run/loop-box/objects`, and the checkout's `objects/info/alternates` names it, as
  `git clone --shared` would. The box's own commits, refs, hooks and config are in its own
  `.git`; git never writes to an alternate, and the mount refuses it anyway. Nor can the box
  hard-link an object into its writable checkout to write it there: `link()` refuses across
  mounts, even on one filesystem. A box sees every
  object in the owner's repository, other branches' among them, and none of its refs, config
  or hooks.
- **Made by:** the image's relay, in the box, as the box's user, before the provider starts:
  `git init`, the alternate, `origin` as `https://github.com/OWNER/NAME.git` (the project's
  repo), the branch (or a detached HEAD) at the commit, with `origin` as its upstream, in the
  project's object format (SHA-1 or SHA-256, by the commit's length), and a
  hard reset. Only into an empty folder; if any step fails, the program doesn't start and the
  box exits 125. What the worktree holds but hasn't committed isn't in it. So the image must
  have nothing at the worktree's path: podman would copy it into the volume, and the relay
  would refuse the folder as not empty.
- **Only its own branch:** the checkout has no other branch, no tags and no `origin/…` refs. A
  step that needs them fetches them through the proxy (`git fetch origin main`, or
  `git fetch origin --tags`), as the workflow's briefs say for the base; the borrowed objects
  make that fetch small.
- **Its work comes back** only by push, through the egress proxy, to the project's repo on
  GitHub, with the session's token, which the proxy adds, by GitHub's route. Nothing of the owner's reads the box's checkout: the owner's
  tools and V3 Studio's server never run git, or anything that reads a folder's own settings,
  in a checkout a box can write. The worktree V3 Studio made stays the owner's, unchanged; a
  boxed step's changes show on its branch, not in the worktree. `origin` names GitHub's https
  URL, which the image's git config sends to the route.

The launcher reads the worktree's start with the owner's git (`git rev-parse`), in the owner's
worktree, with none of the caller's environment but the owner's home from the user database and
the caller's `XDG_CONFIG_HOME`, if absolute (so git reads the owner's own config and attributes,
as it does for the owner), and refuses a worktree of any repository but
the project's `checkout`. It also refuses a project the box's checkout can't carry whole:

- **a shallow one:** its objects end where the clone cut its history, which the box's checkout
  wouldn't know, so history past the cut would read as missing objects. Deepen it
  (`git fetch --unshallow`) to box its steps.
- **a partial clone, or one that borrows objects itself** (`objects/info/alternates`): some of
  its objects aren't in its own `objects`, the only ones a box gets.
- **one with grafts** (`info/grafts`): its history isn't the one the box's checkout would see.
- **one with submodules** (a `.gitmodules` or a submodule's entry in the worktree's commit): a
  submodule's objects and checkout are its own, and a box gets neither.
- **one that keeps files in Git LFS** (any of the commit's files whose `filter` is `lfs`, as
  `git check-attr` reads it from the commit's `.gitattributes`, the repository's
  `info/attributes` and the owner's own attributes; or an `lfs` folder in its `.git`, LFS's
  store): the box's checkout would hold their pointers, not their contents. Other filters aren't
  refused: with none of the owner's filter drivers, the box's checkout holds the files as
  committed, as any fresh clone does.

It reads the commit's own tree, as the box will check it out: no replacement (`refs/replace`) of
the owner's changes what it sees.

The branch may be any UTF-8 name `git check-ref-format --branch` takes, up to 255 bytes, except
one with a component ending in `.`. It passes to git and sudo only as an argument of its own, and to the box by name.

## The dispatcher's home

With `homes` in the config, a project's dispatcher keeps one home folder between its boxes: its
notes, scripts, clones, installed tools and its provider's own files. The launcher mounts
`HOMES/OWNER/NAME/home` at `/home/box` in that project's `dispatcher` boxes and no others; a builder's
or reviewer's box never sees it. Without `homes`, a dispatcher's home is empty in each box, as every
other role's is.

The home is a disk image of a fixed size, so what fills it fills nothing else. Make one for each
project whose dispatcher is on, as root, from `loop/boxes`, naming the repo as the config does:

```sh
sudo ./home.sh OWNER/NAME          # 20 GiB, all of it taken from the disk now
sudo ./home.sh OWNER/NAME 40GiB    # or another size
sudo ./home.sh --remove OWNER/NAME # deletes the home and everything in it
```

Then add `"homes": "/var/lib/loop-homes"` to the config. From then on a dispatcher whose project has
no home, or whose home isn't mounted, starts no box, and says so: the folder beneath the mount is
root's, and the launcher takes only one the boxes' user owns.

- It outlives boxes, images and restarts of the machine. Turning a dispatcher off keeps it; only
  `--remove` deletes it. Turn the dispatcher off first: a box still running keeps the deleted home
  until it ends.
- Claude Code keeps its session there, so a dispatcher's next wake goes on in it. The server can't
  read the home and doesn't need to: it asks for the session, and if Claude Code in the box finds
  none, that turn starts a new one with a recap of the thread. The session is compacted once it nears
  125,000 tokens, unless the provider instance sets "Auto-compact after" or its launch arguments give
  a window, and its prompt cache is kept for an hour, unless the instance's launch arguments set
  `promptCacheTtl`. Neither is taken from a settings file of the project's or the home's.
- Its size is set when it's made. For another, copy out what matters, remove it and make it again.
- Only the boxes' user can read it. It isn't backed up.

## Objects access: ACLs

The box's user, `loop-agent`, must read the project's objects. The launcher, running as the
owner, gives it read on everything the owner owns in the project's `.git/objects` (and search on
its folders), a default ACL on each folder there so objects the owner's git writes later are
readable too, and search alone on each folder above it that the owner owns and `loop-agent` can't
search (the home, the checkout and its `.git`). It takes away any write `loop-agent` had there.
It does this at every launch, changes only what differs, and starts no box for objects of more
than 2,000,000 names. Adding `loop-agent` widens an ACL's mask, so every other user and group in
it first keeps only what the old mask let it have: no one else gains access. A default ACL takes
the place of the umask of whoever creates a file in the folder, so a folder that has none gets
one made from its mode less the owner's umask (the launcher's), not its mode alone.

An idmapped mount would map the owner's files to the box without touching them, but making one
takes `CAP_SYS_ADMIN` in the filesystem's user namespace, which for a host filesystem is root's:
rootless podman can't, and the only root path here is the one sudoers line. ACLs need no root and
no new privileged code.

The walk follows no link: each entry is opened relative to its folder's descriptor with
`O_NOFOLLOW`, and its ACL is set through that descriptor, so a link swapped in mid-walk can't
point it at another of the owner's files. It doesn't cross into other filesystems, and leaves
alone what the owner doesn't own.

What's left: search on the owner's home and the checkout's `.git` lets a process running as
`loop-agent` outside a container open, by name, a file there whose own mode lets others read it
(the repository's config among them). A box's program can't: it sees only its mounts. Keeping
boxed projects' checkouts outside the home takes the home out of that, but not the checkout's
`.git`, which the objects are in.

## The config

`config.json` beside the installed binary, `/usr/local/libexec/loop-box/config.json`: a regular
file owned by root and writable by no one else, in a folder that is the same. Either half refuses
to start otherwise. `config.example.json` shows every field but `homes` and `workspaces`.

- `agent_user`, `warden_socket`, `proxy_socket`, `sudo`, `podman`: as installed.
- `owner_uid`: the owner's uid, the one caller boxes serve. A config without it refuses
  everything; `setup.sh` writes it into the config it installs.
- `limits`: `memory_mib`, `pids` and `time_limit_secs`.
- `homes`: optional, the folder the dispatchers' homes are in, `/var/lib/loop-homes` as `home.sh`
  makes them (see "The dispatcher's home").
- `providers`: `claude`, `codex` or both, each with `host_program` (unboxed sessions) and
  `box_program` (its path in the image).
- `projects`: for each, `worktrees` (the folder V3 Studio makes its worktrees in), `checkout`
  (the project's main checkout, whose `.git` folder its worktrees share), `repo`
  (`owner/name`, as the warden's policies name it) and `images`, the image for each role
  (`builder`, `reviewer`, `dispatch`, `dispatcher`), pinned by digest (`name@sha256:…`). A role with no image
  starts no box. Podman pulls a missing image as `loop-agent`.

- `workspaces`: optional, images that are loaded here and that no project has yet, for
  `v3studio-project` (`loop/update/README.md`) to give a new one: each a `name` (small letters, digits
  and `-`) and its `images`, as a project's. Of two with the same images, only the first is offered. No box
  starts from this list itself. Keep a workspace's name when you give it new images: a project with packages
  of its own is built again from the workspace of that name, and not once the name is gone.

To offer a new workspace, build and load its images as `loop-agent` ("The image"), then add it as root:

```json
"workspaces": [
  {
    "name": "c-gtk",
    "images": { "builder": "localhost/c-gtk-builder@sha256:…", "reviewer": "localhost/c-gtk-reviewer@sha256:…" }
  }
]
```

`/usr/local/libexec/loop-box/loop-box check FILE` says whether a file you own is a config the launcher
takes, and `loop-proxy --check FILE` the same of the proxy's, as its user. Nothing restarts for a new
workspace: the launcher reads its config for each box.

Paths that reach podman's options hold only letters, digits and `/ . _ + @ -`, so none can split
an option.

## Setup

Once, by the owner. As the owner, build the binaries:

```sh
cd loop/boxes && cargo build --release --locked
cd proxy && cargo build --release --locked
cd ../../warden && cargo build --release --locked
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
disk quota; gives the proxy's log its own filesystem; installs the launcher, its links
(`/usr/local/bin/loop-box`, `loop-box-claude`, `loop-box-codex`), the example config with the owner's uid
(if none is there; it says so if an existing config names another) and the sudoers line (checked with `visudo` first); and installs and enables the warden's
unit. It's safe to run again. Later versions of these programs come with the server's, by
`v3studio-update` (`loop/update/README.md`), but for the units and the sudoers line.

Then by hand: edit the config's paths, projects, checkouts, repos and images; put the warden's policies,
config (with the owner's uid in `callers`), App key and V3 Studio token in `/var/lib/loop-warden`
as its README says, and `systemctl start loop-warden`; log out and in so the groups apply. Then
run this crate's tests once (`cargo test`): the podman tests run where podman can.

A machine that ran boxes before the box's own checkout (GEN-100) gave `loop-agent` read and
write on each boxed worktree by ACL, which nothing now takes away. There, first stop every box
the old launcher started, with `loop-box clean <run>` for each run that has one, or wait out the
config's time limit, which ends them all: a running one keeps its mount of the worktree. Then remove those worktrees, since a box could have left files in
them that `loop-agent` owns, and that no ACL change takes back. To keep one instead, as root:
`chown -R <owner>: <worktree>`, `setfacl -R -x u:loop-agent <worktree>`, and, for its folders'
defaults, `find <worktree> -type d -exec setfacl -x d:u:loop-agent {} +`. The old walk also gave
`loop-agent` search on each folder above the worktree up to `/`: take that off the ones the
project's objects aren't under, as `setfacl -x u:loop-agent <folder>`.

### Disk

The quota needs user quotas on the filesystem of `loop-agent`'s home, `/var/lib/loop-agent`,
where its podman keeps its containers and volumes, every box's checkout among them. The setup
asks podman where they are, and refuses a storage config that moves them out of the home, where
others could read them, or onto another mount inside it: another filesystem, which the quota
wouldn't cover, or a bind mount of a folder others may reach by its own path. An account made
before the setup may have another home, but it must be a folder `loop-agent` owns, with no link in its path, under
folders only root can change; the setup makes it 0700. For ext4 that is the `usrquota` mount
option and `quotacheck -cum` and `quotaon` once (or `tune2fs -O quota` while unmounted); the
setup only sets the limit, and says so when quotas are off. A box writes nothing of the
owner's.

### The log's room

The proxy's log, `/var/lib/loop-proxy/log/hosts.log`, is on a filesystem of its own: a 4 GiB
image, `/var/lib/loop-proxy-log.img`, whose room is taken when the setup makes it
(`proxy/log-room.sh`). So the log can't fill the machine's disk, and a full disk can't stop the
log. A line is some 250 to 300 bytes, so there is room for about 15 million. The proxy's unit mounts it
and doesn't start without it. A log from before is kept in `/var/lib/loop-proxy/log.before`; the
setup asks you to stop a proxy that runs or is starting before it moves one.

When it's full, boxes stall rather than run unrecorded: a request the proxy would allow, but whose
line can't be written, is answered 503, "can't log the request", and reaches nothing, and no new
box gets a socket. A request it refuses gets the same answer as ever. Every line written stays,
but for the last, which may be cut short. What's lost is every line the proxy only adds: a
refusal's, those on a session's renewals, its tokens and its end, the one that says why an answer or
a connection was cut short, and a model request's `usage` line. What the request cost isn't lost,
as the ledger is the warden's log, on the machine's own disk.

Known limit: `fstrim --all`, or the weekly `fstrim.timer` where `/etc/fstab` is empty, gives the
image's unused room back to the disk. The log still can't pass 4 GiB, but once the disk is full too,
its newest lines can be lost with no error to the proxy. So don't run `fstrim --all` on the machine.

The proxy never empties its log, so look at its room now and then
(`df -h /var/lib/loop-proxy/log`). To make room, once no box runs:

```sh
sudo systemctl stop loop-proxy
sudo mv /var/lib/loop-proxy/log/hosts.log ELSEWHERE   # not in that folder; or remove it
sudo systemctl start loop-proxy
```

## Cleanup and the health check

```sh
loop-box clean RUN   # stops and removes every box of RUN, running or not
loop-box stale       # one JSON line for each box made over a day ago
```

Both run the inner half as `loop-agent` through the same sudoers line. Each box is removed, with
its checkout, when its program exits (`--rm`); one whose podman was killed outright keeps
running until its time limit, and `stale` lists what outlives a day.

## Checks

`cargo test` runs the unit tests and these, each against the built binary installed beside a
config in a test folder:

- `launch`: with stand-ins for sudo, podman and the provider. Arguments (options, empty, spaces,
  newlines), 300 KB of binary stdin to stdout, stderr, the exit code and SIGTERM pass through; a
  session that isn't a step runs unboxed; a step with no warden, outside a project, or with a bad
  run starts nothing; no worktree whose `.git` is missing, a folder or a link, or of another
  repository than the project's, starts a box, whatever git settings the caller's environment
  holds; the inner half refuses other worktrees, `..`, a malformed commit or branch, unknown
  providers, a missing or malformed ticket, any user but the agent's, a config others can write, no
  `SUDO_UID`, a caller who isn't the config's owner (in `run`, `clean` and `stale`), and objects
  that are a link's or not the caller's; `clean` removes boxes with their checkouts, and it and
  `stale` leave another caller's boxes alone; a config that names no owner starts nothing; a
  provider other than Claude or Codex starts nothing, step or not. With a stand-in proxy on a
  Unix socket: a step with no role, or a role with no image, starts no box and asks neither the
  warden nor the proxy; a box gets the one socket the proxy made for its ticket and nothing else
  of the proxy's, and with the ticket spent, refused or no proxy, no box starts; a socket in
  another folder, a link, a file, the control socket, or another name is never mounted; and the
  ticket is in neither the box's environment nor podman's, nor any argument. A box's mounts are
  its own checkout at the worktree's path, the project's objects read-only and its socket, and
  it is told the worktree's commit, branch and repo. Started in a folder it can't enter (the
  stand-in podman, like rootless podman, refuses one), the inner half runs every podman in `/`
  and starts the box; a podman that fails to say whether it has the image, exit 1 with a reason
  or any other failure, stops the launch with its reason, pulls nothing and spends no ticket.
- `warden`: the whole launch through a stand-in warden on a Unix socket: the request names the
  box's time limit; granted, the ticket reaches the inner half and sudo gets nothing else, the box
  gets `GH_TOKEN`'s placeholder and the worktree's commit and branch; refused or hung up, nothing
  starts.
- `acl`: the walk on a real filesystem, and with `sudo -n -u nobody` standing for `loop-agent`,
  that it reads the objects, those written after the walk too, changes none of them, and reads
  nothing a link leads to.
- `sudoers`: `cvtsudoers` reads the file as one rule for `loop-callers`, as `loop-agent`, with no
  password, for the launcher alone, and `visudo` takes it.
- `podman`: real boxes: a first run's stderr, pass-through, the walls (an empty checkout of its
  own at the worktree's path, which it writes in full, hooks and settings among it, while the
  owner's worktree and repository stay as they were; the objects read-only; nothing else of the
  host; read-only root, only loopback, the limits, no capabilities, its own proxy socket and not
  the proxy's folder, no ticket in its environment or its init's), a signal, the checkout gone
  with its box, the time limit, `clean` (the checkout too), a box started from a folder its user
  can't enter, and an image podman can't get.
- `tests/packages.sh`, by itself: `packages.sh` with rootless podman and Ubuntu's real archive. Names that
  aren't packages, a package Ubuntu lacks, packages that shut each other out, a full disk (a stand-in
  `df`), a build killed midway, the same list again, and removal. Then the workspace of `tests/gtk-app`, a
  small app in C with GTK, whose tests run in it as in a box: no network, an X server and a session bus of
  its own, and the address and leak sanitizers. With an image named by its digest it does so on that one.
- `tests/image-file.sh`, on the images `image` builds: a small project's own image file, for a builder, a
  reviewer and a dispatcher, started as a box is. Files that change each part that has to stay, one that
  doesn't end on the workspace, one that fails, one whose image doesn't start, a full disk (a stand-in `df`),
  another commit's files and another text than agreed to. None of these leaves an image. One without a tool
  of Ubuntu's still starts.
- `tests/archive.sh`, by itself: the dispatcher's image and a workspace, built with rootless podman while a
  stand-in for Ubuntu's archive (`tests/archive.py`) answers 503 or drops each connection for a minute, once
  for the index and once for the packages, and then passes on what the real one says. With one that never
  answers, both end after about five minutes and say why, as does a workspace that is cut off meanwhile.
- `relay`: the image's entrypoint makes the box's checkout (the branch or a detached HEAD at the
  commit, `origin` the project's repo on GitHub), where the box commits while the project's
  `.git` stays as it was, and runs no program when the folder isn't empty or a name is wrong;
  a push goes to GitHub's route as plain http, with the image's git config, through the proxy's
  socket; it passes the program's exit code, output
  and signals through, answers `502` when the box has no proxy socket, and carries a connection
  to the socket and back.
- `image`: the credential helper answers GitHub's route alone, with a token that can't add
  a line; the pins name a version and digest for each download and the dev container's Node; a
  builder's and a reviewer's settings deny what the role may not do. With `LOOP_BOX_IMAGE` set, it builds each role's
  image and checks the pinned versions, that the role's files, its tools and their configs are
  root's and the agent's user can't change them, git's URL for GitHub and its credentials, npm's
  registry, the relay as the entrypoint, and, with the launcher's own options, a box that commits
  in its own checkout and changes none of the project's objects or refs; and, through a stand-in
  proxy on its socket, that git, gh, npm and cargo ask for their routes alone, git and gh with
  the box's `GH_TOKEN`, and an https request comes as a `CONNECT`. It builds the builder's
  browser image on it and checks its pinned versions and files, that the plain image has no
  browser, and, in a box with the launcher's own options, that `box-browser selftest` passes,
  the box's shell reaches nothing outside, and nothing reaches the proxy's socket. It builds the
  dispatcher's image too, and checks in a box that git, `ssh` and `scp` ask the stand-in proxy for a
  site's port 22 with the image's settings alone, whatever a `.ssh/config` in the checkout or the
  home, or the repository's `core.sshCommand`, says, and that `ssh` and its files are root's. Without
  podman, it checks that each of the browser image's downloads is pinned and checked, that
  apt reads the snapshot alone, and that every image waits out a short outage of it.

`proxy/`'s `cargo test` runs the proxy's unit tests, and these:

- `sites`: a dispatcher's tunnels, with a fake resolver: another session's `CONNECT` refused as
  ever, with nothing asked of the warden; a tunnel's bytes the same on both sides, with no
  credential, and its two log lines; the lists' decisions and what each refusal says; addresses,
  local names and other ports refused whatever the lists say; a site that resolves to a private
  address, this machine's, its interface's network's or the config's never dialled; a tunnel
  closed once its site is refused, the lists can't be had, or its session ends; and port 22 open to
  a site named for SSH alone, and never to GitHub.
- `ssh`: this machine's OpenSSH and git with the dispatcher image's own settings, through the proxy
  to an `sshd` here that stands in for a site: a command and a `git push` with nothing set up; a
  host key that is unknown, another's or changed stops it, and none is added; a site that isn't
  open over SSH, or an older proxy, is said so; and one taken back cuts `ssh` off.
- `proxy`: a box's requests over loopback TCP, with a fake resolver and fake hosts. Every
  `CONNECT`, whatever it names and whatever follows it, refused and logged, and nothing dialled;
  a host that is no route, a route off the list or on another port, an IP address, or plain http
  elsewhere refused and logged; a route whose host resolves to this machine, a metadata address,
  or a private address beside a public one refused before anything is dialled; a route's
  request gets the credential and loses the box's, with its body re-framed; GitHub's route
  adds the session's token, and none of the box's; a route is reached by its local name, and
  no other `.localhost` name is, and a local name resolves and dials its route's real host
  alone, never this machine; a redirect is never followed, and one to another host takes no
  credential there; a route over real TLS reaches its own host by name, in the TLS
  hello and the `Host` header, whatever host the box names, and reaches nothing whose
  certificate is untrusted or for another name, nor a host that answers in plain http; a
  redirect, or a `Link`, to a route's host names the route, and to any other host is passed on
  as it is; a route that rewrites its answers names the download route in an index's config; an
  answer that quotes the
  credential, whole, split, split across chunks or across two reads, is cut and the box gets
  none of it; a
  chunked answer reaches the box chunked afresh, and one the host cuts short, or a rewritten one,
  reaches it with no last chunk, as a cut answer; a compressed one on a route with a credential of its own is refused; a body framed
  two ways, a `..` path or an upgrade is refused before the host is dialled; a box's `Expect: 100-continue` is met; a malformed or oversized head refused and logged;
  a route with no credential of its own still drops the box's; a box that stops reading an
  answer keeps nothing open past the session; a host that stops reading
  until after the session ends gets nothing of the request past that point, the credential included; V3 Studio's MCP
  path alone is reached; nothing after the session ends, or when the log can't be written (not
  even a connection); a request body still coming when the session ends goes no further; and a
  dial or a TLS handshake that completes after the session ends sends nothing, the credential
  included; a session that ends mid-handshake cuts it within a second, even from a host that
  sends a byte at a time, as one that ends mid-answer over TLS does, and one renewed
  mid-handshake lets it finish. A route over real TLS, to a host with a test certificate, gets the credential.
- `online`: with `LOOP_PROXY_ONLINE` or `LOOP_BOX_CI` set, the proxy on this machine's network
  and the image's git, npm and cargo configs: git clones from GitHub and gets a file at a named
  commit by the command the agents' briefs give, npm installs a package and cargo fetches a crate,
  each through its routes alone, and an https request is refused.
- `control`: over real Unix sockets, with a fake warden: a ticket opens one socket, mode 0660, and
  the allowlist holds through it; the same ticket again, a malformed one, an expired one or one
  for a repo no allowlist names opens nothing; a caller other than the agents' user is refused
  before the ticket is claimed; the log never holds the ticket; two boxes' sockets are two, each
  logged as its own ticket's run and step; a socket goes when its session ends, and the warden
  is told; when the process that asked for the socket (a stand-in for podman) is killed, a
  connection the box still holds is cut, its socket goes and the warden is told; and a proxy
  that starts again removes the sockets the stopped one left.
- `renewal`: a box's session with tokens that last seconds and a fake warden, over loopback TCP,
  a child process standing in for podman: real git (`ls-remote`) and gh (`gh api user`) work
  past the first token's end, through a stand-in GitHub that takes only a live token, and a
  model stream that runs across the renewals ends whole, reserved and settled once; a token
  renewed past is revoked only once the request that carried it is done; a refused renewal cuts
  a stream that was going and refuses what follows; the box's process ending cuts a connection
  its container holds, even while a renewal waits on a slow warden; no renewal passes the box's time limit; a warden that can't be asked
  leaves access only until the token's end; a restarted warden's refusal ends the session at the
  next renewal; and the warden is told each session's end, with its last token. No log line
  holds a token.
- `../tests/home.sh`, on CI's machine alone, as root: a dispatcher's home keeps a file while it's
  unmounted and mounted again, fills at its own size and takes none of the machine's disk; the folder
  beneath it is closed to the boxes' user; and two projects' homes are two disks, each removed alone.
- `tests/log-room.sh`, on CI's machine alone, as root: the proxy's unit doesn't start until its log
  has a filesystem of its own; then a program run as that unit fills the log, and the machine's own
  disk keeps its room; run again, the script changes nothing; and the unit mounts the log itself.

Tests that need something this machine lacks (podman, a Unix socket, ACLs, `sudo -n`) skip and
say so. Fork CI's Loop Box job runs them all with real rootless podman on GitHub's Ubuntu runner,
as the runner's user, and sets `LOOP_BOX_CI=1`, which makes a skip fail. That shows the box works
on a stock runner; the owner runs the tests on their own machine once after the setup. No test
can hang a run. Every test ends the run if it is still going after five minutes (a real box's,
its image's first pull included, after fifteen; the image test after 50), naming itself and
what its stand-ins were given; and a command a test starts through the bed is killed after four
minutes, with everything it started, and the test fails with what it printed. Building a role's
image may take twelve minutes and each look into it two.
