# Security review of the loop on workflows

A review of the loop's code on `horststaley/workflows-loop` before it merges into `main`, as the
owner asked (GEN-107).

## Scope

The branch at `7195e99a87ee91cc5a71d86072a2fd7ea56479c6`, everything that acts for the owner or
holds a credential:

- the warden (`loop/warden`): policy, the merge gate, permits, holds, and tokens by role;
- the box launcher and each box's checkout (`loop/boxes`);
- the agent image and the egress proxy (`loop/boxes/image`, `loop/boxes/proxy`);
- the ticket workflow (`loop/workflows`);
- the server changes that pass roles, answers and step lists to them (`apps/server/src/workflows`,
  `apps/server/src/mcp`, and the orchestration and contract changes they rest on).

## How it was reviewed

Three independent reviewers, each on a different model, read the whole scope at that commit, each
told to find a way for a box, an agent, a ticket's text or a forged answer to act beyond what the
owner allowed: merge a head the gate didn't pass, reach a host no route names, keep or widen a
token, run code as the owner, change a hold, or read another box's work. Each reported every
finding with a code path or a reproduction. A list of known limits and earlier findings, kept
private, was checked item by item. The Rust suites were run at that commit.

## Found and fixed

- An agent could have the run's cleanup remove a worktree that wasn't the run's. The cleanup now
  removes only the worktrees the server made for the run's own agent steps.
- The proxy took a route that passes the box's GitHub token to any host. It now refuses that
  setting for any host but GitHub's.
- A workflow step's role listed the tools it couldn't call, so a builder kept every other V3
  Studio tool, among them some that act with the server's own sign-ins, run on its machine, or
  start threads outside the box. A role now lists the tools it may call, and every other tool,
  a new one included, is refused. A builder's delegated tasks run on its own provider instance,
  and a role reads only its own run's threads, on this machine. A role's session gets none of the
  owner's own MCP servers, and V3 Studio's relay to them refuses its credential.
- The merge gate passed a head even when no rule on the base made a merge wait for it. It now
  holds unless a ruleset on the base requires `loop/gate` from the warden's GitHub App.

## Second pass

The branch grew after the first pass, so the owner's dispatcher asked for a second one. It covers
the branch up to `65dd112200454a60ba675017ad066d0a5688a8e9`: the same scope, with what had joined it
(among others, tickets started by hand and by a project's dispatcher, settings changed in the app, proofs by
Aristotle, experiments, pictures, spending, steps on linked machines, and the merge of `main`).

Two reviewers, DeepSeek V4.1 and Kimi K3.1, which wrote none of the code, each read the whole scope
at `492e50063d1f5c5fbc497240d9989553645b37e0`, in four parts, with the first pass's question. Every
finding was checked again against the code before it counted. They then read what merged meanwhile,
a dispatcher's thread (#120) and finished proofs (#121), at
`14cca03ed87c8c30cec82a73ff3f494f94797958`. Each fix below is a pull request that both of them
reviewed until neither found anything more in it. The first commit that holds them all is
`65dd112200`, named above. The Rust and workflow suites, and the server's workflow and tool tests,
were run on it.

What the code does since:

- A run goes ahead on the owner's Yes to a ticket's text only with that text: what it read at its
  start and what the ticket says when the run would ask must both be it. Otherwise the run asks,
  unless the owner's standing permit covers the project's tickets (#122).
- The merge gate's answer counts for one try of the merge step. A later try, or a resumed run,
  asks the gate again, unless the pull request turns out to be merged already (#122).
- A question's card shows an agent's words as they were written, on the web and on the phone, and
  spells out the characters that wouldn't show (#123).
- An address to upload a picture to, given while a step runs, stops working when the step ends,
  and the picture tools answer only a step whose run is on this machine (#124).
- The egress proxy's log has a filesystem of its own, of a fixed size. When it's full, boxes stall
  until the owner makes room, rather than run unrecorded (#125).
- A dispatcher's advice takes no character that hides or reorders text, and the web names each question's project.
  A proof that keeps asking still brings up the question whether to wait on, an answer goes only
  to a proof known to be under way, and the merge question says how many questions got no answer
  (#126).

Not tested, only read in the code:

- a live link between two machines;
- GitHub's own behaviour, such as how it enforces its rulesets;
- the phone app on a screen: the rule for its cards' text has tests, but no one looked at it.

Nothing was tried against the running server.

## Known limits, with the owner's OK

- The gate's check holds only while GitHub enforces it, and the owner sets that rule on GitHub
  (`loop/warden/README.md`, "The rules the owner sets on GitHub"): on every protected branch,
  only the loop's GitHub App and the owner update it, never the warden's; on the project's base,
  `loop/gate` is required from the warden's App, in a ruleset the loop's App can't bypass; and
  the loop's App bypasses the first rule on the project's base alone.

- Anything running as the owner on V3 Studio's machine can sign in a new client, whose answers
  record a session like the owner's own devices. The warden trusts only sessions the owner lists
  by hand, and never adds one itself.
- The warden's daily spending limits are asked before each model request, which reserves the
  most a request on its route may cost and is charged its answer's usage after (GEN-108,
  `loop/boxes/README.md`, "Model routes and spending"). A request that costs more than its route
  reserves is still charged in full, so a project's day can pass its floor by the difference.
- A pairing the owner makes with fewer permissions still counts as the owner's app for proposals,
  instructions and the loop's settings. The warden's own list of confirmed sessions is apart from
  that, and the owner adds to it by hand.
- When the owner hands a step's thread to another machine, the thread goes on there as an
  ordinary one, without its step's role.

## Setting a project up (GEN-270)

Written with the change; no pass above covers it. `loop-project-proposal` and `loop-project-setup`
(`loop/workflows/README.md`, "Setting up a project") add a way for the workflows to change what is set on
the server and on GitHub.

- **Trusted:** your Yes, on a card whose text is exactly the settings, from a session the warden's config
  lists. The warden reads it, not the workflow, and root's part comes before any other change.
- **Not trusted:** the repository's text, a model's answer and what a run is started with. A model reads the
  text with no tools, in an empty folder, and can only fill in choices: each is checked against a list or
  against what a card can show, and the card shows all of them. No name or text of the repository is in a
  command's words, a path or an address. Files are asked for by GitHub's hash of them.
- **Not counted:** the call to that model is in no project's daily limit, as it may come before there is a
  project to count it for. One proposal makes one call of at most 100,000 characters, tried twice at most, of
  3 minutes each (`WITHOUT_TOOLS` in `apps/server/src/workflows/WorkflowProjects.ts`). A setup makes none. An app you signed in to, or a workflow, can start proposals as it can start any
  workflow.
- **As the server's user:** the loop's own list of projects, its briefs, the branch rules and the first
  ticket are written with V3 Studio's own sign-ins, after the warden read the Yes. Anything that runs as that
  user could do the same without a card, as before.
- **Packages for a project's workspace (GEN-271):** trusted are Ubuntu's signed archive and your Yes, on a
  card that names each package. The build runs as the boxes' user in a container, and takes only names, each
  checked again before it is a word of apt's. Its first stage has a network that isn't limited to Ubuntu's
  archive, and runs apt alone. The packages' scripts run in the second, without one. The proposal's reasons
  and names come from a repository's text and a model, and only suggest.
- **Where its tickets live (GEN-284):** a list to move to, and the one left, are on the card. The server binds
  the project itself, only for a running setup whose card you said Yes to, and to the list on that card.
- A project's agents could change a branch other than its base, such as the default one, until you add a
  rule for it. The proposal says so when the base isn't the default branch.

## One command as root (GEN-278)

Written with the change; no pass above covers it. `loop-root-command` and `v3studio-root`
(`loop/update/README.md`, "v3studio-root") let an agent's command run as root on your Yes.

- **Trusted:** your Yes on a card that shows the command and its scripts whole, from a session the warden's
  config lists, and you as its reader.
- **Signed:** V3 Studio keeps your answers as the server's own user, and a thread outside a box runs as it, so it
  could make up a Yes. The warden takes one only with your phone's signature (next section). The setup always
  installs `v3studio-root`, and with no phone added it runs nothing.
- **Not trusted:** the agent that asks, the run's input, and the caller of the command, which gives a run's id
  alone. The agent's words on the card are marked as its own.
- **On purpose:** no list of allowed commands and no sandbox round one. The Yes is the decision.

## Agents use a stored login (GEN-280)

Written with the change; no pass above covers it. The store of logins (`loop/vault/README.md`) now gives a
password, key or code out, for a use the owner's phone signed a Yes to.

- **Trusted:** the owner's phone, the warden, the store, V3 Studio's server and its browser, and the site.
- **Not trusted:** the agent that asks, its words, the page, and any program that only reaches the store's socket.
- **Kept from the agent:** the values. They go from the store through the server into a page of a site saved
  with the login, checked in the same call that types. What was typed is hidden in what the agent reads, also
  where the page shows it sign by sign, and until the next page its scripts, recordings, drags, right clicks and
  keys pressed together, as for copying, are refused there, and tabs that can reach that page wait. Nothing is
  typed while an agent still does something in one of these tabs, such as a snapshot, or records one. The
  browser pastes nothing on a middle click, since on Linux that would be whatever text was last selected on any
  page.
- **Known limits:** an agent outside a box runs as V3 Studio's user and could put itself in the server's place,
  to get one login while a Yes to it holds. A script it ran on the same site earlier may have left something a
  later sign-in page uses. A site can write a password into its address or its storage, copy it to the clipboard
  from a button of its own, show it on a page after the sign-in, log it in another form, such as base64, draw it
  other than as text, such as on a canvas, or show a part of it alone or inside other words. Whether a thread
  ended since a Yes goes by the server's clock: if that is set back while the store is down, and the thread ends
  and is opened again before the store is back, the Yes still holds until its own time is over. Once signed in,
  the agent can do what the account can.
- **With the owner's OK:** a key saved in an MCP server's settings can be read by a chat agent from then on, and the
  card says so. It goes only to an `https` address on a site saved with that login.

## A Yes signed by the owner's phone (GEN-281)

Written with the change; no pass above covers it. A Yes to a command as root or to a login needs a signature
that only the owner's phone can make. The rules are in `loop/warden/README.md`, "Signed answers".

- **Trusted:** the phone, its system and our app on it; root on the server, who adds and removes phones.
- **Not trusted:** V3 Studio and everything that runs as its user. It passes the question, the answer and the
  phone's public key on, and can change none of them unseen: the phone signs what it showed, the warden checks
  that against what it read itself, and a key is added by a code worked out from the key.
- **What is shown is what is signed.** The phone draws such a question from the same texts that it signs, with
  no Markdown, links or folding, and signs nothing that holds signs it could show as others. It freezes the
  question as first shown.
- **The key** is made in the phone's security chip and signs only after Face ID, a fingerprint or the passcode,
  each time. The simulator's stand-in, an ordinary key and an alert, is compiled for the simulator alone.
- **Not stopped:** someone with the phone and its passcode; a V3 Studio that holds a signed Yes back and passes
  it on within the hour, in the same live run (the phone signs its time, and an older Yes is refused); two servers with one host name.
