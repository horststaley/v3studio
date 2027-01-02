# Loop workflows

V3 Studio workflows that take a Linear ticket labelled for the loop to a PR merged at the
head the warden gated.

- `ticket.ts` holds three workflows. `loop-ticket` is one run per ticket, keyed by the project
  and the ticket. `loop-intake` starts it when a ticket with the project's labels is opened.
  `loop-sweep` starts it on a timer for every open labelled ticket, so a missed intake still
  gets its run. A key keeps its run, ended or not, so neither one starts a second run for a
  ticket. Only a project's dispatcher starts one again, on your new Yes (see "A project's
  dispatcher").
- `lib/` holds what the runs use. `schemas.ts` has what agents return, `keys.ts` has every
  store key and comment marker, `decide.ts` has the pure decisions, `warden.ts` talks to the
  warden's socket, `github.ts` talks to GitHub as the loop's App, `cards.ts` asks every
  question, `projects.ts` reads a project's entry and `briefs.ts` fills the role briefs.
  `proving.ts` has the proof steps, `proof.ts` what may go to Aristotle and how a proof reads,
  and `aristotle.ts` runs Aristotle's CLI. `nights.ts` has the two workflows that read Aristotle's nightly
  reviews, `night.ts` what they decide, and `nightFile.ts` all they take from the nightly workflow file.
- `lib/experiment.ts` holds `archimedes-experiment`, which `ticket.ts` registers beside its own,
  as it declares the settings the experiment reads. `archimedes.ts` runs Archimedes' programs and
  reads their files. `lib/paidExperiment.ts` holds `paid-experiment` and its two small helpers, and
  `paidProgram.ts` runs a project's own program for them (see "A project's paid experiment").
- `lib/projectProposal.ts` and `lib/projectSetup.ts` hold `loop-project-proposal` and
  `loop-project-setup` (see "Setting up a project"). `projectFacts.ts` reads what is so,
  `projectRules.ts` decides from it with no call to the world, `projectCard.ts` has the card's one text,
  `projectPrograms.ts` runs `gh`, `git` and root's command, and `projectGitHub.ts` and
  `projectFiles.ts` make the changes. `projectPackages.ts` reads Ubuntu's list of packages, searches it
  and suggests some for a project's workspace, and `projectRebuild.ts` holds `loop-workspace-rebuild`,
  which builds those workspaces again when their standard one changed.
- `lib/rootCommand.ts` holds `loop-root-command` (see "A command as root"). `rootCard.ts` has its card's one
  text and limits, and `rootProgram.ts` runs root's command.
- `lib/loginUse.ts` holds `loop-login` (see "The use of a login"), and `loginCard.ts` its card's one text and
  limits.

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
5. Each round reviews the PR's head while its CI runs ("Reviews beside the tests", below), and a
   head passes only once every check passed and every reviewer approved that exact head. A failure
   goes back to the builder, with the end of each failed job's log ("What a failed job printed",
   below), and so does a conflict with the base, which GitHub runs no CI for. A label `loop-check:NAME` on the PR asks a
   machine of the owner's for a check (`loop/checks`), and CI isn't done until that has its status.
   A check that says to add its label counts as failed while the PR lacks it, so the builder adds it.
   A project's `pictures.check` is waited for on every PR ("The pictures of a check", below).
   The reviewers review the head one after another, each in its own agent step `review/<round>/reviewer-<n>` on a different
   model: the first one alone, and the next only once the one before found nothing, so a finding
   ends the round there. A project can have them all at once instead ("Reviewers" under "More"), as
   every run from before there was a choice does. A verdict on any
   other head counts as asking for changes. Changes go back to the builder, which answers each
   finding, fixed, not a real problem or not its to settle, with why, and pushes nothing if it fixed nothing. Every
   later round's reviewers get the earlier rounds' findings and those answers, quoted, up to a size
   limit that keeps the newest rounds whole and says what it left out. An answer approves nothing:
   a reviewer who still disagrees asks for changes again, in a round that counts. A push during
   review starts a new round. When the rounds run out, the owner is asked whether to give it more
   rounds or stop. From round 5 on, a round whose reviews leave the last three reviewed rounds'
   points not each fewer than the round's before asks the owner sooner (`unsettled/<round>`), at
   most once in five rounds. Both questions offer to go on, to go on with an instruction, or to
   stop. An instruction counts only from an app the owner signed in to, and the builder, its proof
   steps and every reviewer get it in every later round, quoted as the owner's own words. A
   dispatcher's advice under either question has a button that sends it as that instruction,
   exactly as the card shows it; until the owner presses it, it is only advice. An
   approval may name small points: it stays an approval, and they go to the round's page, in
   full onto the merge question, and to the PR description's own "Known limits from review" section.
   A project with last checks has them run now, once every reviewer approved the head and its tests
   passed ("The last checks", below).
6. When every reviewer approves the head of a project that proves, the run may have Aristotle
   prove part of it first, and a ticket can ask for a check before the build ("Proving with
   Aristotle", below). Then the run asks the warden to
   gate that PR at that head. Whenever the gate or the merge says no, the run reads the PR again. A new head starts
   a new round, and a changed base stops the run. Otherwise, after a refused gate, the owner
   gets the merge question `Merge <owner/repo#n> into <base> at <head>` once for that head,
   then the run gates again. When the warden then says that all that stops it is that the answer came
   from a device that isn't on its list, the run asks the same question again, as `merge/<head>/2` and
   on, naming that device; a Merge from a listed one counts (`loop/warden/README.md`, "Adding a
   device"). After any other refusal, or one from a warden from before it said so, and after a refused
   merge, the owner decides whether to gate again, unless GitHub is still waiting for checks on the
   head (step 7).

   A project that names its screens (`pictures`) checks the head first, in the step
   `pictures/<round>`: when the PR changes a phone app's path, or a screen's path and the run
   has no pictures or no reviewer of the round that looks at pictures (a switch each reviewer
   has in the app) was shown them, the owner gets the merge question before the gate, with that line in its
   title. With `pictures.check`, the line for a phone app's path says what that check has of the head
   instead. The step says of each reviewer whether it looked. Seeing only
   the check's pictures doesn't count as seeing the screens. The merge question shows the run's
   pictures, each marked when taken at a commit other than the head.

   The question is titled with the ticket's own title, and says in plain words what the merge
   changes and what isn't certain. The builder writes that between two marks at the top of the PR
   description (`lib/summary.ts`), and corrects it when a fix changes what it says. The run reads it
   with the checks, just before the round's reviews (`ci/<round>`), and keeps it there. Each
   reviewer gets that text and checks it against the change in the round it does anyway: a wrong or
   missing claim is a finding. The card shows the same text, whatever somebody writes in the
   description meanwhile, and an edit of the description alone starts no round. When a finding is
   about the summary alone, the builder corrects the description and pushes nothing, and both
   reviewers review the same head in the next round. That costs their two reviews, and no build or
   new run of the tests. The one that objected isn't enough: the card says that the reviewers
   checked the text, the other one never saw the corrected one, and the gate counts only a round
   that each of them approved. It is shown as plain text on one line for each part, cut at a fixed
   length and marked as the builder's. The reviewers' small points are folded under a line with
   their number. Without a readable summary the card says so and asks all the same. All of this is
   in the question's `data.change`; the warden reads none of it.

   The merge question has three answers: Merge, Hold, which stops the run, and "Send it back",
   which needs a reason and counts only from an app the owner signed in to; from anywhere else it
   stops the run. The reason goes to the builder as written, and every later agent gets it like the
   instructions of step 5. The round after it is one more than the settings give, and goes through
   CI, every reviewer, any proof and the gate like any other, up to a merge question of its own,
   which is asked also when a permit lets the merge through. A head the owner sent back is never
   reviewed, gated or merged again: the warden refuses it too, since the newest answer about that
   head isn't Merge. Nor is a head they were asked about before it, also after a Merge. If the
   builder pushes nothing, or goes back to one of these, the owner is asked whether to try again
   (`unchanged/<round>`). A dispatcher's advice under the merge question has a button that sends
   the PR back with that advice as the reason, and under `unchanged/<round>` one that goes on with
   it as the owner's instruction, each exactly as the card shows it.

   A clean round doesn't get this far while a message of the project's dispatcher waits that must
   be fixed before the merge (`messages/<round>`, `messages/<round>/merge`): the builder gets it in
   a fix step, and the next round counts to the settings' number like any other.

   Nor does a version whose reviews used an old text of the ticket ("A ticket changed while it is
   built", below): it goes to one more round, over the settings' number.

7. After an allowed gate, the merge step checks that the PR is still open at that head on that
   base, that the owner holds nothing on it, and that the head's newest `loop/gate` status is
   from the warden's App, names this PR, this base and this run, and carries this gate's
   record. An allowed gate counts for the merge step's first try alone: tried again after a
   failure, or resumed, the step asks the gate again and merges only on that answer, unless it
   finds its own merge already done, which it reports. It reads the holds and the PR once more,
   then merges with GitHub's `sha` set to that head. A conflict with the base goes back to the
   builder. Anything else gates again, or asks the owner.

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

### Reviews beside the tests

A round starts its first review once GitHub says that the head doesn't conflict with the base, or
all of them where the project has them at once. It waits for that word as long as for the tests, but
only about a minute on a head whose tests have passed: GitHub's answer is in by then, or the run
goes on without it, and the merge still refuses a conflict. A head that conflicts, or whose tests
have all ended by then with one that failed, gets no review and goes back at once. Where one failed
and others still run, the first review starts, so that the builder gets all of it in one fix. The
reviewer is told that the tests still run, which is never a finding, and what failed so far, to name
only what in the change causes it.

- A finding goes to the builder at once. Tests that have failed by then go in the same fix step: the
  findings and the names of the failed checks whole, and the logs in the room that those leave of
  60,000 characters. It says how many logs it had no room for.
- Tests that fail during a review let it end, and no other reviewer starts on that head. Where others
  still run, the run waits for them, and if a rerun turned the failed ones green by then, the next
  reviewer starts. Once all ended and one failed, the head goes back.
- Once every reviewer approved, the run only waits for the tests, and holds no agent or box.
- Another push drops the head: no further look at its checks, no further reviewer, no approval kept.

The run decides only from CI as it reads it itself in `ci/<round>/<n>`: after each review
(`roundStands`), and again before the merge question and each time before the gate, since a proof
takes hours and a card can stay open for days. So a restart takes the same steps whichever
side ended first. `ci/<round>/beside/<n>` shows the tests on the run's page while a review runs,
and nothing is decided from it. A run that began before this, told by `beside` missing in its stored
`ticket` step, waits for CI before it reviews to its end, and has neither of the next two parts.

**Late rounds.** From round 4 on (`late_round`, "Small points stop holding it from round"), a
reviewer asks for changes only for a fault the last fix brought in or left, for a wrong result, a
crash, a loss of data or a security or money fault that the ticket's own use can reach, or for
something the ticket asks for that is missing. It approves with the rest and names it, as small
points are named in any round. It never passes a fault in money, keys, logins or data off as small.
A false claim in the builder's summary, or a change that a person would notice and it leaves out,
holds the merge in every round, as the owner decides by that text; how it is worded doesn't. A
reviewer that asks for changes lists the small points apart, in `small`: the builder isn't asked to
fix them, they don't count as points of the round, and the next reviewers get them to name again
with their approval. One that asks for changes and lists only small points holds the merge with
those. Where a project's own brief for reviewers asks for more, this rule wins from that round on: a
brief speaks to every round alike, and the rule is what ends a ticket whose rounds go on over small
points. A project that wants its brief to hold for longer raises the number. The owner's
instructions in a run come before both.

**What the builder can't settle.** A builder may answer that nothing it can do from its box settles
a finding, such as a look at a real phone. The owner is asked once (`blocked/<round>`), with what
was asked for and why the builder can't: go on without it, go on with an instruction, or stop.
Every later reviewer gets the answer as the owner's word and doesn't raise the point again. An
instruction from no signed-in app counts for nothing, so it settles nothing either.

**The pictures of a check.** A walk of the owner's phones can take hours, so a project's
`pictures.check` mostly ends after the reviews. Once every check of the head passed, the step
`pictures/<round>/check` brings up to 24 of its pictures that differ from the base's, each with the
base's beside it, from the page that its status links to, if that page is of this head. They replace
those of an earlier head. A review that begins after that has them in its brief, if its reviewer looks at
pictures. Where none did, the first reviewer that looks at pictures gets one more step once all
approved, `pictures/<round>/check/<reviewer>`: it looks at those pictures alone, on the same head,
before a proof, the merge question or the gate. It says in `saw` what it saw, and what it asks to
change goes to the builder like any finding. The warden doesn't count that step as a review. The merge
question shows the pictures and links to the page. If the page can't be read, the step says why and
the run goes on.

### The last checks

Some checks are too slow or costly to run on every version: a build for a phone, a run on hardware. A
project can name them as its last checks: one label that starts them on GitHub, and the one check
that reports them ("Label for the last checks" and "Check that reports the last checks", under "More";
`last_checks` in `projects.json`, read only when the project comes into the app). With neither, nothing changes.

Once every reviewer approved a head, its other checks passed and any proof is done, the run puts the
label on the PR (`last/<round>/label`) and looks for that check on that head (`last/<round>/<look>`).
The merge question comes only after it passed, and says so. A check can run again while a card is open, so the
run looks at it anew before each merge question and each gate, and the merge step reads it once more right
before it merges, whether or not GitHub requires it. The page shows all of it as one step, "Last checks".

- **Only the run's own version counts.** A check on an older head is never read, and a label that is on already
  is taken off first, as GitHub starts nothing for one put on again. Only a check that passed on this very
  head is taken as it is, whoever's label started it, if every other of that name there passed too. A restart finds the label step's own by a note in the
  store (`loop/last-checks/<run>/`), and leaves it on.
- **A failure** goes to the builder with the failed jobs' logs, like any other. Every fix step of such a
  project takes the label off first (`<step>/label`), so the builder's push doesn't start the checks. The
  new head gets its reviews, its tests, and then the label again.
- **A cancel before the jobs did anything** is nobody's fault, as when a runner is lost or the queue is
  cleared. The run says that they have to be started again, with "Re-run failed jobs" on GitHub, and waits. It
  starts none itself. Before the label is due, none of this counts: a round's own checks leave the check out. It reads the jobs with the App's "Actions: read-only"; without that, such a cancel goes to
  the builder. So does a job that was cut off at work.
- **Skipped or neutral** isn't passed, and GitHub keeps such a check on the version, so what a new label starts can't
  make up for it. The owner gets the card at once, and no label is spent on it.
- **No word of them** in the project's "Looks before it gives up", counted from the label: the owner
  gets a card that says what is missing, with "Ask again" and "Stop". "Ask again" waits as long once more, and
  puts the label on anew only where the check never appeared: a cancelled, skipped or running one it looks at
  again. Nothing merges without them.

What the repository needs is a workflow that starts at the label, with one last job that always reports:

```yaml
name: Last checks
on:
  pull_request:
    types: [labeled]
# The label is in the group, so that another label cancels nothing.
concurrency:
  group: last-checks-${{ github.event.pull_request.number }}-${{ github.event.label.name }}
  cancel-in-progress: true
permissions:
  contents: read
jobs:
  needed:
    if: github.event.label.name == 'last-checks'
    runs-on: ubuntu-latest
    outputs:
      simulator: ${{ steps.look.outputs.simulator }}
    steps:
      - uses: actions/checkout@v4
      # Prints "true" or "false": whether this change needs the simulator.
      - id: look
        run: echo "simulator=$(./needs-the-simulator.sh)" >> "$GITHUB_OUTPUT"
  simulator:
    needs: [needed]
    if: needs.needed.outputs.simulator == 'true'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: ./test-on-the-simulator.sh
  report:
    # The name of the check. For any other label it is another one, and never a skipped "Last checks".
    name: ${{ github.event.label.name == 'last-checks' && 'Last checks' || 'Last checks, not asked for' }}
    needs: [needed, simulator]
    if: always()
    runs-on: ubuntu-latest
    steps:
      # Passes when the simulator passed, or when the first job said that it isn't needed. A job
      # skipped for any other reason fails it.
      - if: >-
          github.event.label.name == 'last-checks' &&
          needs.simulator.result != 'success' &&
          needs.needed.outputs.simulator != 'false'
        run: exit 1
```

- `labeled` comes for every label that anyone puts on, so each costly job asks which one it was.
- The last job has `if: always()`, or GitHub skips it when a job before it fails. Where nothing costly is
  needed, as for a change of documents, it succeeds at once: the run waits for its check either way.
- A push starts nothing here, also with the label on: GitHub sends `labeled` only as a label goes on. Leave
  `synchronize` out of `types`, or every push runs the costly checks.
- A skipped check isn't a passed one. The warden's gate wants every check of a required name to have
  succeeded, in every suite of the head, so one skipped `Last checks` refuses the merge, even beside
  one that passed. That is why the job changes its name for other labels instead of being skipped.
- The check may be a required one of the base branch. Until the label is on, GitHub calls it missing and holds
  the merge, but the run goes by the checks that are there: it neither waits for it nor takes it for a failure
  before it puts the label on. The warden's gate then wants it too. A pull request merged by hand needs the
  label as well.
- Give the project enough looks for the longest queue and run of these checks together. "Looks before it
  gives up" counts from the label, all of the checks at once: with "Look at the checks every" at 2 minutes, 540 looks
  are 18 hours. The same number holds for the ordinary checks, counted on their own.
- The app offers the checks seen on the ten PRs updated last. Put the label on a PR by hand once, so that there is one to pick.

The label stays on a PR that merged or whose run stopped. Checks that somebody else's label starts on the same
head are waited for like any that run there.

## A ticket changed while it is built

The run reads the ticket at its start, and from then on takes a new text only from the owner's Yes to
a dispatcher's proposal, the record a start reads too (`loop/dispatcher/<project>/approved/`). It
looks (`lib/ticketChange.ts`) before the build and each fix (`<builder step>/ticket`), once a round
before the reviews (`ticket/<round>`), so a round's reviewers judge by one text, before a proof, and
at the merge: before each gate and just before the card. The merge step reads the Yes once more
itself, since it can start again long after the last look, as after a pause. What a maintainer could
get wrong:

- A Yes is newer when it was kept at another time than the one on record as the run read the ticket,
  or than the last it took, and its text reads otherwise (`lib/sameText.ts`). So a run started on a
  permit keeps its text, whatever older Yes there is.
- The text comes from the Yes, never from the tracker: an edit made after it would come along.
- Every later agent gets the new text in place of the old, and each part that changed as it was and
  as it is, quoted. It wins over the plan, an earlier finding or an older instruction of the owner
  only where they rest on that part. Which instructions are older goes by when the owner answered
  each card, not by the round.
- Each look also reads the tracker while the project's dispatcher is on. An edit no one approved
  changes nothing: the look queues one event for the dispatcher, once for each text.
- A change found at the merge sends the same head to another round. When the owner had said Merge to
  it, that answer stands once every reviewer approves the head again, since a merge question is asked
  once for a head, but for an answer from a device that isn't on the warden's list. The step says why
  nothing merged yet, and the dispatcher is told.
- An agent at work, or resumed after a pause, keeps the text its step began with. A Yes in the moment
  between the merge step's read and GitHub's merge comes too late.
- A run that read its ticket before runs looked never does, and replays as it was. A run that does
  marks itself in the store, which is how a proposal's card knows what a Yes does for the run going.

## What a failed job printed

The CI step reads the end of the log of each GitHub Actions job that failed on the head, and
`fix/<round>` hands it to the builder fenced, as output and not as instructions. `lib/logs.ts` cuts
it: at most 10,000 characters a job and 60,000 in all, from the start of a line, with what looks
like a secret taken out first.

- The loop's GitHub App needs the repository permission "Actions: read-only" for it. The loop asks
  for a token with that permission alone, apart from the one it does everything else with, so an
  App without it loses only the logs.
- When a log can't be read (no permission, not a GitHub Actions job, expired, or GitHub doesn't
  answer), the builder is told so with the reason, and the run goes on with the failing checks'
  names as before.
- GitHub sends the reader on to its log storage, on another host. The App's token never goes there.

## Proving with Aristotle

"Prove with Aristotle" is off, each night, or on each pull request. What follows is the last one; "Each
night", below, is a review of the merged code instead. A project that proved before there was a choice
proves on each pull request.

Such a project gets proof steps, under `proof/<round>/` (never `review/`, which the
warden counts as reviews), each time every reviewer approves a head whose PR changes C, C++, Rust
or Verilog: the builder's model, read-only, says whether part of it is worth proving, and the
owner says "Prove it" or "Skip" before anything is sent. A ticket can also ask for a proof itself,
whatever its PR changes, and for a check before the build, under `spec/` ("Runs a ticket asks for",
below). `lib/proving.ts` has the steps,
`lib/proof.ts` what may be sent and how results read, and `lib/aristotle.ts` the CLI calls. What a
maintainer could get wrong:

- The proof agents run the builder's model in the `dispatch` role: the planner's, whose GitHub token
  only reads the code. A box's model route is built into its role's image, so a role's image
  decides which provider its models come from, whatever model a step names. In the `reviewer` role
  the builder's model would be asked for at the reviewers' provider, so a project that proves
  needs a `dispatch` image whose route serves the builder's model too.
- The key never reaches the workflow. The CLI reads it from its own login folder, which the run
  passes as `XDG_CONFIG_HOME` with an environment built from nothing, so neither the key nor the
  server's environment reaches the CLI's arguments, a step's result or a box.
- Files and text shaped like a secret or a credential are refused by name before anything goes
  out, and the CLI's dry run must list exactly the files the run fetched at the reviewed head.
- A listed file that is only of a kind Aristotle doesn't take, such as a Markdown file, is left out
  and the rest goes. The card, the run's page and the prompt name it. Anything else wrong with one
  file still refuses the whole list, and where the ticket asked for the proof, the merge question
  says why.
- The loop never stops, resumes or continues an Aristotle run on its own. Each run takes the
  owner's yes; going on past the wait leaves the run going. Where `aristotle balance --json` says there
  are no credits left, the card that asks for that yes says so. It says nothing when the balance can't be read.
- Aristotle pauses a run when credits run out or at a credit check-in, and only its owner can
  continue it, on Aristotle's page. So a pause is no end: the run asks the owner, with why and how
  far it got (`proof/<round>/paused/<n>`, or `spec/paused/<n>`). The `…/look` step beside that card
  takes it back once the run works again or ended, or once a few looks in a row fail for good. After
  "Go on waiting" the `…/wait` step only looks, for as long as it takes, also through errors that
  pass. One that lasts goes to the next watch, which pauses the ticket's run if the login or the
  project is gone, and else goes on waiting. The card comes back only for a new pause, told by
  `last_updated_at`, or once the balance shows credits that the card before didn't know of. After
  "Go on without the rest", or no answer in the question's time, what it has counts as its result,
  and the merge question says it stopped before its end. Where its properties can't be read after a
  few looks, the card and the merge question say so instead. None of the pause counts against "Wait
  for a proof", and the run keeps its turn in a shared project.
- For files whose folder names no Aristotle project (below), a later proof of the run continues the
  last one's project, as the owner chose, only when that proof
  ended with its files confirmed and this one sends every path again: Aristotle never deletes a
  project's file. A project's properties are the whole project's, earlier proofs' included, with
  nothing that ties one to a run, so the run stores them before it sends and splits the result:
  what is new or reads otherwise is this proof's, and what reads as before is shown as maybe on an
  earlier version of the code, never as proved at this head, and never sent back as a new
  refutation.
- A proof counts as one of the head only once Aristotle surely has its files (`files_applied`, or
  `download --artifact` reading them back). Aristotle can take minutes to show files sent to a
  project that goes again, so the run looks again for about 10 minutes before it says they aren't
  there, and takes an older version, a missing file and no answer alike until then. A proof without
  them is reported, not watched, and the merge question says whether it still worked or was paused.
- A restart never sends twice: the run notes a send before it goes, and a send run again looks
  for it (by the project's name, or a task `aristotle tasks` didn't list before) and asks the
  owner when it can't tell. A conversation project keeps one task id, so its result counts only
  once `last_updated_at` moves past the last proof's.
- "Try again" or "Go on without it" is asked only after a send refused for credits, or of a new
  project that Aristotle, asked after every look, says it doesn't have. Exit 4 or 6 alone says
  neither, as a proxy's refusal and a rate limit have them too: `notStarted` and `findByName` in
  `lib/aristotle.ts` go by the CLI's words, and leave it open where a try the CLI repeated, or a
  project without the loop's name, may be the proof. Whatever is left open keeps the question
  whether to send again.
- An answer to a question sets a finished proof of a conversation project going again, for more
  credits, on a copy of the code that reaches no pull request. So a finished proof counts as
  finished whatever it left unanswered, and each answer goes only after a look, in the same step,
  that finds the proof still working. `standOf` in `lib/aristotle.ts` tells the two apart, as the CLI
  also says COMPLETE of a proof that only stopped to wait for an answer. A later proof in the same
  project is told by what it changed itself: the properties it stated or reopened, and the questions
  it asked, compared with what the run stored before it sent. A status that is neither
  one under way nor one ended sends nothing: the run looks again.
- While the card that asks whether to wait on is open (`…/late/<n>`), the `…/late/<n>/look` step beside
  it goes on looking, as beside the card about a pause. It takes the card back once the proof ended,
  paused or asked something new, with that as the reason, and the next watch takes that up. A proof
  that paused or asked gets no new "Wait for a proof" for it, as the owner gave it none. However long
  Aristotle can't be read, the card stays. An answer that comes first counts, and the time the card
  was open doesn't count against the wait. The card says how far the proof was at the last look: how
  many properties were proved, refuted and still open, when that last changed, and that such numbers
  can stand still for hours and then jump. Its times have their day, as its text stays as it was asked,
  and are in the project's "Time zone". Where that is the server's own, as when none is picked, or the
  run began before runs kept it, they name it.
- When the wait runs out just as a question was handled, the run looks once more before it asks the
  owner whether to wait on: once a wait, so a proof that keeps asking still reaches them. How many
  questions got no answer is said on the merge question and in the pull request's comment.
- From the owner's yes on, a proof's steps carry one `section`, so the apps fold them into one row.
  The step that ends a proof must be the last shown with it, with an `outcome`: that's what the
  folded row says. Reading the pull request again afterwards is left outside for that reason.
- A run proves only if its project proved when the run started, as the run keeps its project's
  entry from its first step: runs in flight when proving lands or is turned on go on without it.

### Each night

GitHub Actions has Aristotle review what changed on the base branch since the last night that passed. V3 Studio
starts none of it: it reads how the night ended. `docs/operations/10_aristotle-nightly.md` has the workflow file,
how to set it up, and what its red and green mean. With this choice a pull request gets no proof card, and its
merge waits for none. A ticket may still ask for a proof of its own, on your card. The builder says in its pull
request what is worth proving.

`loop-night-watch` looks every quarter of an hour, and starts one `loop-night` run for each night that ended,
one at a time for a project and the oldest first, which is the night's page under Workflows. That run finds the night on Aristotle by the name its job gave it.

- **What it says.** How many properties were proved, refuted, or left without a result; or why the night didn't
  finish, as far as the exit code or Aristotle says. It never says that there are no faults. A night that
  didn't finish, or can't be read, shows as stopped.
- **A missing night** is said once for each reason: 30 hours after the last one started, as GitHub can be hours
  late, but not while one is still going. The next is said only after a night came, or for another reason. When GitHub
  itself doesn't answer, that is said once it hasn't for 30 hours, as no one can tell then whether a night ran. A
  workflow that someone switched off on GitHub is no missing night: one run says that it is off, which by itself is no
  reason to send a digest.
- **A fault** goes to the project's dispatcher, once for the same words at the same function. A later night
  reviews the same code again and may word it anew: the message then names what was found in that function
  before, and the dispatcher judges, with the open tickets and its own proposals. A night that reviewed some
  code and passes clears what was known.
- **A run that broke off**, or whose results never reached GitHub's job, still counts for what it refuted, though the
  night shows as stopped if the rest wasn't checked. Not one stopped on GitHub.
- **A night that ran out of time** counts for that too, as the next one has more to review and can run out as well, and
  then no fault would ever be told. But Aristotle checks a run's results only at its end, so the night speaks of
  possible faults, and the message tells the dispatcher that each is only a claim. So does one whose run broke off
  and whose job can't say whether its time ran out. A claim the dispatcher was told of isn't told again when a later
  night confirms it in the same words: it has read that code by then.
- **A run still at work on Aristotle** after its job ended, as one that the job's cancel didn't reach, is looked at again
  every quarter of an hour for 6 hours. Other nights of the project wait meanwhile.
- **Many faults**, of one place side by side, go to the dispatcher in one message while they fit. It proposes one ticket
  for each cause, not for each property.
- **Only refuted properties read from Aristotle** lead to a ticket, never a red job alone.
- **How to set a fault off** stays on the night's page and in the dispatcher's chat. The ticket says what is
  wrong and where, and the builder keeps the rest out of the pull request, as both may be public.
- **The digest** has a line for each night. A night that refuted nothing is by itself no reason to send one.

What a maintainer could get wrong:

- A job's exit code 1 means a refuted property or a question only if the review itself exited with it: a
  download that failed exits with 1 too. `endsOf` in `lib/nightFile.ts` goes by the step that failed.
- The login the server reads with must be of the same Aristotle account as the key GitHub has.
- The function of a fault is a best effort, by the file's braces or Verilog's `end…` words (`lib/functionAt.ts`). Where none is
  found, then or before, a fault in other words counts as new, and the message names what was found in its file
  before, and says so.
- A night can be read late, when GitHub or Aristotle didn't answer at first, and GitHub can run an old one again. One
  with older code than the newest night compared, or an earlier try of it, tells nothing and clears nothing: the
  newer one reviewed that code too. Its faults are on its page.
- A pass of a review from a chosen commit clears nothing, as it says nothing of the code before that commit.
- Nor does a night with no code to review. It goes by the last night that passed on GitHub, and that one may have
  stated no property.
- "Proved" is Aristotle's word for it. On an account with conversations, a property can be proved and not yet
  finalized, so without the last check of its proof. The CLI (3.12.0) leaves that mark out, so no count tells them apart.
- With the project's dispatcher off, faults are on the night's page alone. Turned on later, it is told of those
  found again.

Not yet: a check of properties that the repository lists. `PARTS` in `lib/nightFile.ts` has room for it.

### A project of Aristotle's for a code folder

"Aristotle projects", in the project's settings, names an Aristotle project for each code folder you
pick, both from lists: the folders come from the base branch, the projects from `aristotle list` with
the loop's own login. A proof of files in that folder goes on in that project, for any ticket, in place
of the run's own. With none named, nothing changes.

- **Which project.** The innermost named folder that holds each of the files to prove decides. Files
  of folders with different projects, or partly in none, start a new project as before.
- **Which files.** Before the owner is asked, the run downloads what the project holds and compares it
  with the head. A code or build file that reads otherwise is sent again, by the same rules and in the
  same limits as the rest, and the card names it. The card also names code the head no longer has,
  which Aristotle never deletes, and files of other kinds that read
  otherwise there; neither is sent.
- **When it can't tell** what the project holds, or GitHub lists only part of the head's files, the
  card says so. It also does where the project holds another version of code that never goes, as its name
  looks like a credential's. The pull request says why too, and the merge question that it's no proof of
  this version. That proof never counts as the head's, and nothing it refutes goes back to the builder by
  itself.
- **One at a time.** Tickets take turns in a project, from the look at it to the run's end. The next
  one waits, and its run's page names the ticket it takes turns with. A run the owner started there themselves is
  waited for too, and after "Wait for a proof" the owner is asked whether to wait on. That card goes
  away by itself once nothing runs in the project any more.
- **A run of the loop's that pauses in its turn**, as after an error (not one Aristotle paused), gives its place up, and goes on once it gets it
  back. If another ticket's run went into the project meanwhile, the paused one doesn't read its own
  result any more, as the project holds both: the merge question says there is no proof and why.
- **Right before the send** the run looks once more. If the project changed since the look, nothing
  goes, and it looks again; the owner is asked again only if what the card showed changed.
- After a send whose reply was lost, the owner is asked at once: nothing on Aristotle says whether a new
  run there is the loop's or one the owner started meanwhile. If they say to send it again, that one
  starts a new project, as the run can't tell what the named one holds.

### Runs a ticket asks for

The planner passes on what the ticket itself asks for, never more. The ticket names the files and what
to check, and the owner's card shows both. Each still takes the owner's yes.

- **A check before the build** (`spec/…`). Aristotle states and checks properties of the files as they
  are on the base branch. The builder gets the result in full, records it where the ticket says, and fixes
  what was refuted; the reviewers get what was refuted too. A no, a refused file or a run that is still
  going lets the build begin without it, and the builder is told why.
- **A proof of the finished pull request**, in place of the builder's offer, also when the pull request
  changes only documents.

The pull request's comment holds no link, id or account of Aristotle's: the link to the run's page is
on the owner's card and in the app. What Aristotle's CLI says when it refuses something can name an
account, so only the owner reads it, there too: the pull request and the briefs give the reason in the
run's own words.

Known limits:

- At most 100 files and 5 MB go to Aristotle at once, those sent again included. With more, nothing goes and
  the run says so: prove it by hand on Aristotle, or pick a new project.
- The folders are those of the saved repository and branch: after a change to either, save first.
- The setting's lists are kept for a minute. They show 50 at a time, and a search finds the rest.
- A check before the build and a proof are two runs, each with its own yes.
- The builder gets the first 50,000 characters of what a check found: what it refuted first, its summary
  last.
- A property the project held already, and that reads as before a check, may or may not have been checked
  again: Aristotle doesn't say. The builder gets how many there are, and the names of at
  most 20 of those refuted.
- The loop renames and deletes no Aristotle project, and makes one only where a run starts a new one.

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

3. Name the CLI and the folder, both as absolute paths, at the top of `projects.json`. Then
   set "Prove with Aristotle" for the project in the app, with "Wait for a proof"
   and, if you like, "Look at a proof every" (5 minutes unless set) and "Aristotle projects". The app refuses anything but Off while `projects.json` names no `aristotle`. Before
   the first import, a project's `prove` entry in `projects.json` (as below) does the same.

   ```json
   {
     "aristotle": {
       "cli": "/home/OWNER/.local/bin/aristotle",
       "config": "/home/OWNER/.config/loop/aristotle"
     },
     "projects": { "example": { "prove": { "wait": "6 hours" } } }
   }
   ```

4. After editing `projects.json`, touch `ticket.ts` so the server reads it again.

## An Archimedes experiment

`archimedes-experiment` runs one budgeted experiment with Archimedes' controller, evaluator and
stand-in trainer. Start it on the web, from **Edit workflow code** at the foot of the Workflows page, with an
input like this:

```json
{
  "project": "archimedes",
  "objective": "Raise success on the dev split",
  "change": "decision",
  "candidates": ["baseline", "bad"],
  "step_cost_micros": 250,
  "poll_seconds": 10,
  "limits": {
    "time_seconds": 3600,
    "rounds": 3,
    "money_micros": 50000,
    "patience_rounds": 2,
    "max_evidence_age_seconds": 3600
  }
}
```

**The trainer is a stand-in, and the scores are of built-in example policies.** The trainer
trains nothing and charges a pretend price. Each candidate is one of the evaluator's built-in
policies, named in `candidates`. A report says whether one policy beat another on Archimedes'
synthetic tasks. It never shows a model improving. The only real money is the hypothesis agent's
model use, which the egress proxy meters against the project's daily floor at the warden.

Each round, an agent in a box (the project's `dispatch` role and model) proposes one to three
experiments. The workflow accepts only candidates from the payload's list, and never one an earlier
round tried with the same change. The controller picks one or says stop. The run records the job
before it submits it, so a restart or a lost reply submits that same request again, which the
trainer answers with the same job: one job, one charge. Then the job runs, its checkpoint is checked
against its checksum and its request, the evaluator scores the candidate on the dev split, and the
controller decides whether to go on. A missing, failed or damaged result is never evaluated. A
refused, missing or damaged evaluation gives the controller no evidence. The run ends with a report,
written by the workflow, not an agent, both as the run's result and as `report.md` in the run's
folder. Each limit in the payload is required, and a run has at most 10 rounds, the dev split's
looks. The controller decides on them; the run also stops at the rounds limit itself, cancels a
job at the time limit or its own deadline whether or not the trainer can read the job then, and
gives each job the money left as its cost limit. From a job's submit until it is shown ended, no
trainer answer fails a step: one the trainer doesn't give (a hang, a crash, an exit it has no
meaning for) is an unreadable one, so the run always reaches its limits. When the trainer can't
read a job's state three times in a row, the owner is asked "Try again" or "Stop", until the time
limit or the job's deadline; when it gives no answer to a submit after three tries, or can't
cancel a job, the run stops there, and its cleanup, the one place that ends jobs, ends it. A limit
is acted on at the run's next check, each judged by the clock when the check is made, so a job can
end up to about a minute past its limit: a read can hang up to the trainer's one-minute timeout,
and an unanswered question closes at the engine's next sweep, up to 15 seconds late. Money is held
to each job's cost limit by the trainer; only a real provider's own cost cap (GEN-116) bounds it
exactly. When the run ends, however it ends, its
jobs are cancelled, their checkpoints deleted, and its boxes and agent worktrees removed. A job the
trainer won't show ended keeps its record, and the cleanup fails: a stopped run pauses for the
owner, and a cancelled one stays cancelled while the server retries its cleanup a few times. As
with a ticket's run, a hypothesis step that fails keeps no record of its worktree, so that worktree
is left for the owner. The jobs' files, the evaluator's reports and the
report stay in the run's folder.

What a maintainer could get wrong:

- Archimedes' programs run in steps on this machine, outside every box, with an environment built
  from nothing. The evaluator holds the task keys, so nothing it prints is kept, not even its first
  line of errors. Only the fields the workflow reads from its report reach the run: its status,
  split and verdict's name, never the verdict's reason, which is the evaluator's own words. A
  report without its header line, or with a status, split or verdict twice, is refused.
- `projects.json` names the checkout, the commit a run requires, and the folder for the runs'
  files. A run refuses a checkout at any other commit, or with changes, and builds it with `make`.
  No box may mount either folder.
- The agent's box checks out the payload project's repo. For now that is Archimedes' own project,
  whose code can rebuild the dev and confirmation keys. That can't change a score while the agent
  only picks from a fixed list of built-in policies. Before agents write their own candidates
  (GEN-168), the project must become one whose repo holds no Archimedes code.
- The box needs the owner's setup: the project's entry, an image for its `dispatch` role, a daily
  floor at the warden, and a permit for the `hypothesis/*` steps' credentials on its repo.
- A real provider (GEN-116) replaces the trainer behind the same five commands. Boxed candidates,
  the one-look record and the confirmation and final splits (GEN-168) change where the evaluated
  candidate comes from and which split it reads. The controller's candidate record already carries
  the run kind.

```json
{
  "archimedes": {
    "checkout": "/home/OWNER/src/archimedes",
    "commit": "<the 40-hex commit to run>",
    "data": "/home/OWNER/.local/share/loop/archimedes"
  }
}
```

## A project's paid experiment

`paid-experiment` runs one experiment of a project with real money, through the project's own
program. That program trains, scores, pays and keeps every cap; the run asks it what to do next and
always has it stop. V3 Studio holds no key for it, passes it none, and names no training provider.

A project's dispatcher proposes one as `{ project, title, most_micro_usd, settings }`. The card shows
that and when it stops, and one Yes starts one run. A run started any other way ends at once: the
Yes leaves the input it covered in the store, for that one run, where `t3_workflow` can't write, and the run goes
on only with exactly that. Then, in order:

1. **`bill`.** If the provider's bill is above the project's own record, it ends, and you are told.
2. **`plan`**, until the exact price is known. Above your Yes, it ends for nothing, with both numbers.
3. **`go`**, every 20 seconds, until it is done or failed. Each time it passes the digest of that plan
   and your limit. A failed run isn't tried again.
4. **`stop`**, until the program says that all is stopped and unloaded: after a result, a refusal, a
   failure, a cancel or a restart.
5. The project's dispatcher is told the result, with the program's report quoted.

The page has a row for each part, and in it how far the part is and what was charged, at most about five
minutes old. At the end it says the result, the cost, the time and as many whole lines of the report as
fit in 200 characters, which is what the apps keep of a run's end; the last step has up to 12. One paid
run goes at a time on a server, and the next one waits until the one before has stopped. While one goes,
`v3studio-update` waits. The run asks you nothing.

When the program doesn't answer:

- With no usable answer for 30 minutes, the run stops it and says so. If, before the first `go`, the
  program gives the same reason for 5 minutes why it can't run, such as a server that isn't set up for it,
  the run ends then. After a `go` it waits the full 30 minutes, as stopping throws away training already paid for.
- **If it hasn't stopped after 15 minutes, you are told that something may still be costing money**, and
  again once it has stopped. The run goes on asking, every 20 seconds, then every minute and after an
  hour every 5 minutes, with no end. Only a program that was never told to `go` is given up on, as it can't
  have charged anything: when it gives no answer, or that same reason, for as long as above. The run's page says so.
  One that answers that it is still stopping isn't given up on, and after 15 minutes you are told that too.

Once a day `paid-experiment-bill` compares the bill with the record. You are told once if it is above, and
once if it couldn't be read for three days.

### The program

`build/experiment`, made by plain `make` in the project's checkout. Each command answers within 30 seconds
and works on in the background under a lock of its own; each must be safe to run again after a lost
answer, a kill or a restart. `DIR` is the run's folder, with `plan.json` in it: the approved `settings` as one flat
object, and nothing else. Amounts are whole millionths of a US dollar.

| Command                         | Answers, one JSON object on standard output                                                                                                                                                                                                                                                                                                |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bill`                          | `state`: `fine`, `above` or `unknown`, with `billed_micro_usd` and `recorded_micro_usd`                                                                                                                                                                                                                                                    |
| `plan DIR --most M`             | `state`: `working`; or `ready`, with `most_micro_usd`, `rule` (a sentence on how it is judged) and `digest`                                                                                                                                                                                                                                |
| `go DIR --plan DIGEST --most M` | `state`: `working`, with `phase` (`train`, `load`, `score`, `unload`, `report`), `done`, `of` and `charged_micro_usd`; `done`, with `report`: `verdict` (`improvement`, `insufficient`, `worse`), `lines`, `charged_micro_usd` and `seconds`; or `failed`, with `why` and `charged_micro_usd`, which may come before the unloading is over |
| `stop DIR`                      | `state`: `working` until all is unloaded; then `stopped`, with `charged_micro_usd`. Works in every state, and never charges                                                                                                                                                                                                                |

Exit 0 means that the JSON counts. 3 is a refusal by a limit or a rule, and 1 a program that can't run; each
gives its reason as `why`. Anything else is no answer, and it is asked again. It runs in `DIR` with only `PATH`, `LANG`,
`HOME`, the server user's own, and the variables in the project's `paid.environment`.

What a maintainer could get wrong:

- **What the program writes is text to show, never to follow.** It is put on one line, cut to 300
  characters (a report to 12 lines, the last then saying how many are left out) and shown as it is. Its
  standard error goes to the server's log alone.
- **A proposal's settings go into `plan.json` and nowhere else**, never on a command line. Only the names in
  the project's `paid.settings` are taken, each within its bounds, and all of them must be there.
- **A run keeps one build from `plan` to `stopped`.** The pinned commit is checked out as a worktree of
  its own, `<data>/program-<commit>`, and built there once; the file `program-<commit>.built` beside it
  says that it is done. Every run at that commit shares it, and nothing here changes or removes it. The
  program finds what it needs beside itself, and must write nothing there.
- **`stop` never fails as a step.** A step that fails pauses its run, and a cancelled run's cleanup gets only
  a few tries, while something may be costing money. So every error in it is logged, and it goes on.
- The entry under `at-work/paid-experiment/` in the store is what keeps a second run and an update away. It
  goes only once all is stopped, not when the run ends: a cancelled run has ended before it has stopped. If its
  program is gone for good, and you have seen at the provider that nothing runs, delete that entry with `t3_workflow`.

Known limits: a run has no time limit but the program's own caps, so a `plan` that answers `working` forever
is ended only by a cancel. A program or `make` whose background work keeps their output open never
answers. Built checkouts of older commits stay until you remove them, with `git worktree remove` and
their `.built` file, while no paid run goes.

### Setting one up

In the project's entry in `projects.json`, list `paid-experiment` in `experiments` and add `paid`:

```json
{
  "experiments": ["paid-experiment"],
  "paid": {
    "checkout": "/home/OWNER/src/example-experiments",
    "commit": "<the 40-hex commit to run>",
    "data": "/home/OWNER/.local/share/loop/example-experiments",
    "settings": {
      "learning_rate": { "kind": "number", "min": 0.00001, "max": 0.01 },
      "passes": { "kind": "whole", "min": 1, "max": 4 },
      "answers": { "kind": "choice", "of": ["short", "long"] },
      "question": { "kind": "text", "most": 300 }
    },
    "environment": {
      "EXAMPLE_PYTHON": "/home/OWNER/.venvs/example/bin/python",
      "EXAMPLE_KEY_FILE": "/home/OWNER/.config/example/key"
    }
  }
}
```

A `text` is one line of up to `most` characters, 1000 at the most, with nothing invisible in it and single
spaces, so that the card shows it just as the program gets it. An option of a `choice` that isn't such a
line is refused too.

`environment` may be left out. It holds what the program needs to know of this server, as up to 20 variables
that all four commands get. A name is capital letters, digits and `_`, doesn't start with a digit, and can't
be one the loop sets (`PATH`, `LANG`, `HOME`) or one that changes how programs load (`LD_…`, `NODE_…`,
`PYTHON…`, `BASH_ENV`, `ENV`, `IFS`, `GIT_…`). A value is one line of 1 to 1000 characters, with no control
characters. A change counts from the program's next call, also in a run that is going; while `projects.json`
can't be read or names no program for the project, nothing but `stop` is asked. `make` doesn't get the variables.

**Never write a key here**, only the path of the file that holds it, owned by the server's user and with
mode 600. The setup neither reads nor checks that file. The loop shows no value anywhere, but it does show
the program's own words, such as a `why` on the run's page and its standard error in the server's log, so
the program must write neither a key nor a value there.

`checkout` is your clone of the project with that commit in it, and `data` a folder for the built checkouts
and the runs' folders. No box may mount either. The program, the commit and this file are trusted.
**First install this version's `v3studio-update`** (`sudo loop/update/setup.sh`): an older one doesn't wait
for a paid run. Then touch `ticket.ts`.

## A project's dispatcher

A project that turns on "Project dispatcher" in the app gets one thread its runs wake: a run of
`loop-dispatcher` makes it in its first agent step, in a loop box under the `dispatcher` role, and
each wake is a later step that continues it, naming that role again. It is listed in the sidebar.
Its tools are its own project's tickets (`list_issues`, `read_issue`), its runs (`t3_workflow`) and
`t3_dispatch`, beside what its box gives it. It keeps its project file, its goals, rules and
decisions, in its home folder, so set one up for it (`loop/boxes/README.md`): without one, nothing
but its thread lasts between wakes. A file an earlier version kept in the store, under
`dispatcher/<project id>/notes`, comes with every brief, so when a run starts its thread or goes on
in it, to move there unless the file is there already.

Its `proofs` in `t3_workflow` reads how the project's proofs on Aristotle stand: going, paused and why,
ended, never started, or not known and why; and whether credits are left. Without a `runId` it gives
the latest in brief, with how many properties came out how; with one, that run's alone, each property
with its words, result and reason, and the open questions. Where known, it gives when each was sent and
when Aristotle last changed it. While one is going, it says that counts standing still don't by
themselves mean it is stuck. Each ticket's run keeps where its proofs went (`lib/proofRecords.ts`),
under its V3 Studio project, and keeps that once it ended. The server starts a `loop-dispatcher-proofs`
run for the calling thread's project, which reads those records and asks Aristotle with the loop's
login, on the server. So the key reaches no box, the dispatcher names no project, and nothing there is
started, answered or stopped. A proof its run last looked at before runs kept this isn't listed, even
one that still goes, and which of two sent before that came later isn't told. What a run took as a
proof's result stands, and isn't asked about again, but for a paused one and one that may have left a
question in a conversation project, or in one that may be: either may have gone on since. A later proof
in the same Aristotle project, whatever V3 Studio project sent it, changes what that project holds:
`shown` in `lib/dispatcherProofs.ts` keeps the two apart. What can't be told is left out, and `why` says
so.

In `t3_workflow` it also lists, reads, resumes and cancels its own project's runs, and lists their open
questions: the runs about the project's tickets, and those it started for itself, such as a card, a
start or a wake-up. A read gives every step's output, but for the words typed in an answer that came
from no signed-in app, or in withdrawing a question, and the step's own lines on them: of such an
answer it reads the choice alone. What a workflow puts in its run's own title, outcome or result it
reads as it is. It can't start a run there, answer or withdraw a question, or see what workflows
store. Like any thread, it resumes and cancels only with full access: where new threads start with
less, it can read the runs alone. A run it cancels says so. A resume runs the failed steps again and
needs no card: what they spend still counts to the project's daily limit, which the warden holds.

You can write in its thread between wakes. Your turn runs as its latest wake's step, with the same
role, box, repo and daily limit, whether that wake ended well or failed (not when its turn was
stopped): while it runs, the step the warden reads (`GET
/api/workflows/runs/<run>/steps/<step>`) reads as running, so the box keeps its access; the run's
page still shows the step as it ended. It counts only while that dispatcher's run is live and the
loop has its dispatcher on (its saved settings say so, and the watcher looked at it within the last
three minutes), for its thread's latest step, and only for a turn a message from an app you signed in to started, with no
other message added to it: a message from a command-line token, an agent's thread tools, a schedule
or a guest, or one stored before messages said where they came from, starts no turn of yours, and
another sender's edit of your queued message ends its turn as yours. What they write waits in the
chat for the dispatcher's next wake instead, and never joins your turn. A read that fails counts as no turn of yours.
What you write lets it answer and act within what it may already do: it is never a Yes to start a
ticket, which stays on the card.

With the dispatcher on, only it starts the project's ticket runs: `loop-intake` and `loop-sweep`
leave the project's tickets to it. Through `t3_dispatch` it:

- proposes a ticket, new or a change to one of the project's own, as a `loop-dispatcher-propose`
  run that asks the owner on a card. Only a Yes from an app the owner signed in to files or
  changes it; a change is made only if the ticket is still the
  project's and open when the owner answers, and still reads as it did when the card asked, so
  an edit made while it waited isn't overwritten. The card shows the text trimmed, as it is
  filed, and a change's title says in a few of the dispatcher's words what changes. A new ticket
  is filed with the project's labels, as the settings name them then. A changed one gets those it
  lacks, in a step after the change (`labels`), and keeps every label it has; the card of a ticket
  that lacks one says so: "Yes also marks it for the workflows, so it can be started." (without
  the last half for one whose run merged, which starts no more). If the tracker can't set them,
  the change and the Yes stand, and the run's outcome says that the ticket can't be started until
  it has them, and why. The Yes is
  kept under `loop/dispatcher/<project>/approved/` with the ticket's address
  and its title and body, and only if the tracker keeps the text the owner saw. A body that
  differs only in list marks (`-`, `*` or `+`), blank lines or spaces at a line's end counts as
  that text (`lib/sameText.ts`), here and when a run starts on the Yes: Linear writes its own.
  Any other difference is refused, and so is any inside a code block, even one of those. A blank
  line above or below a quote counts too, as it decides what the quote reads as. A text with a
  table, with a line that starts as HTML or says where a link goes (`[a]: b`), or where it can't be
  told what is code, gets no such leeway.
  The watcher tells the dispatcher when a proposal ends or pauses (they run under
  `loop/dispatcher-proposals/<project id>/`; it reads every one started since its last look
  and every one still going, however many or old, and one that was going is looked up by its
  key once it ends).
- asks the owner a question of its own, as a `loop-dispatcher-ask` run: a short title, the
  question, and two to four choices, the recommended one first, each with a line on what happens.
  It may name one of the project's tickets, or a run about one. The owner taps a choice or types an
  answer, in an app they signed in to; an answer from anywhere else counts as no, and its words
  are told to no one. The card waits as long as the project's other questions ("Time for your
  answer" in its settings), and no answer counts as no. At most five are open at once: each run counts those
  started before it, so two asked together can't both take the last place. One that fails before
  its card is up, as when the tracker can't be read, ends and says why, so it holds no place. One
  whose project has no dispatcher on any more (turned off, or its
  entry moved) is taken back by the watcher's next look, or, when no project has one on and so no
  watcher looks, by the next `loop-sweep`.
  The answer is kept whole under `loop/dispatcher-answers/<run id>/`, as a run's list entry cuts
  its outcome short, and the watcher tells it as it tells a proposal's end: once, with what was
  asked, the choice and the owner's exact words. An answer is only told. It starts, files, merges
  and permits nothing: a ticket still needs its own Yes.
- asks for an internet site, as a `loop-dispatcher-site` run, one card at a time for a site. The
  owner allows the site, allows all sites from now on, or says no; only an answer from an app the
  owner signed in to counts, and it is saved in the project's workflow settings ("Sites it may
  open", "Sites it may never open", "Open all other sites"), where the owner can change it. A site the
  owner said no to can't be asked for again, and stays closed with all sites allowed; so does one
  allowed on a card while a wider No, such as `*.example.com`, covers it, and the card's run says
  so. With `ssh` true it asks for SSH to that one site, on a card of its own that offers no "all
  sites", kept apart too ("Sites it may open over SSH", "Sites it may never open over SSH"). The box has its sites only while the loop has the dispatcher on, by the same rule as your own
  turns in its thread (above). The watcher tells the dispatcher how each ended.
- starts a ticket's run, as a `loop-dispatcher-start` run, one of the project's at a time (a
  start that pauses gives its place back, and checks again when it resumes), checking in the same
  step that starts it: that the ticket is the project's (resolved to it, writable, and in one of
  its own tracker bindings, as `issues.bound` says, not just a team its account reaches), open
  and with its labels; that the owner said yes to it as it reads now, or a warden permit lets the
  loop pick up the repo's tickets; and that fewer of the project's runs are going than "Tickets at a
  time" (paused ones count; running, waiting and paused runs are read at once, a page at a time
  by when each started, so a run resumed or paused while they are read is still counted). A
  ticket whose run ended without a merge can start again, as below. A run started so skips the
  pickup question only while the text the run read at its start, which its agents get, is the
  approved text, the ticket still reads so when the run reaches the question, read afresh then,
  and the project's dispatcher is on; an edit after the Yes asks again, and with the dispatcher
  off the loop asks as it did before it had one.
- asks the owner to close one of the project's tickets, as Done or Cancelled, as a
  `loop-dispatcher-close` run whose card says why. Only a Yes from an app the owner signed in to
  moves it, to the project's done state or the tracker's cancelled one. It is refused for a ticket
  closed already, one whose run is going (end the run first), and a tracker that names no such state,
  and all of that is read again after the Yes, in turn with the project's starts. The watcher
  tells the dispatcher how each ended. A run the owner starts by hand takes no turn: one begun as
  its ticket is being moved, before it names the ticket, isn't seen and goes on, on a closed ticket.
- sends a message to a run's builder. One at work on this server gets it in the turn it is working
  on, which keeps nothing: also one marked `beforeMerge` is then the builder's to heed. Otherwise
  the run keeps it, under `run-messages/<run id>/`, and its next builder step starts with every
  message kept, in order, in a step named `<builder step>/messages` ("Messages from the
  dispatcher"). The answer says which it was, so the dispatcher needs no wake-up to try again. The
  brief quotes each and says it comes from the dispatcher, an agent, not the owner. Only a builder
  gets one: a reviewer judges without the dispatcher's word, and no card shows it. A builder step
  that starts its job again, as once you resume a run that paused at it, starts with what came
  since too; the run's page shows only what the step was first given. Where no thread could be made
  for its agent, as with its machine away, resuming asks for that same thread with the brief it had,
  and what came since waits for the next builder step.
  - `beforeMerge` marks a message whose point must be fixed before the merge: the run then does a
    fix round instead of asking to merge (step 6). Once the run is at its merge it keeps no such
    message, and the answer says to put advice on the merge card instead.
  - A run keeps at most 20 messages at once, 40,000 characters in all, each until the builder step
    it was given to is done. If the run ends before that, the watcher says so, with their text, when
    it tells the dispatcher of the end: whole, up to 50,000 characters as quoted, where a quote mark
    counts double. That holds for a run of the project's tickets the watcher otherwise tells
    nothing of, as one started by hand. They stay in the store until that message was sent, so an
    entry moved to another project before then loses none: the project's next dispatcher is told.
  - A run that began before runs kept messages keeps none, and says so.
- proposes an experiment, as a `loop-dispatcher-experiment` run under
  `loop/dispatcher-experiment-proposals/<project id>/`: one run of a workflow that the project's
  entry in `projects.json` lists in `experiments` (none without it) and that says what its input is
  held to (its `experiment` option: the project, the most it may spend and when it stops). The
  workflow's own schema checks the input first, unknown fields refused, so a card shows only what
  a run would be given, with the cost in its title. A Yes from an app you signed in to starts one
  run, keyed by the proposal under `loop/dispatcher-experiments/<project id>/`, if the dispatcher
  is still on, the workflow is still listed and it still reads the input as the card showed. The
  workflow holds the run to its limits; the proposal only shows them. A project has one experiment
  on a card or going at a time, one started by hand of a workflow it lists included, and it takes
  no place in the owner's number. The watcher tells the dispatcher once when it ends, pauses or
  asks. One that reached a limit has ended, and nothing resumes it: more takes a new card.
- takes back an open card it put up itself for the project: a question or a proposal of any kind
  (`withdraw`; without a run it lists them). The engine closes the card in one write, so an answer
  that came first stands, is acted on and is told. The run ends saying that the dispatcher took it
  back, does nothing else, and wakes no one. A card taken back by anyone else, or a run cancelled
  by anyone, the dispatcher too, is still told. It can't take back a question of a ticket's run,
  the owner's, or another project's.
- puts a new proposal in the place of an open one (`replaces`, the old one's run). The new card's
  own run takes the old one back once its card is up (`in-place`), so the owner has no moment
  without a card, and one that never gets a card leaves the old one up. If the owner answered the old
  one first, that answer stands and the new card is taken back, which the dispatcher is told. If they
  answered both in that moment, only the old one's answer counts, unless it was No. A
  change to a ticket always takes the place of the dispatcher's open change to that ticket, named or
  not, and a Yes to the older one after the newer card went up does nothing, which the dispatcher is
  told, so an answer can't bring back an older text. Other kinds are replaced only when named.
- puts one line of advice under an open question of one of the project's ticket runs, or under a
  card of its own: at most 300 characters, or 1,000 where the owner can send it on as their own
  instruction (steps 5 and 6). It answers nothing. The dispatcher is told never to ask the owner to
  copy or paste text, but to put it there.
- sets itself a wake-up, as a `loop-dispatcher-wake` run under `loop/dispatcher-wakes/<project id>/`
  that sleeps up to 30 days, then ends with the line it was set with. The watcher tells it as it
  tells a proposal's end, so it counts to "Messages an hour" like any other news; one cancelled
  tells it nothing. T3's own scheduled tasks aren't its: a message from one waits for its next wake,
  as anyone else's does.

A ticket whose last run ended without a merge starts again only on a new Yes: to the ticket as it
now reads, answered after that run ended, and not used by another start. The dispatcher asks for it
as for a changed ticket, with new text or the same, and the card says in a line above the text that
the ticket ran before and how that run ended. A permit never starts a ticket a second time. A
ticket with a run going, waiting or paused doesn't start, nor does one that merged: a run of it
completed, or GitHub shows a merged pull request from any of its runs' branches. If GitHub can't
be read, nothing starts.

- The first run keeps the ticket's key, and each later one adds `try:<n>/` to it. Everything that
  looks up a ticket's run takes the one with the highest number (`ticketTry` in `lib/keys.ts`).
- The start marks the Yes as used by the new run's key just before it starts that key, in one step.
  Cut off by a restart, the step finds its own mark and starts the same key, which is one run.
- The Yes counts from when the owner answered (`answered`), not from when it was kept (`at`): a
  proposal can pause in between, and a run can end meanwhile. A Yes kept before `answered` was
  starts no ticket a second time.
- Each later run builds on a branch of its own, `loop/<key>-<digest>-<n>`, and opens a new pull
  request. Before it builds, it comments once on any pull request an earlier run left open, naming
  itself and its branch, and leaves it open and unchanged. Closing it is yours.
- If the ticket no longer reads as you said yes to when a later run reaches the pickup question, it
  asks you, whatever a permit allows.

The sites a dispatcher's box may reach are the usual ones (`USUAL_SITES` in
`apps/server/src/workflows/dispatcherSites.ts`: GitHub and what it serves downloads and CI logs
from, and the npm, PyPI, crates.io, Go and Ruby registries), with what the project's settings add
and take away. The server gives them in the step the warden reads, for a step of a dispatcher that is on and
no other, and works them out afresh at each read. A name covers that site alone; `*.example.com`
covers `example.com` and every site under it. Over SSH it reaches only the sites named for that,
each for itself alone, less those refused either way, and never GitHub, whose pushes go through the
gate. Its log sites are the ones GitHub lists for Actions
at `https://api.github.com/meta`, by number: when GitHub adds one, the dispatcher asks for it as
for any site.

Nothing it reads widens what it may do: a ticket's text can't approve itself. A V3 Studio project
with a dispatcher on has one loop entry: the settings refuse another entry in it. Of settings saved
otherwise before that rule, only the first entry by name with a dispatcher has it on, and no entry
in that project starts runs through intake or sweep. A proposal files or changes, and a start
starts, for the dispatcher as it is when it acts, read again then: one turned off or moved since
acts for no one.

`loop-dispatch-watch` looks every minute while any project has its dispatcher on, and has no
timer otherwise, so a server that uses none runs nothing new. It reads a project's newest ticket
runs and every one still going, however old. It tells the dispatcher once when a ticket's run ends,
pauses on a failed step (each pause again is another event), asks the owner a question, or its
review doesn't settle (`unsettled/<round>`; neither question is told once the dispatcher has put its
advice under it, as below), what a look of a run's own queues (its ticket edited
without the owner's Yes, or changed before a merge they said yes to), when the reviews of a round
are in, with what each reviewer found and who wasn't asked, since a finding ended the round first,
and once each time fewer runs than "Tickets at a time" are going and no open ticket of the project's labels is left without a run (or with an ended one
and a Yes given since to the ticket as it reads, which waits for its next run). While fewer are
going and such tickets wait, it tells the dispatcher how many: once when that becomes true, and again
only when a run ends or a ticket it wasn't told of becomes ready (the tickets told are kept in the
same store key). The tracker is read for that at most every five minutes, and at once after a run
ends, reading every page of the listing; a listing that left out a scope it couldn't read tells
neither. Its first look at a project only notes the runs as they are, telling none of their events
but messages left with one, though it tells whether ready tickets wait or none is left.

A message in the dispatcher's chat from anyone but you in a signed-in app (an agent, a command-line
token, a schedule or a guest) wakes it too, within the same look and the same hourly limit, quoted
as information and never as your word. The server keeps each under
`dispatcher-messages/<project id>/` in the write that puts it in the chat, and the wake that tells
it removes it as it counts as sent, so each is told once. A wake cut off because its run was
cancelled, as when you turn the dispatcher off, counts as sent, as a turn you stop does. With the
dispatcher off the sender is refused at once, and nothing waits.

A round's reviews are one event, which the run queues itself (`told/<round>`, by `reviewsIn` in
`lib/tellDispatcher.ts`) once the round's reviews are done and the PR is read again: a round whose head was
pushed over meanwhile is reviewed again and never told. The run doesn't signal the dispatcher; the
watcher's next look does, within a minute, so a question the run asks before that look comes in the
same message; one asked later, as after a proof, wakes it again. So the dispatcher needs no wake-up
of its own to look.

That a question is open is no news to a dispatcher that has already put its advice under it. Just
before each try to send a message (`wake/<n>/<k>/news`) the run leaves out the questions advised on
since, also in the turn the message waited for, and sends nothing when none of its news is left.
Advice counts for one asking of a question: the next one, or the same asked again, is told, and so
is how the run ends once you answered.

It writes to you only when something changed for you: a card that just went up, a merge, a failure
you should know of, or an answer to what you wrote. Its first sentence says what you have to do, or
is "Nothing for you to do." when that is nothing. A wake without such news ends with that line alone,
so its chat shows that it looked. A card that was open before isn't brought up again: Needs you lists
it, and the digest names it once. These are words in its brief and at the end of each wake
(`WHEN_TO_WRITE` in `lib/wakes.ts`), not a rule code holds it to.

What code does is hold back the notice that its thread is done: none comes when its reply begins with
that line, and with the line alone the thread isn't marked unread either. The server reads it by the
same words (`apps/server/src/orchestration-v2/dispatcherReply.ts`; a test keeps the two the same), so
any other reply, a turn that failed and a message sent with a tool notify as before. New cards notify
by themselves, whatever it writes.

A project can also have a daily digest and a weekly report from its dispatcher, each off until you
turn it on in its settings, at the times and in the time zone you give there. V3 Studio writes the
facts (`factsOf` in `lib/reports.ts`): the open questions, what merged or ended since the last one,
what is being built, the next ready tickets, and what the warden says was spent of the daily limit.
The dispatcher's reply is the digest: those lines as they are, with its own words around them, which
in the weekly report follow a brief you can edit. The run checks that every line is there, asks once
more if one isn't, and then sends the facts alone. Your phones get one notice of each, once it is
done. With nothing waiting, ended or being built, none is sent.

- The facts know the merges of the loop's runs alone; the dispatcher may add others in its words.
- Spending needs a warden that shows it (`settings` in `loop/warden/README.md`); with an older one,
  or one that doesn't answer, the digest leaves it out. Its days are UTC, whatever the time zone.
- A digest counts to "Messages an hour" and waits for a busy thread, so it can come late.

What a maintainer could get wrong:

- One digest for each time: the watcher moves a digest's mark (`reports` in `Watched`) and queues it
  in one write, so a restart queues none twice, and days off queue one that tells them all. Turned
  on, or given new times, it starts from then. Its facts are read as the message goes, but what
  ended is told by the window queued with it, so no merge falls between two digests or in both.
  Turned off, one that is queued or waits for a busy thread is dropped.
- A digest is a batch of its own in the same queue, and adds no step to the run, so a run journaled
  before there were digests replays as it was.
- The notice to the phones is left in the store by the write that counts the digest as sent, and the
  server removes it before it sends it: one that Apple doesn't take is lost, never sent twice.
- Exactly once: the watcher keeps the ids it told and the queued events in one store key, changed
  in one transaction; the dispatcher's run takes a batch in a step, which notes in that key which
  batch took which events, so a batch run again after a restart sends the same ones, and journals
  the message. Never move that bookkeeping into memory.
- One message a batch, at most "Messages an hour" in any hour: past it the run sleeps until the
  oldest of the hour's wakes is an hour old, and events wait in the queue. When the wakes went is
  kept in the same store key, so the cap holds across runs. A thread busy with a turn, a question
  or background work is tried again each minute, for a day; a thread that took no wake by then ends
  the run after an hour's rest, and the next run tells the same events in that thread or a new one.
  A turn that finds its provider's sign-in changing waits up to 15 minutes for it to end, as any
  step's does; a wake or a brief whose turn still never started ends the run the same way, and the
  next run sends it again. One whose turn did start counts as sent, even if it then failed, and so
  does a first brief whose worktree couldn't be made: Retry in its thread sends that one.
  A wake never interrupts a turn, and the first brief counts against the cap too, even one whose
  turn was stopped. No step of the run pauses: one that can't start a thread rests an hour and ends.
- Text from tickets, PRs and agents reaches the message only quoted, on one line and cut short.
  The owner's answer to a dispatcher's question, the question, and the dispatcher's own messages a
  builder wasn't done with are quoted whole; a message that would grow too long leaves the rest of
  its events to the next.
- A run hands its thread on after 200 wakes, so its journal stays short: the watcher starts the
  next run, which continues the same thread. A run cancelled, stopped or paused stays so until the
  loop's settings are next saved or the server starts again (turning the dispatcher off and on
  saves them); then the next run takes over the thread and what waited. Turning it off cancels the
  run; with no project's dispatcher on, the run ends itself at its next hourly look instead.
- Before each message a run checks that its dispatcher is still on and its entry still in the same
  V3 Studio project, and ends if not. Moved, the watcher starts afresh in the new project, telling
  nothing of the old one's runs, and the next run starts a thread there. Threads are kept per
  project, and the settings can name an earlier thread only if a dispatcher run made it in that
  project.

Before a project turns it on, the server's machine needs:

1. The warden and `loop-box` built from this version, which know the `dispatcher` role. The
   warden gives its sessions a token to use `git` and `gh` on the project's repo, but not to merge:
   the GitHub App needs two more permissions for it, and the base branch its rules
   (`loop/warden/README.md`, "The GitHub App" and "The rules the owner sets on GitHub").
2. The dispatcher image, built on the project's builder image, as the `dispatcher` role's in the
   project's `images` in the box config, so its steps start a box; and the project's home folder,
   which it keeps between wakes (`loop/boxes/README.md`, "The dispatcher image" and "The
   dispatcher's home").
3. A warden policy that permits `Loop::Agent` the action `credentials` on the project's repo for
   the dispatcher's steps: `thread`, each `thread/<try>`, `thread/new` and each `wake/<n>/<try>`.
4. Its model on a provider instance whose binary is the box launcher, as the other steps'. Without
   one named, it is Opus 5.6 on the builder's instance.

A project whose agents run in a linked `environment` can't turn it on.

## A command as root

`loop-root-command` runs one command as root on this server, on your Yes, with no password typed. A thread
of yours on the server, or one that reaches the server over ssh, starts it. It needs `v3studio-root` and your
phone added on the server (`loop/update/README.md`). Without either, nothing runs and the run says so:

```sh
v3studio workflow start loop-root-command --key restart-example-1 --input '{
  "does": "Restarts the example service with its new settings.",
  "reason": "They changed today, and it reads them only as it starts.",
  "command": ["./restart.sh", "example"],
  "scripts": [{ "name": "restart.sh", "text": "#!/bin/bash\nsystemctl restart \"$1\"" }],
  "minutes": 5
}'
v3studio workflow show RUN  # how it ended, and the last it printed
```

- `command` is a list, a program and its arguments, and no shell reads it. For a pipe or a variable, send a
  script. The scripts are in the folder the command starts in: `["./restart.sh"]` or `["bash", "restart.sh"]`.
- The card shows the agent's words, marked as its own, then the server's name, the exact command and each
  script whole. What a card can't show as it is gets none: the run stops and says which part. Nothing is cut.
  - `does` and `reason`: 300 characters each, on one line, of letters, digits, single spaces and
    `. / # , ( ) : + @ = ' & _ -`. An app could change how some of these look, so a `_` stands between letters
    or digits, and no path starts with a `/`: name a file by its last part, and its path in the command.
  - `command`: 100 words, and 1,000 characters as shown. The program's name has letters, digits and
    `. / _ + -` only, and doesn't start with `-`. No word has a tab or a line's end.
  - `scripts`: 5, with 8,000 characters together and none empty. Each has a file name of its own, of 64
    letters, digits and `. _ -`, that starts with a letter or digit and has a `_` only between two of them.
  - The command and the scripts are plain ASCII, without a backtick, `**` or `__`.
  - `minutes`: 1 to 240.
- The card waits a day. You say Yes on your phone, which signs it; No works everywhere. Your Yes counts for 15
  minutes, for one start, and only from a device the server's owner has confirmed. `v3studio-root`
  (`loop/update/README.md`) has the warden read it from the question, so nothing this workflow, its input or the
  agent says later changes what runs.
- The run says how it ended and shows the last it printed, which the agent reads too. All of it is in the log
  the run names, for root alone.
- An agent in a box can't start it: no role has a tool that starts a workflow by its name.

## The use of a login

`loop-login` asks you whether an agent may use one of your stored logins. V3 Studio starts it when an agent, in a
thread or as a project's dispatcher, calls `t3_logins`. It needs the store of logins (`loop/vault/README.md`)
and your phone added on the server.

- The card shows the login's name and user name, the site, the MCP server a key is for, the thread,
  the project, and the agent's reason, marked as its own words. It says what your Yes allows and what the agent can
  do afterwards. Its last line has the login's number, the tab or header, and the thread's id, for the record.
  A sign in a name that a card could show as something else is a `#` there.
- You say Yes on your phone, which signs it: "Yes, once", or for a tab "Yes, for this thread". No works everywhere.
- The card goes when the agent stops waiting, after 30 minutes at most, or when V3 Studio starts again.
- On a Yes, V3 Studio asks the store for the values and types them into the page, or saves the key in the MCP
  server's settings. The run waits up to 10 minutes to hear how that went, and its line says it.
- The store reads the Yes itself, through the warden, from the question. Nothing this workflow, its input or the
  agent says later changes what is given out.

## What the cards show

An agent's words that your answer acts on (a plan, a proposed ticket, what to prove and why, a
question the proof asks, a dispatcher's own question and its choices, the reviewers' points when
reviews don't settle) are in a fenced block: on the web Markdown and HTML in them show as text,
and the phone shows the same text without the block. The loop's own words around them stay outside the block.
In the block, in a card's title and beside the choices of a proof's or a dispatcher's question, a character no app draws, or
one that reorders the text beside it, is spelled out, as `<U+202E>`. One that writing or emoji
need stays: a joiner within an emoji or a script such as Persian, or a variation selector right
after what it changes. A
proof takes no file whose name the cards couldn't show.

## Setting it up

V3 Studio loads every top-level `.ts` file in the folder it watches. Point the server's
workflows folder at this folder, or copy `ticket.ts` and `lib/` into it.

The loop's settings are changed in the app: Workflows, then Settings, or Settings, then
Workflows. `ticket.ts` declares them with `T3.settings("loop", …)` (in `lib/projects.ts`), and
the server keeps every version in its own database, with who saved it, a history and undo. Only
a signed-in app can save them; an MCP client, a thread, a run or a token issued from the command
line can't. A save is checked whole first, so a refused one changes nothing, and a run keeps the
settings it started with. A brief's page there lists its blanks, such as `{{ticket.body}}`:
`BLANKS` in `lib/briefs.ts` names them, beside the code that fills them in.

`projects.json` next to `ticket.ts`, or the file `LOOP_PROJECTS` names, still holds what
belongs to the machine (the warden, the GitHub App, the box command, each project's
`environment`, `checkout`, `worktrees`, `briefs` folder and `pictures`). The first time the
file loads with nothing saved, the server imports the per-project fields from it, and each
brief from the project's `briefs` folder, as version 1. After that, the app's values are the ones in force.

A project's reviewers are the app's too. There they are Reviewer 1, Reviewer 2 and so on, in
order, each with a model of its own, its reasoning, and whether it looks at pictures. The arrows
beside one move it up or down; when they take turns, the first one reviews first. Adding,
removing, moving and changing one is in the history and can be undone, and at least two stay. A run keeps
the reviewers it started with. Every one of them must approve, and the warden refuses a merge from a
run with fewer than its `gate.reviewers` (`loop/warden/README.md`), a number only the owner changes,
on the server.

Settings saved while `projects.json` still said which reviewers there are take them over from it
once, when the file first loads: each on the model the app had given it, and looking at pictures
where `pictures.seeing` named it. The history shows it as "Took over
reviewers from the server's settings file".
From then on nothing reads `reviewers` or `seeing` there for that project, and both can go.

One thing still comes from the files each time `ticket.ts` loads: a project's reviewer brief
(`reviewer.md`), which is read only in the app. Change it in the briefs folder, then touch
`ticket.ts`.

Proving with Aristotle is set per project in the app too ("Prove with Aristotle", under
"More"), off unless you choose otherwise; Aristotle's CLI and login folder stay in `projects.json` (see "Proving
with Aristotle").

`projects.example.json` shows every field but proving's. Copy it and fill it in. Keep the real file, the
briefs and any allowlists off GitHub: `.gitignore` already leaves out `projects.json` and
`briefs/`.

- `warden.path` is the warden's socket. `github.app` is the loop's own App: its client id,
  its private key's file and its installation. Each call mints a token for that one repo.
- `models` says which models each role can run on this server: `planner`, `builder`, `reviewers`
  and `dispatcher`, each a list of names, where `claude-*` is every name that starts so. The app
  lists only those for the role and marks a saved model that isn't among them. A save that gives a
  role another model is refused, and says why; one that the role had before stays until you change
  it. Name what the role's box can reach and the warden's proxy has a price for: with another model,
  the run would only fail once it is under way. A role left out takes any model, and one that uses
  the server's default model isn't checked. A change here counts once the server loads the loop's
  files again: when one of them changes, or at its next start.
- `github.gate_app` is the login the warden's App posts `loop/gate` statuses as.
- Each project names its V3 Studio project id, `repo`, `base`, the ticket `labels`, the
  `done` state, an optional `started` state (unset, the run moves nothing at pickup), its
  `briefs` folder (`dispatch.md`, `builder.md`, `reviewer.md`, see
  `briefs.example/`), the models, two or more `reviewers` with distinct names and models (read
  only when the project comes into the app), an optional `review_order` (`turns`, the default, or
  `together`), `rounds`, an optional `late_round` (4 by default), `merge_method`, `timeouts`, CI polling, and optional `last_checks`
  (`label` and `check`, both or neither; "The last checks", above).
- `on: false` has a project come into the app turned off, as the setup's own entries do. It is read only
  then; the app's switch counts afterwards.
- `pictures` names the project's screens as globs: `paths` for those a loop box's browser can
  show, and `phone` for a phone app's, which no box can run. `seeing` names the `reviewers` that
  look at pictures, and is read only with them. `check` names a check of `loop/checks` that answers
  every pull request and takes pictures, such as `{ "name": "iPhone check", "guide":
  "docs/operations/09_iphone-pictures.md" }`: `guide` is the file in the repository that the builder's
  brief points to. Give such a project enough looks for the check's longest wait and run (`loop/checks/README.md`). Without `pictures`, no change needs pictures. The builder's and reviewers' briefs name the
  screens, and say to take and look at pictures.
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

On the warden's side, the gate's `reviewers` is the fewest a run may merge with, and its
principal for this workflow is `Loop::Agent::"loop-ticket"`.

Triggers come from the settings when the file loads. A save in the app loads `ticket.ts`
again, so intake follows it. After editing `projects.json`, touch `ticket.ts` so the server
loads it again. On a server set up for `v3studio-update` the file is root's:
`sudo touch /opt/v3studio/current/loop/workflows/ticket.ts` (`loop/update/README.md`).

### How the settings page is laid out

`LOOP` in `lib/projects.ts` says how the page is drawn; neither app keeps a list of names. A field
with `more: true` stands under the folded "More", which names the values that differ from their
defaults while it is closed. A field all projects share stands there too, marked so. A field with
`when` does nothing while the switches it names are off, so the page leaves it out and its value
stays. An app from before these shows every field at once.

What can be picked is picked. A `text` says how with `pick`: a time `zone`, a `time` of day, several
`times`, or `sites` (whose `pattern` lets the app refuse a wrong name at once, and show `*.example.com`
only where it is taken; `pickHelp` says why a right name is refused). The first two are never optional. A `number` lists common
values in `picks`; any other between its `min` and `max` is typed under "Custom…". `takes` names the span that each
of them lasts, so the app says how long that many take. `pickHelp` stands in place of `help` where the
value is picked, and says nothing of how to type it. All of this only tells the app how to ask: the value
is stored as before, `08:30 18:00`, and `check` still checks it. An app that doesn't know a `pick` shows
a text field with `help`. `test/projects.test.ts` fails on a text or a number that can only be typed,
unless the reason is stated there.

Titles, help and the texts of `lib/outside.ts` are for a person who never read this code:
`test/settingsWords.test.ts` fails on the words they may not use.

### Setting up a project

A project is set up from V3 Studio, on one Yes. All of "What a project needs on the server", below, is
then done for you. Once, before the first one, the owner runs `sudo loop/update/setup.sh`
(`loop/update/README.md`), and V3 Studio's user must be able to write the file `LOOP_PROJECTS` names, and
its folder.

`loop-project-proposal` fills in every choice, each with a short reason, and changes nothing:

- Code reads the project, its tracker's labels and states, this server's workspaces and site lists
  (`v3studio-project list`), and GitHub, as whoever the server is signed in as. The checks proposed are
  those that ran on every one of the newest pull requests.
- One call to a model with no tools picks a workspace and a site list and drafts what every agent is told.
  It gets the README and the build and CI files as quoted text. It is the planner of the first project set
  up here, else a model of the server's own. A pick that isn't in its list, or text a card can't show, is
  dropped, and the rules fill in the choice or leave it to you.
- What its workspace lacks: rules read what the CI, the README and the build files install with apt, the
  model names what else the project needs, and code keeps what Ubuntu 24.04 has and the picked workspace
  doesn't (`v3studio-project packages`). What the CI gets from elsewhere is named as left out.
- **The project's own image file** can take the place of those tools: if the newest commit of the base has
  `loop/Containerfile`, it proposes that, and other files named like image files are there to pick. For a
  project that is built from one already, it proposes the newer commit only if the file's text is another
  there. Without such a file nothing is said of it. In a repository so large that GitHub doesn't list all
  its files, some others may be missing from the list.
- A repository without checks is proposed one named `Test`, builders that may change the checks, and a
  first ticket that adds it. The check is required from the start, so nothing merges before that ticket.
- **Where its tickets live** is a pick from a list: V3 Studio's own list with each start of a number it has,
  up to three new ones made from the project's name, GitHub's issues of the repository, and the list the
  project is bound to already, which is what it proposes. For a project bound to none it proposes V3 Studio's
  own list. The labels and states offered are the picked list's. Two projects may share a list; their labels
  tell the tickets apart.
- After a setup that ended with something missing, it proposes what you chose then.

`loop-project-setup` checks every choice again and asks once, on a card that holds all of it. After the Yes:

1. **Its workspace,** if you picked packages or an image file for it: root's `v3studio-project build` has
   it built and tried (`loop/boxes/README.md`, "A project's own packages" and "A project's own image
   file"). An image file is taken from the base's newest commit, also when the form offered an older one.
   Only the one in use stays at its commit, while the base has that. Code reads the file's text there for
   the card, which names the commit, and has the project's folder fetch it. If only Ubuntu's archive
   doesn't answer, it waits five minutes and builds again by itself, three times at most, on the same Yes.
   If it fails, nothing changes, and the part says why, with the package or the file's part if it was one.
2. **The server's settings:** root's `v3studio-project add` reads the Yes itself, by the warden's rules, and
   adds the project's own entries. Until it has, nothing else changes. It waits for a moment in which no
   agent is at work, for a day or so if it has to.
3. **GitHub access:** each of the two GitHub Apps has to reach the repository. If this server's sign-in
   can't let one in, a card has the link, and the run goes on by itself once it is in.
4. **The first commit,** for an empty repository: a README with its name.
5. **Folders and instructions:** the worktrees' folder, and the project's briefs, which are
   `briefs.example/` with the instructions at the end, beside the other projects' briefs.
6. **Where its tickets live:** the project is bound to the list you picked, as the settings page does it, and
   the labels it needs are made if the list is V3 Studio's own. It stops there, and says so, if the project is
   bound to another list than the card names by then, or if a run works on one of its tickets. Tickets filed
   before stay where they are.
7. **The workflows' settings:** an entry in `projects.json` and in the app, both off. Turning it on, and a
   project dispatcher, stays with you.
8. **GitHub's branch rules:** the two rulesets of `loop/warden/README.md`, "The rules the owner sets on
   GitHub", for the project's base.
9. **The first ticket,** if there is one.

Then it reads all of it back. It ends "Set up.", or says what is missing and what to do. Started again with
the same choices, and a new Yes, it goes on from there: each part looks first and adds only what isn't
there. It never changes what is set already, so a choice that differs is refused before the card. The one
exception is the packages or the image file: another proposal and setup of the same project change them.
Two setups of one project take turns on all that comes after GitHub access, so nothing is added twice.

Two more runs belong to it. `loop-package-search` looks in Ubuntu's list for the page: each search is a run
that ends as skipped, with its answer in the step `search`, so the server keeps the newest 500 and deletes
older ones about an hour after they ended. `loop-workspace-rebuild` builds each project's own workspace
again once a day if its standard one changed. Ubuntu's list, 28 MB from `snapshot.ubuntu.com`, is read once
after each start of the server and kept in memory.

Known limits:

- It works with github.com only, not with a GitHub of your own.
- A project whose briefs no setup wrote keeps them, so what it still lacks is set by hand, packages for its
  workspace too.
- A label is made on V3 Studio's own list alone, not on GitHub or another tracker. A standard workspace is
  not made.
- A project on several lists at once, as one with tickets brought over from Linear can be, keeps them all.
  Change them in the project's settings.
- Tickets can move to V3 Studio's own list or GitHub's issues only. Another tracker is offered when the
  project is bound to it already; connecting one is in the project's settings.
- The page offers the choice once the warden is as new as V3 Studio, which an ordinary update of the server
  sees to. Until then, and for an app that doesn't know the choice, a project keeps the list it has.
- Packages come from Ubuntu's `main` and `universe` alone. What else a project needs takes an image file.
- A card shows an image file whole, so it holds plain English letters and signs, without backticks, `**` or
  `__`, and 16000 characters at most. What needs those goes in a script beside it, which the card doesn't show.
- The page offers an image file once the warden is as new as V3 Studio, and the owner has run
  `sudo loop/update/setup.sh` again, which brings the server the command that builds one.
- A GitHub repository with issue statuses of its own tells them only once it has an issue. Until then you
  are offered GitHub's usual ones. If the setup files a first ticket, its end says to pick others in the
  settings; without one, look at them there yourself once there is an issue.
- Only the base gets rules. If GitHub's default branch is another, the proposal says so.
- GitHub has no rulesets for a private repository on its free plan. The setup says so, and the gate holds
  every merge until the rules are there.
- GitHub lets only some sign-ins add a repository to an App (a classic token with the `repo` scope). With
  any other, you get the card.
- If V3 Studio stops in the second between filing the first ticket and noting it, the next try finds the
  ticket by its title, text and labels. One you changed in that second is filed again, and so is one that
  GitHub's search doesn't show yet.

### What a project needs on the server

The settings page lists under "Before it can run" what a project still lacks, and what can't be
checked from there until its first merge. "Setting up a project", above, does all of it. By hand, the owner
sets it on the server's machine and on GitHub, never in the app. For a project `owner/repo`:

1. **Merging is set up.** In the warden's config, `/var/lib/loop-warden/config.json`, add the
   repository in lower case to `gate.repos`, with its `required_checks`, and the account's
   installation of the warden's App to `github.installations`. Its policies must allow the
   repository too (`loop/warden/README.md`, "The config" and "Policy").
2. **It has a daily spending limit.** In the same file, add the project's V3 Studio id
   (`v3studio project list`) to `daily_floors`, in millionths of a dollar a UTC day: `20000000` is
   $20. Without an entry it may spend nothing. `builders_change_ci` there is "The builder may change
   the checks".
3. **The server has it on its list.** In `projects.json`, add an entry to `projects` under the name
   that the page asks for, with `briefs`, the folder of its briefs. Until then it stays off.
4. **Its folders are there.** In that entry, `checkout` is the repository's clone and `worktrees` the
   folder that V3 Studio makes its worktrees in. Both must exist.
5. **Its agents can reach the repository.** Name it, with its folders and images, in the box config's
   `projects`, and with its allowlist in the proxy config's `projects`
   (`loop/boxes/README.md`, "The config" and "The proxy's config").
6. **GitHub lets only approved changes in.** Set the branch rules in `loop/warden/README.md`, "The
   rules the owner sets on GitHub".

Two more are for every project: `gate.reviewers` is the fewest reviewers to merge, and
`gate.confirmed_sessions` your devices that can confirm. "The server accepts these reviewers" is
missing while the warden is from before it counted reviewers: install this version's
(`loop/warden/README.md`, "Running it"). The experiments a project's dispatcher may start are the
workflow names in its `projects.json` entry's `experiments`.

After a change to the warden's config or policies, `sudo systemctl restart loop-warden`; after one to
`projects.json`, touch `ticket.ts`. If the page says that the spending limit couldn't be read,
`systemctl status loop-warden` says whether the warden runs, and V3 Studio's output has the reason.

## Not yet

- Boxed steps need the owner's one-time setup (`loop/boxes/README.md`, "Setup"). The agent
  steps pass their role (`builder`, `reviewer`, `dispatch`) and the server decides what runs
  them. A boxed step works in a checkout of its own, so its work reaches the run only by push.

## Tests

`vp run test` from this folder runs the unit tests (briefs, decisions, a fix step's outcome, question bodies, the
GitHub client) and the end-to-end runs. The end-to-end runs use the server's own loader and
engine on a throwaway database, with stub agents and stand-ins for GitHub, the warden and
the tracker. They cover a clean merge, a CI failure fixed, review changes, reviewers taking turns or
all at once (over a restart between two, with one that fails, and in a run from before there was a
choice), reviews beside the tests (`test/sideBySide.test.ts`: each order they can end in, a push, a
conflict or a check that fails between, a walk that ends after the reviews, a label that comes late, a restart at each point, a proof, a merge card open meanwhile, and a run from before
them), late rounds, the last checks (`test/lastChecks.test.ts`: passed, failed and then fixed, never there, cancelled, skipped (also while the merge card is open, and as the gate
answers), a push and a restart during the wait, a label of somebody else's, and a project without them), a point the builder can't settle, the builder's
answers reaching the next round (and with nothing pushed), a ticket started again after its run
ended, a push during review, rounds running out,
points that don't fall (the owner's instruction reaching every later agent, also after a restart,
and a run past round 5 when that landed), an approval with small points, a refused gate, the merge question and the summary on it (`test/mergeCard.test.ts`), a Merge from a device that isn't on the warden's list, a merge the owner sends back (twice before
it merges, with nothing pushed for it, a push meanwhile, a restart before the fix, and a run that asked before
this answer existed), a failed job's log (and an App that may not read it), a draft taken out of draft
(and the checks that starts, and GitHub refusing it), the owner's hold, a gate
status for another PR on the same commit, the pickup and permit questions, the move to the
started state (and when it moves nothing), a run in flight when that step lands or when builders
began to answer, a linked machine,
a PR from the wrong branch, the sweep starting a ticket once (also under two fitting entries,
and past a ticket the engine won't start again), a dispatcher's messages kept for the builder
(over a restart, before a merge and with its card open, and by a run from before runs kept any), a
ticket changed while it is built (during a build, a review and with the merge card open, over a
restart, by an edit no one approved, and in a run from before runs looked),
and the cleanup against a real git checkout. The tests reach the warden
over loopback TCP, because some sandboxes refuse Unix sockets. Real runs use the socket.

The proof tests run a fake of Aristotle's CLI that behaves as its reference describes, never the
real one, so none is billed. `test/namedProofs.test.ts` has the named projects and the runs a ticket asks
for: a second ticket that goes on in the project, a file that differs there sent again or named,
two tickets taking turns, a restart that sends nothing twice, a check before the build, and a pull request
with only documents. `test/dispatcherProofs.test.ts` has what a dispatcher reads of them, and
`test/nights.test.ts` the nightly reviews: the scripts of the docs' workflow file with stand-ins for `gh` and
`docker`, and what V3 Studio reads of a night from a fake GitHub and the fake CLI.

The experiment's tests run stand-ins for Archimedes' trainer, controller and evaluator
(`test/fake-archimedes.mjs`), written for these tests: they speak the same command lines and files,
and hold none of Archimedes' code, tasks or results. They cover two rounds to a report, a restart
between a job's submission and its result, a lost reply, each limit but the evidence age (which the stand-in controller doesn't apply), a
cancelled run's cleanup,
missing, failed and damaged results and evaluations, the trainer question, and the agent held to
the owner's candidates.

The paid experiment's tests (`test/paid*.test.ts`) run a stand-in for a project's program
(`test/fake-paid.mjs`), which trains nothing and pays nothing, with the workflow's waits made short. They
cover a whole run, its words, a price above the Yes, a refusal by each limit, a failure in each part, answers
lost at every command, a server killed at every call, a cancel at each command, a program that can't run, falls
silent or doesn't stop, a second run waiting its turn, the daily bill, the program's build, and its variables.

The setup's tests (`test/project*.test.ts`) run stand-ins for `gh`, for `sudo` with root's command, for the
Apps' side of GitHub and for the model (`test/fake-setup.mjs`), on a real empty clone. They cover a Node, a C and
an empty repository, a README that gives orders to a model that follows them, a No, an answer from another
session or from no app, choices that don't fit, a service that doesn't start, rules GitHub refuses, an App
let in while the card is up, a project already there, and a stop at every change outside V3 Studio. Root's
command has its own, against real services (`loop/update/README.md`), and the warden's are in `loop/warden`.
