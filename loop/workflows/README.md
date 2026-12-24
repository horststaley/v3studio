# Loop workflows

V3 Studio workflows that take a Linear ticket labelled for the loop to a PR merged at the
head the warden gated.

- `ticket.ts` holds three workflows. `loop-ticket` is one run per ticket, keyed by the project
  and the ticket. `loop-intake` starts it when a ticket with the project's labels is opened.
  `loop-sweep` starts it on a timer for every open labelled ticket, so a missed intake still
  gets its run. A key keeps its run, ended or not, so neither one starts a second run for a
  ticket.
- `lib/` holds what the runs use. `schemas.ts` has what agents return, `keys.ts` has every
  store key and comment marker, `decide.ts` has the pure decisions, `warden.ts` talks to the
  warden's socket, `github.ts` talks to GitHub as the loop's App, `cards.ts` asks every
  question, `projects.ts` reads a project's entry and `briefs.ts` fills the role briefs.
  `proving.ts` has the proof steps, `proof.ts` what may go to Aristotle and how a proof reads,
  and `aristotle.ts` runs Aristotle's CLI.

## A ticket's run

1. It reads the project's entry and the ticket. A closed ticket is skipped.
2. A dispatch agent decides whether to build and plans the work. If it declines, the run
   says so on the ticket and stops.
3. The run asks the warden whether a permit lets `loop-ticket` run on the repo
   (`run_workflow`). If none does, the owner gets the pickup question: build, build always,
   or decline. "Build always" then asks the permit question, with the policy in a cedar block
   as its whole body. If no permit question can show the policy, the run says so on the
   ticket and builds.

   Once the ticket is picked up, the run moves it to the project's `started` state, if the entry
   names one. It moves the ticket only forward, in the order the tracker lists its states: one
   already in that state, the done state, a closed state, a state listed after it or one not
   listed at all stays where it is, and it never moves to a closed state. If the tracker still
   refuses after three retries, the step's result says why and the build goes on.

4. A builder agent builds in a worktree from the base, on the branch `loop/<key>-<digest>`, and
   opens the PR. The digest is of the whole ticket (tracker, host, scope and key), since two scopes
   of one project can share a key. A PR from any other branch, fork or base stops the run. A
   build run again takes over the branch its last try left, starting from what that try pushed;
   what it held that the new start lacks stays on `<branch>-kept`.
5. Each round waits for CI on the PR's head. A failure goes back to the builder. Then every
   reviewer reviews that exact head, each in its own agent step `review/<round>/<name>` on a
   different model. A verdict on any other head counts as asking for changes. Changes go back
   to the builder, which answers each finding, fixed or not a real problem, with why, and pushes
   nothing if it fixed nothing. Every later round's reviewers get the earlier rounds' findings
   and those answers, quoted, up to a size limit that keeps the newest rounds whole and says what
   it left out. An answer approves nothing: a reviewer who still disagrees asks for changes
   again, in a round that counts. A push during review starts a new round. When the rounds run out, the
   owner is asked whether to give it more rounds or stop.
6. When every reviewer approves the head of a project that proves, the run may have Aristotle
   prove part of it first ("Proving with Aristotle", below). Then the run asks the warden to
   gate that PR at that head. Whenever the gate or the merge says no, the run reads the PR again. A new head starts
   a new round, and a changed base stops the run. Otherwise, after a refused gate, the owner
   gets the merge question `Merge <owner/repo#n> into <base> at <head>` once for that head,
   then the run gates again. After a refused merge, the owner decides whether to gate again,
   unless GitHub is still waiting for checks on the head (step 7).
7. After an allowed gate, the merge step checks that the PR is still open at that head on that
   base, that the owner holds nothing on it, and that the head's newest `loop/gate` status is
   from the warden's App, names this PR, this base and this run, and carries this gate's
   record. It reads the holds and the PR once more, then merges with GitHub's `sha` set to
   that head. A conflict with the base goes back to the builder. Anything else gates again, or
   asks the owner.

   A PR still a draft leaves draft only then, after every one of those checks, as the loop's
   App, with GraphQL's `markPullRequestReadyForReview` (GitHub's REST API can't do it). The
   step then reads the holds and the PR again before the merge: a new head, a changed base or
   a hold still stops it, and the PR stays out of draft. A step run again after a crash finds the
   PR ready already and goes on. If GitHub won't take it out of draft, the owner is asked whether
   to gate again, with GitHub's reason and what to do about it. If GitHub refuses the merge
   naming a required check, or while checks run on a head the step just took out of draft, the
   run waits for CI on that head once, then gates again. Checks that fail go back to the builder
   in that round, and checks still running after the wait go to the owner with GitHub's reason. The
   builder never marks its PR ready.

8. The ticket moves to the project's done state. When the run ends, however it ends, its
   boxes are cleaned and the worktrees the server made for its agents are removed.

The workflow never sets or clears a hold. Holds belong to the owner.

GitHub's merge call names the head but not the base. The run reads the base just before the
merge, but a retarget in the moment between the two can still land the head elsewhere. A
required `loop/gate` check won't stop that, because the status belongs to the commit, not the
branch. Only branch rules close the gap: the owner sets them as the warden's README says ("The
rules the owner sets on GitHub"), and the warden's gate holds on a base whose rulesets don't
require `loop/gate` from its App.

## Proving with Aristotle

Aristotle, Harmonic's proof checker, proves or refutes stated properties of C, C++, Rust and
Verilog code. A project that turns it on gets these steps, under `proof/<round>/`, each time every
reviewer approves a head:

1. If the PR changes no C, C++, Rust or Verilog file, nothing more happens. Otherwise the
   builder's model, with a reviewer's read-only rights, says whether part of the change is worth
   proving: which files, which unchanged files go with them, which properties, and why. Many
   changes have none, and then nothing is asked.
2. The run checks what would go, and refuses by name, before anything is sent: a path outside the
   repo, a file of another kind than C, C++, Rust or Verilog sources and headers and the build
   files they need, a name shaped like a credential's (`.env`, `*.pem`, `id_rsa`, `.ssh/` and the
   like), text shaped like a secret (private keys, GitHub, Anthropic, OpenAI, AWS, Slack, Google,
   Stripe and Aristotle keys, JSON web tokens), and more than 50 files or 5 MB. The prompt and
   every answer get the same scan. A refusal names the file and the kind, never the text, and the
   run goes on to the gate without a proof.
3. The owner is asked "Prove it" or "Skip". The question names the files, says it uses
   Aristotle's credits, and says whether the proof continues the last proof's project or starts a
   new one, and why. Nothing is sent before the yes, and a Skip holds for the rest of the run.
4. The run fetches each file from GitHub at exactly the reviewed head, and Aristotle's CLI uploads
   that folder alone, once its dry run lists exactly those files. The run's first proof makes a
   project named after the run. A later one continues the last proof's project, which usually
   costs less, but only when that proof ended with its files confirmed there and this proof still
   sends every one of them: Aristotle never deletes a project's file, so a file removed or renamed
   since would stay. Otherwise it starts a new project: after a proof that may still be running,
   that ran without its files, or whose send the run can't account for.
5. A proof counts as one of the reviewed head only once Aristotle surely has its files: it says it
   applied every one, or, where it doesn't say (a conversation project), `aristotle download`
   reads each back as it was sent. When Aristotle took the prompt without the files, as an older
   server does, or they don't read back, the run doesn't watch it: the PR and the merge question
   say plainly that Aristotle may have run on the project's older files, which may have used
   credits, and that it's no proof of this head. Another proof takes the owner's yes again.
6. The run watches the task. Aristotle's questions go to the builder's model, which answers from
   the ticket, or leaves a design decision the ticket doesn't settle to the owner, with its
   recommendation. Aristotle waits 15 minutes for an answer, then goes on without it.
7. Once `prove.wait` has passed without a result, the owner is asked whether to wait on or go on
   without it. Going on leaves the proof running on Aristotle: the loop never stops or continues
   an Aristotle run by itself, nor resumes one that ran out of credits.
8. The result goes on the PR: what was proved, refuted and left unresolved, by name, with
   Aristotle's summary and its assumptions. A refuted property goes back to the builder as a point
   from Aristotle, like a reviewer's; its fix is reviewed and offered again, which asks the owner
   again. Then the run gates. The merge question, when the gate asks it, says how the proof
   ended. A proof is no merge requirement: the gate doesn't read it.

Every call is a step. A restart runs the watch it was in again, which only reads. The start notes
that it is sending before it sends, and a start run again, or one whose reply was lost, looks for
it rather than sending a second: a new project by its name, or a continued project's task that
`aristotle tasks` didn't list before the send, which it lists once Aristotle has taken the prompt.
It looks three times, two minutes apart, as a new project can take minutes to show. Where neither
shows, as for a conversation project, whose one task keeps its id, the owner decides whether to
send it again, to a new project.

Only a real run can confirm what the fake CLI the tests use takes from Aristotle's CLI reference:
the dry run's paths, a conversation project's `files_applied` and task id, `aristotle tasks`
listing a taken prompt, `download --artifact` reading back a sent file unchanged, the JSON of an
ended or broken-off wait, and that a conversation project's first watch after a continue doesn't
still show the last run's result.

A run proves only if its project proved when the run started, as the run keeps its project's
entry from its first step. Runs started before a project turned proving on, or before these steps
existed, go on without them.

To set it up for a project:

1. Install Aristotle's CLI on the server's machine, outside every box:
   `uv tool install "aristotlelib>=3"`.
2. Make an Aristotle key for the loop on Aristotle's API keys page, and store it with the CLI's
   own login, in a folder of its own that only you can read:

   ```sh
   install -d -m 700 ~/.config/loop/aristotle
   printf '%s\n' "$KEY" | XDG_CONFIG_HOME=~/.config/loop/aristotle aristotle login
   ```

   The settings name that folder, never the key. The run gives the CLI the folder as its
   `XDG_CONFIG_HOME` and an environment with nothing else of the server's, its proxy settings
   among them, so the CLI alone reads the key. No box mounts the folder.

3. Name the CLI and the folder at the top of `projects.json`, and give the project a `prove`
   entry: `wait`, how long the run waits for a result before it asks, and `watch`, how long one
   watch lasts (20 minutes unless set). Without `prove`, a project proves nothing.

   ```json
   {
     "aristotle": {
       "cli": "/home/OWNER/.local/bin/aristotle",
       "config": "/home/OWNER/.config/loop/aristotle"
     },
     "projects": { "example": { "prove": { "wait": "6 hours" } } }
   }
   ```

4. Touch `ticket.ts` so the server reads the settings again.

## Setting it up

V3 Studio loads every top-level `.ts` file in the folder it watches. Point the server's
workflows folder at this folder, or copy `ticket.ts` and `lib/` into it.

Settings live in `projects.json` next to `ticket.ts`, or in the file `LOOP_PROJECTS` names.
`projects.example.json` shows every field but proving's, which is off unless a project asks for it
(see "Proving with Aristotle"). Copy it and fill it in. Keep the real file, the
briefs and any allowlists off GitHub: `.gitignore` already leaves out `projects.json` and
`briefs/`.

- `warden.path` is the warden's socket. `github.app` is the loop's own App: its client id,
  its private key's file and its installation. Each call mints a token for that one repo.
- `github.gate_app` is the login the warden's App posts `loop/gate` statuses as.
- Each project names its V3 Studio project id, `repo`, `base`, the ticket `labels`, the
  `done` state, an optional `started` state (unset, the run moves nothing at pickup), its
  `briefs` folder (`dispatch.md`, `builder.md`, `reviewer.md`, see
  `briefs.example/`), the models, two or more `reviewers` with distinct names and models,
  `rounds`, `merge_method`, `timeouts` and CI polling.
- `environment` runs the project's agents on a linked machine. Work sent back always starts
  a new builder thread on the PR's branch. The cleanup can't reach that machine, so the run
  keeps its record of worktrees, in the store under `loop/server-worktrees/<run>/`. Its
  cleanup never reads `loop/worktrees/<run>/`, where earlier runs kept paths their agents named.
- `checkout` and `worktrees` let the cleanup remove the agents' worktrees. It removes the
  worktree the server made for each agent's thread, as the server names it (never a path an
  agent names, which could be another run's or the owner's), and any worktree on the run's
  branch. It removes only worktrees of that checkout directly inside that folder. If a
  dispatch, fix or review step fails, the run keeps no record of its worktree, so that worktree
  stays until someone removes it by hand. `boxes` is the box command. The cleanup runs
  `<boxes> clean <run>`.
- A ticket belongs to the first entry whose project and labels it has. Intake and the sweep
  both pick that entry. Each repo has one entry, as the warden's gate config has one
  for each repo.

On the warden's side, the gate's reviewers must be the names in `reviewers`, and its
principal for this workflow is `Loop::Agent::"loop-ticket"`.

Triggers come from the settings when the file loads. After editing `projects.json`, touch
`ticket.ts` so the server loads it again.

## Not yet

- Boxed steps need the owner's one-time setup (`loop/boxes/README.md`, "Setup"). The agent
  steps pass their role (`builder`, `reviewer`, `dispatch`) and the server decides what runs
  them. A boxed step works in a checkout of its own, so its work reaches the run only by push.

## Tests

`vp run test` from this folder runs the unit tests (briefs, decisions, a fix step's outcome, question bodies, the
GitHub client) and the end-to-end runs. The end-to-end runs use the server's own loader and
engine on a throwaway database, with stub agents and stand-ins for GitHub, the warden and
the tracker. They cover a clean merge, a CI failure fixed, review changes, the builder's
answers reaching the next round (and with nothing pushed), a push during review, rounds running out, a refused gate, the merge question, a draft taken out of draft
(and the checks that starts, and GitHub refusing it), the owner's hold, a gate
status for another PR on the same commit, the pickup and permit questions, the move to the
started state (and when it moves nothing), a run in flight when that step lands or when builders
began to answer, a linked machine,
a PR from the wrong branch, the sweep starting a ticket once (also under two fitting entries,
and past a ticket the engine won't start again), and the cleanup against a real git checkout. The tests reach the warden
over loopback TCP, because some sandboxes refuse Unix sockets. Real runs use the socket.

The proof tests run a fake of Aristotle's CLI, never the real one, which behaves as its reference
describes, conversation projects included: nothing worth proving, a PR with no code Aristotle
takes, a skip, a proof, a refuted property fixed and proved again in the same project, a new
project when a file is gone, a continue into a conversation project whose reply was lost, one
taken without its files, a lost one the run can't find, a question the builder answers, one the
owner answers, the wait running out and waited on, a restart while the run waits, a start whose
reply was lost, files refused by name or size, and a run in flight when the proof steps land.
`aristotle.test.ts` reads the CLI's other replies: a result it couldn't read, a lost or refused
answer, and a file read back.
