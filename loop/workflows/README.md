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
6. When every reviewer approves the head, the run asks the warden to gate that PR at that
   head. Whenever the gate or the merge says no, the run reads the PR again. A new head starts
   a new round, and a changed base stops the run. Otherwise, after a refused gate, the owner
   gets the merge question `Merge <owner/repo#n> into <base> at <head>` once for that head,
   then the run gates again. After a refused merge, the owner decides whether to gate again,
   unless GitHub is still waiting for checks on the head (step 7).

   A project that names its screens (`pictures`) checks the head first, in the step
   `pictures/<round>`: when the PR changes a phone app's path, or a screen's path and the run
   has no pictures or no reviewer of the round whose model reads images (`sees_images`) was shown
   them, the owner gets the merge question before the gate, with that line in its title. The
   step says of each reviewer whether it looked. The merge question shows the run's pictures, each
   marked when taken at a commit other than the head.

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

## Setting it up

V3 Studio loads every top-level `.ts` file in the folder it watches. Point the server's
workflows folder at this folder, or copy `ticket.ts` and `lib/` into it.

Settings live in `projects.json` next to `ticket.ts`, or in the file `LOOP_PROJECTS` names.
`projects.example.json` shows every field. Copy it and fill it in. Keep the real file, the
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
- `pictures` names the project's screens as globs: `paths` for those a loop box's browser can
  show, and `phone` for a phone app's, which no box can run. A reviewer's `sees_images` says its
  model reads images; unset is no. Without `pictures`, no change needs pictures. The builder's
  and reviewers' briefs name the screens, and say to take and look at pictures.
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
