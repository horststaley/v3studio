# Workflows

The Workflows tab shows the work your projects have under way: each project with its tickets, experiments and the runs you started, what each one is doing now, and which one needs you. A project's dispatcher has one row at the top of its project; tap it to open its chat, where you talk with it, and tap **Its log** to open its run, which lists each time it woke, why, and what it answered. The runs that only keep things going, such as wake-ups and sweeps, wait behind one line at the end, and any of them that needs an answer, failed or paused shows by itself.

Workflows (Labs) are durable TypeScript scripts that chain agents, code steps, schedules, webhooks, issue/PR triggers, and human approvals into multi-stage runs that survive server restarts. Each completed step is checkpointed so restarts resume where they left off.

Use a **scheduled task** for a single prompt on a timer or webhook; use a **workflow** for multi-stage pipelines (e.g., triage → fix → approval → release).

## Enable workflows

Turn on **Settings → Labs → Workflows** on the server that will run them (or set `"workflowsEnabled": true` in `~/.v3studio/userdata/settings.json` on headless servers). Existing runs pause while disabled and resume when re-enabled.

## Set up a project

**Set up a project** gets a project ready for agents to work on its tickets. Press it in the Workflows tab's header, or in the workflow settings; while no project is set up, it is the one big button in the tab.

1. Pick the project. **Another repository** and **New repository** add one first and bring you back.
2. V3 Studio looks at the project, which can take a few minutes, and fills in every choice with a short reason: the repository and its branch, the most it may spend a day, the checks a change must pass, and where its agents work. The models and the rest are under **More**. Change only what you want to.
3. Look at **Where its tickets live**. A project without a list is offered V3 Studio's own. You can pick a start for its ticket numbers that you use already, a new one made from the project's name, or GitHub's issues of its repository. The labels and states to choose from follow the list you pick. Tickets filed before stay where they are.
4. Look over **Tools**: programs from Ubuntu's list that the project's own files say it needs and its workspace lacks, each with its reason. Switch off what you don't want. **Add a tool** finds others by name or by what they do. The server builds a workspace with them for this project alone; other projects keep theirs. An older server doesn't show this row. If the project needs more than Ubuntu has, put an image file in its repository, `loop/Containerfile`. V3 Studio then proposes to build the workspace from it, and **Added to it**, below the workspace, lets you pick that file or the tools. What such a file may do is in [`loop/boxes/README.md`](../../loop/boxes/README.md#a-projects-own-image-file).
5. Press **Set it up**. The run opens and shows all it will do; nothing is set up before your Yes. You can leave: the run goes on, and the same page finds it again.

Once it is ready, **Turn it on** starts work on the project's tickets and keeps a dispatcher going. From there you can also bring its tickets over from Linear, or write a first one. If something is missing, the run says what to do about it, and **Go on** in the list takes you back to finish it. What is done stays.

A tool that can't be added stops the setup before the project's workspace changes. The run says which one and why, and **Change the choices** takes you back to switch it off or pick another. To change the tools of a project that is set up, open its page again, press **Check its setup again**, change them and set it up again: agents get the new workspace once none is at work. So it is with a change to its image file: the server builds the new one only after you look at the project again and say Yes to it.

Your connection needs full access to the server, and a server that is too old says that it has to be updated.

## Create a workflow

Place `.ts` files in `~/.v3studio/workflows/` (or the path in `T3CODE_WORKFLOWS`). The server watches the folder and hot-reloads valid edits.

- **With an agent (recommended)**: Copy the [`t3-workflows` skill](https://github.com/horststaley/v3studio/blob/main/skills/t3-workflows/SKILL.md) into your agent's skills folder (e.g. `~/.claude/skills/` or `~/.agents/skills/`) and describe what you want.
- **Directly**: Edit files in `~/.v3studio/workflows/` or use **Edit workflow code** at the foot of the list on the Workflows page (**Open workflows** in the command palette; saving/deleting in the app requires terminal access).

Example (`~/.v3studio/workflows/release.ts`):

```ts
const { workflow, step, ask, stop, title } = T3;

export default workflow(
  "release",
  { version: 1, payload: Schema.Struct({ name: Schema.String }) },
  Effect.fn(function* (payload) {
    yield* title(`Release ${payload.name}`);
    const notes = yield* step("notes", { returns: Schema.String }, Effect.succeed("3 fixes"));
    const answer = yield* ask("ship", {
      title: `Ship ${payload.name}? ${notes}`,
      choices: ["Ship", "Hold"],
    });
    if (Option.isNone(answer) || answer.value.choice !== "Ship") return yield* stop("held back");
    return { shipped: payload.name };
  }),
);
```

- `T3`, `Effect`, `Schema`, and `Option` are globals—no imports needed.
- Filenames may use letters, digits, `-`, `_`, and `.`. Dot-files and subfolders are ignored (put shared helpers in a subfolder; edits to them reload the workflows that import them).
- **Versioning**: Keep older workflow versions defined while they have unfinished runs; bump `version` to deploy new steps alongside active runs.

### Words a run reads in

A run shows each step by its name made readable (`review/1/kimi` reads "Review 1 · kimi") unless the workflow gives it words. Give a workflow a plain name with `title: "Work on a ticket"` and say what a finished run came to with `outcome: (result) => "Merged #12"`. Give a step words with `label`, on `step`, `step.try`, `sleep`, `wait`, `agent`, `agent.try` and `ask`:

```ts
const verdict =
  yield *
  agent("review/1/kimi", {
    brief,
    returns: Verdict,
    label: {
      title: "Kimi is reviewing", // its row while it runs
      group: "Round 1", // the heading it sits under
      task: "Review commit 0c1d2e3, round 1", // what it was asked to do, from its start
      together: "2 reviews", // what it and the steps beside it are called while they run at once
      section: "Reviewing the fix", // the part of the run it folds into, as one row
      outcome: (v) =>
        v.approved ? "Kimi approved" : { text: "Kimi asked for 2 changes", points: v.findings },
    },
  });
yield * sleep("ci/wait-1", "1 minute", { label: { title: "Waiting for CI", bookkeeping: true } });
```

- `task` is a line, or `{ text, points }`, that the step's sheet shows from its start and after it ends: the findings a fix works on, the commit a review reads.
- Steps that run at the same time share a row, called by their `together` when they all give the same one, else "2 steps at once".
- What a step lists in `waiting`, such as `[{ title: "GLM", note: "Waits for Kimi" }]`, shows under it, in grey, while the step runs, and while the run is paused at it. Nothing there can be opened: it has no step of its own yet. Steps that share a row, and a section that is folded, don't show it.
- Steps in a row with the same `section`, under the same heading, are one row, folded until someone opens it. While it goes on, the row says its `section`, what its latest step says and how long it has taken; a question in it says it needs you, and the question itself still shows outside the fold. Give `{ text, stopped }` instead of a line to say what the row reads as once it failed, or the run stopped partway through it, such as "The check of the release stopped". Once it ends, it says what the last step shown in it came to and how long it took, and a failure shows on it too. A step shown between them, without that `section`, starts a new row. **Show all steps** lists every step on its own.
- On `step.try` and `agent.try`, `outcome` and a `bookkeeping` function are given the attempt, `{ outcome: "done", value }` or `{ outcome: "failed", reason }`: a failure the workflow takes as an answer reads by what its label says it came to. An `agent.try` failure also has `thread`, if one was started, and `neverStarted: true` if its turn failed, or a server restart cut it, before it started, so the agent never saw the brief. A turn someone stopped doesn't say so, and neither does one whose new worktree couldn't be made, which Retry in its thread starts, or one in a linked environment.
- `bookkeeping: true` (or a function of the step's value) keeps a step out of the run's timeline; **Show all steps** lists it, and a bookkeeping step that fails or hangs shows anyway. `bookkeeping: { onceDone: true }` (or a function there) shows the step while it runs and keeps it out once it's done, such as one long wait of many.
- For a run that is already going, or one that goes on for weeks, name steps by their names with the workflow option `steps: (step) => ({ title, outcome, bookkeeping })`. It is asked each time a run is read, so a change shows on old steps too (on a finished run's page, once you open it again), and what it gives goes before the step's own label.
- An agent's thread shows each message a workflow sent it as one line, marked **Workflows**; a press shows the whole message. The line is the `headline` you give `agent`, such as `headline: "2 runs ended"`, else the label's `title`, else a general one. It is up to 200 characters. In a linked environment, the message looks like one from another agent.
- The words are kept beside the step, not in its journal: adding or changing them never disturbs a replay. A step that already finished keeps the words its `label` gave it, unless `steps` names it.
- They're shown as one plain line, cut short (a workflow's `title` 80 characters, a step's title and its `section` 120, tasks and outcomes 200, each point 2,000 and at most 12 of them, headings and `together` names 60, a `waiting` title or note 120 and at most 12 of them), never as links. An `outcome` function that throws is ignored; the step goes on.
- A full 40-character commit id in a step's result shows as a short commit link when its field is named for a commit, such as `head`, `sha`, `base` or `mergeCommit`, and the pull requests the run touched are all in one repository on one host.
- A server older than these options refuses a workflow file that uses them, so update the server first.

## Wait for delegated work

If a later step needs the result of delegated work, give `T3.agent` a `returns` schema. In the `brief`, tell the agent to end its turn while it waits and call `t3_submit_output` when the result arrives.

Choose a `quiet` period longer than the expected wait. With `quiet: "20 minutes"`, the workflow can prompt the agent for a missing result after its thread has been idle for 20 minutes, even if a delegated task is still running. The `timeout: "45 minutes"` timer starts after the first turn launches and includes the wait for the result and any corrections.

Without `quiet`, the workflow asks for a missing result as soon as the turn ends. Without `returns`, the step ignores `quiet` and returns the agent's last message when the first turn completes. If the agent sends no text, V3 Studio supplies `Child task completed without an assistant result.` on the workflow server or an empty string in a linked environment.

## CLI commands

```sh
v3studio workflow start <name> --input '<json>' --key <key>
v3studio workflow list [--status paused] [--tag <tag>] [--subject <url or id>]
v3studio workflow show <run> [--all] [--json]
v3studio workflow resume <run>
v3studio workflow cancel <run> [--reason '<why>']
v3studio workflow questions [--kind <kind>]
v3studio workflow signal '{"choice":"yes","asking":"<asking>"}' --run <run> --wait <name>
v3studio workflow signal '<json>' --workflow <name> --channel <channel>
v3studio workflow withdraw --run <run> --wait <name> [--reason '<why>']
v3studio workflow hooks
v3studio workflow store list
v3studio workflow store set <key> '<json>'
```

- `--key` deduplicates starts across retries and version bumps.
- `show` lists steps in their workflow's words, with each step's name beside them; `--all` adds the bookkeeping steps, and `--json` prints what the server sent, names and all.
- `signal` answers an open question or wakes a channel wait (signals sent before a channel wait are buffered for 7 days by default).
- An answer names the question's `asking`, which `questions` lists. A question asked again under the same name is a new asking, and an answer to the earlier one is refused.
- `withdraw` cancels an open question so `ask` returns `None`.
- `store` reads/writes shared state persisted between runs.

## Questions, tags, and subjects

- **Question kinds & tags**: Declare `asks: { kindKey: "Label" }` in workflow options and pass `kind` to `ask(...)` to filter open questions with `v3studio workflow questions --kind <kind>`. Use `tags([...])` to label runs for filtering.
- **Rich choices & links**: Pass `links: [{ label, url }]` and choice objects `{ value, description, requireReason }` to require an explanation before answering. A question of kind `root` or `login`, which the phone signs, takes no `requireReason`. Answers record `answeredAt` and `answeredBy`. With `data: { advice: { choice } }`, naming a choice that takes a reason, the advice a project's dispatcher puts under the question gets a button that answers that choice with the advice as its reason, as the card shows it. With `data: { onlyYou: true }`, a question stands under **Only you can do** in **Needs you** instead of **Decide**: use it where the answer says that the owner did something elsewhere, such as letting an app in, adding a key or buying credits.
- **A step's links**: Inside a step's code, call `link(url, title)` to link a web page the step is about, such as a job it started elsewhere. The step and its run show it from then on.
- **Experiments**: Set `experiment: (payload) => ({ project, micros, stops, note })` in workflow options to let a project's dispatcher propose runs of it: the project's name in the loop's settings, the most a run may spend in whole millionths of a US dollar, when it stops, as a list of plain phrases ("after 3 rounds"), and an optional sentence on its cost. You see these on the card before you say Yes. They only describe the run: its own code must stop at each limit. A dispatcher may propose it only once the project's entry in the loop's `projects.json` lists its name in `experiments`.
- **Subjects**: Call `subject(issueOrPrOrThreadOrUrl)` (or pass `{ subject }` to `start(...)`) to display and link the target item in run lists, issue/PR views, and `v3studio workflow list --subject <url>`. An issue or pull request view, and `--subject`, also show the runs that opened or touched that item, not only the run it is the subject of.

## Concurrency limits

- **Whole-workflow cap**: Set `concurrency: 4` in workflow options.
- **Step pools**: Wrap a section in `within("builders", { limit: 4 }, ...)` (`limit: 1` acts as a lock). Waiting runs show as **Queued** in FIFO order; resumed runs re-acquire their pools first.
- Avoid nesting `within` on the same pool name (or a workflow's own concurrency pool), and avoid holding a lock across `invoke` if the child needs the same pool. Step names starting with `@pool:` are reserved.

## Triggers

- **Schedules**: `every` runs on an interval; `daily` runs at a local time of day (skipped if missed by >10 minutes while offline).
- **Webhooks**: Run `v3studio workflow hooks` to get each hook's secret path (prepend your server URL). Deduplicates retries by delivery header (e.g. `X-GitHub-Delivery`), rejects bodies >1 MiB, and rate-limits to 60 runs/min (`429`). Blocked if managed policy disables webhooks.
- **Issues & PRs**: Triggers automatically on new issues or PRs via **Settings → Source control & issues** (polled ~every minute; only items opened after the workflow first loads).

## Follow runs, agent threads, and failures

The Workflows tab is on the phone. On the web and desktop, open **Workflows** in the sidebar, below **Needs you**, or **Open workflows** in the command palette. **Running** lists what is under way or needs you; **All** adds what has ended.

- **By project**: Runs sit under their project's name, and those of no project under **Other runs**. Each row says what the run is, where it stands and since when. A run that needs an answer, failed or paused comes first, below only its dispatcher. The machine's name shows only when there is more than one.
- **A dispatcher**: Its row says what it is doing, such as "Waiting for news", or "Off", and when it last wrote. It opens the dispatcher's chat; **Its log** opens its run, with one line for each time it woke, newest first. A project that never had a dispatcher has no such row.
- **Background runs**: "Show 12 background runs" at the end of the list opens the newest 500 of the rest, and the list itself holds as many runs of work; one that needs you is there however old it is. `v3studio workflow list` finds older ones.
- **A run that needs you**: A tap opens its question, to answer right there.
- **Questions your phone signs**: A Yes to a command as root or to a login counts only when your phone signed it, with a key that never leaves the phone. Your phone shows all that it signs, asks for Face ID, a fingerprint or the passcode, and then sends the Yes, which counts for an hour. Elsewhere such a question says "Answer this on your phone"; No works everywhere. To set a phone up, choose **Sign with this phone** in **Settings**, **Sharing & access**, and run the command it shows, `sudo loop-warden phone add CODE`, once on the server. Android needs version 11 or later.
- **On the web and desktop**, pick a run to read its steps and agent threads beside the list, or resume or cancel it. J and K move through the list, a number and then Enter answers a question, and L opens the linked issue or pull request.

**Needs you** in the sidebar (web and desktop, or **Open Needs you** in the command palette) and on the phone is one list for the whole app: every connected server's open workflow questions, along with every thread waiting for your approval or answer, with a count beside it. What waits for a decision is under **Decide**, and what only you can do, such as letting an app in or buying credits, is under **Only you can do**, each oldest first. Each row starts with its project's name. Pick one to answer it in place, from the run's real question or the thread's real request; **See the work**, under the question, opens the run behind it. An answer given anywhere (here, on the run's page, or in the thread) clears it everywhere. With nothing waiting, it says so in one line.

After an answer, the next card opens by itself, and the top says which one it is, such as "3 of 7". **Skip** (S on the web and desktop) goes to the next one and leaves this one waiting, with what you had typed. New cards come last and raise the total; the total doesn't fall as cards are answered. A card that is answered somewhere else is passed over, unless you have begun to answer it. For half a second after a card opens by itself, its buttons take no press, so that a double tap can't answer two. Opened from a notification or a chat, a card goes back there after the answer.

Under what waits for you, **To read** lists the answers you haven't read, from every connected server: what an agent said at the end of its work on something you wrote, in any chat, and what a project's dispatcher told you. Each chat has one row, with its newest answer and how many more there are. Pick one to read the whole message with what you had asked above it, write back, or open the chat. **Done** marks it as read, and so does writing back or opening the chat, on any device; going back without that keeps it in the list. **Mark all as read** clears the list. The number beside **Needs you** counts only what waits for you, and the cards that open one after the other pass these answers by. Chats that agents work in on their own, such as a run's steps and delegated tasks, have no row, nor has a dispatcher's "Nothing for you to do." An answer given before the server had this list doesn't count as unread.

- **Workflow settings**: Workflows that declare settings share one page. Open it from the settings button in the Workflows tab's header, or from **Workflows** in the app's own settings. On the phone with more than one server, it opens on the one chosen in the Settings filter, or else on the one you used last; the menu at the top switches to another. The project whose settings you see is picked above them, and stays in reach as you scroll; in a wide window of the web or desktop app, a list beside them does that. What people change most comes first, and the rest is under **More**, with the settings that all projects share. To add a project there, use [**Set up a project**](#set-up-a-project), the last entry of that menu or list. Time zones, times and numbers are picked from lists, and a number that isn't on its list is typed under **Custom…**. Only the name of a site is typed, and the page says at once if it can't be added. A setting that does nothing while a switch is off, such as the time of a digest that is off, is hidden; its value is kept and comes back with the switch. You can also edit the long texts that instruct agents (briefs) there.
- **What a project needs first**: **Before it can run** lists what is still missing on the server and what the app can't check for you. Once the project has merged a ticket, only what is known to be missing stays. Change its project, repository or branch, and the list is back until a ticket merges there. What is under **Set on the server**, such as the daily spending limit, can be changed only there.
- **Start by hand**: **Start**, at the top of the page on the web and desktop and under the runs on the phone, offers the workflows you can start as they are, by their plain names: not background ones, and none that needs input typed as JSON. With none like that, it isn't shown. A workflow starts after a confirm, and the run opens once started, titled "_name_, started by hand at _time_ UTC" until the workflow gives it a title. A second tap, or a retry after a lost reply, is the same run. Every other workflow can be started from **Edit workflow code** on the web and desktop, where you type its input as JSON under a short hint of its shape, or from the command line. The workflow checks the input, and one that doesn't fit is turned down with the reason before any run exists.
- **What counts as background**: A workflow says so itself, with `listed: "background"` in its options. `listed: "dispatcher"` marks the one run that is a project's dispatcher. Without either, its runs are listed as work.

- **Agent steps**: Each `agent` step runs in a regular thread (hidden from sidebar lists) that you can open live from the run. Supports custom `workspace`, `runtimeMode`, `interactionMode`, `role`, `title`, typed `returns`, and [linked environments](./remote-access.md#link-another-environment).
- **Roles**: An agent step with a role can call only the T3 tools its role lists, and a tool added later starts refused. Every role gets `t3_submit_output`, `tool_search` and `tool_call`, `orchestrator_capabilities` and `t3_background_wait`. `"builder"` also gets `delegate_task`, `task_status` and `task_cancel`, with its tasks only on its own provider instance, and `t3_thread_read` and `t3_thread_wait` for its own run's threads. `"reviewer"` and `"dispatch"` get no more. On Claude Code, a `"reviewer"` also can't start helper agents or workflows, or run the review commands `code-review`, `review` and `security-review`: one step is one review. `"dispatcher"`, a project's dispatcher, also gets `list_issues` and `read_issue` for its own project's tickets, `t3_workflow` to list, read, resume and cancel its own project's runs, and `t3_dispatch`, which proposes tickets for your Yes on a card, and experiments of the workflows you listed for it, starts the runs of tickets you said yes to within your number, asks you on a card to close a ticket as done or cancelled, takes back or replaces its own open cards, messages the builder of one of its runs, wakes it at a time it set, and asks you on a card before its box uses an internet site you haven't allowed, and `t3_logins`, which lists your [stored logins](./logins.md) and asks you on a card to use one; in a loop box it also has `git` and `gh` for its project's repo, though not to merge, and, once you have set one up on the server, a home folder it keeps between wakes, where its project file lives; its thread is listed in the sidebar, unlike other steps' threads, and you can write in it between its wakes: a turn that a message from an app you signed in to starts runs with the same role, box and repo, and what you write is never a Yes to start a ticket. No role gets a tool that acts with the server's own sign-ins, runs on this machine, or reaches your threads or another run's, but for a dispatcher's messages to its project's builders, and none gets your own MCP servers; a builder opens its pull request with `gh` in its own checkout. The server refuses any other tool call, whatever the thread's permission mode. Every thread the step's agent starts (a delegated task, or a fork its agent makes) is part of the same run and step and has the same role. Its tools reach only this machine: it can't read, delegate or change anything on a linked environment, not even a task its thread started there before it had the role. Cancelling a task of its own here still stops what that task started there. A step with a role starts in a linked environment only if that machine's T3 Code version holds it to the role. A fork or side chat you make of the step has no role.
- **A dispatcher's messages**: A project's dispatcher can write to a run's builder at any time. If the builder isn't working, the run keeps the message and the builder gets it at its next step, marked as the dispatcher's and not yours. If the dispatcher says its point must be fixed before the merge, the run does one more round before it asks you to merge. Once that card is open, it stays yours: the dispatcher can only put advice under it. The run's page shows the messages in the step that gives them, not while they wait.
- **When a dispatcher writes**: A project's dispatcher writes to you when something changed for you: a card to answer, a merge, a failure, or an answer to what you wrote. Its first sentence says what you have to do. When that is nothing, it is "Nothing for you to do.", and you get no notification that it wrote. When it only looked and has no news, that line is the whole message. Each new card still notifies you by itself.
- **Who wrote in a dispatcher's thread**: What the workflows tell a dispatcher shows as one outlined line marked **Workflows**, such as "2 runs ended"; press it to read the whole message. Your own messages look as they do in any thread. A message from anyone else, such as another agent, a command-line token, a schedule or a guest, stays in the chat with its sender's name and starts no turn: the dispatcher reads it when the workflows next wake it, usually within two minutes, as information and not as your word. While the dispatcher is off, such a message is refused and the sender is told so.
- **A dispatcher's memory**: A dispatcher in a loop box with a home folder goes on in the same conversation each time it wakes. Claude Code shortens that conversation once it nears 125,000 tokens, or at the size you set as "Auto-compact after" for that provider or in its launch arguments. A size in a settings file of Claude Code's own doesn't count here. If the conversation can't be found, the dispatcher starts a new one with a summary of the thread, and the thread says so.
- **A dispatcher and proofs**: If your project proves with Aristotle, its dispatcher can read how the project's proofs stand: whether one is going, paused, ended or never started, what each found and why, what Aristotle still asks, since when one is going and when Aristotle last changed it, and whether credits are left. It only reads, and only its own project's. Starting, continuing and paying for a proof stay yours.
- **A dispatcher and SSH**: Some sites take a package or a push only over SSH. Your project's dispatcher can ask to connect to one: the card names the site, and your Yes opens that site alone. Opening a site, or all sites, for the web never includes SSH, and GitHub is never open over it. The dispatcher makes a key for that site, which stays in its home folder, and gives the site only the public half. What it can do there is up to the site and the account the key belongs to. It checks that the site is the one it knows before it connects, and stops and tells you if not. It publishes only what you said yes to, then tells you what it sent, where, and how to undo it. To close a site, take it out of "Sites it may open over SSH" in the project's workflow settings; an open connection ends within seconds. Delete the key at the site too if it should never be used again.
- **A dispatcher's cards**: A project's dispatcher can take back a card it put up itself, or put a better proposal in its place, and the run's page then says so. The old card goes only once the new one is up. If you answered first, your answer stands. It can't take back a question to merge, or any question it didn't ask.
- **What a merge changes**: A question to merge names the ticket and says in a few plain sentences what changes, and what isn't certain. The builder writes this and the reviewers check it against the change. The reviewers' small points are folded below it, in full. If the builder took a picture before and after the change, the two stand side by side. If the pull request has no summary, the card says so and you can still answer.
- **Sending a dispatcher's advice**: Under a question to merge, or one about reviews that don't settle, one press sends the dispatcher's advice to the builder and reviewers as your own instruction, exactly as the card shows it. Until you press, it is only advice.
- **One Yes for a ticket**: Your Yes still counts when the issue tracker only changes a ticket's list marks, blank lines or the spaces at the end of a line. If anything else differs from what you saw, you're asked again. A ticket the dispatcher asks to close moves only on your Yes, and not while its run is going.
- **Changing a ticket while it is built**: When your project's dispatcher proposes a change to a ticket and you say Yes, the run going for it takes the new text before its next review, fix or merge. The builder and every reviewer then work to it, and are told what it said before. The run's page shows "The ticket changed" with what differs. If a version was reviewed against the old text only, it is reviewed once more before a merge. That also holds when the merge card is already open: say Merge, and the run merges that version once it has passed the extra review. An edit in the issue tracker alone changes nothing for the run: it keeps the text it has, and the dispatcher is told so it can propose the change to you.
- **Launchers**: To start a step's agent through a launcher program, add a Claude or Codex provider instance whose binary path is the launcher, and name that instance in the step's `model`. Other providers' steps may share a process with other threads and don't get the variables below. A Codex step gets an app-server of its own, which stops two minutes after the step's last turn; other Codex threads share the instance's as before. The launcher starts with `T3CODE_WORKFLOW_RUN_ID` and `T3CODE_WORKFLOW_STEP` set to the step's run and name, as do tasks the step delegates to the same instance. A step can continue only a `thread` on this machine that a step started; continuing any other thread fails before anything is sent to it, and so does continuing a Codex step's thread that still shares the instance's app-server (one started before Codex steps had their own). In a linked environment, a step can continue only a thread a step of the same run started there through the same link, and only if that machine's T3 Code version can give the thread to the step; anything else fails, and nothing is sent there when that version can't. After you link that machine again, threads started through the old link can't be continued. On an older version, asking the step's own thread again for a result its turn didn't give still works. A step that continues another step's `thread` gives it its own run, step and `role` (none if the step names none), so its turns get the tools that step was given: the thread's open agent session is closed, so its next turn starts the agent program afresh with them. While a turn of another step is queued or running in that thread, background agents or commands that step's agent started are still running, or a question or approval of that step is still waiting for an answer, the step fails rather than take it over, and you can resume it once they end.
- **Retries & pausing**: Failed code steps auto-retry after 5, 20, and 80 minutes (or immediately on **Resume**). Failed or timed-out agent steps pause for manual resume (offline-start failures auto-retry). An agent step whose provider's sign-in is changing waits up to 15 minutes for it to end before it starts. Cancelling stops active agent turns and child runs permanently. An agent step that runs again with a `workspace` naming a `branch` takes over the branch its earlier try left, on this machine: it starts from what that try pushed, if anything, else from the base. Commits, changes or untracked files the new start lacks stay on `<branch>-kept`, in their checkout, and the new thread says so. A branch the step's earlier tries didn't make, one another thread uses, or a pushed branch of that name holding commits that no push from this clone shows they made stops the step with the branch's name.
- **Skipped runs**: Up to 500 skipped top-level runs are kept per workflow (configurable via **Settings → Labs → Skipped runs kept** or `"workflowSkippedRunsKept"` in `settings.json`).
- **Always-on requirement**: Runs only advance while the server that started them is online.
