// A stand-in for Aristotle's CLI, as much of it as the proof steps use, with the JSON and exit
// codes its CLI reference gives. It keeps its state in `fake.json` in its login folder
// (XDG_CONFIG_HOME), and reads the key `aristotle login` would have stored there.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const folder = process.env.XDG_CONFIG_HOME ?? "";
const statePath = NodePath.join(folder, "fake.json");
const read = () => JSON.parse(NodeFS.readFileSync(statePath, "utf8"));
// Written whole and renamed into place, so a reader never sees half of it.
const write = (state) => {
  NodeFS.writeFileSync(`${statePath}.new`, JSON.stringify(state, null, 1));
  NodeFS.renameSync(`${statePath}.new`, statePath);
};
const print = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const args = process.argv.slice(2);
const option = (name) => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};

const filesOf = (dir) => {
  const found = {};
  const walk = (at) => {
    for (const entry of NodeFS.readdirSync(at, { withFileTypes: true })) {
      const path = NodePath.join(at, entry.name);
      if (entry.isDirectory()) walk(path);
      else found[NodePath.relative(dir, path)] = NodeFS.readFileSync(path, "utf8");
    }
  };
  walk(dir);
  return found;
};

// Two tickets may call at once: one reads and writes the state at a time, until it ends or holds.
const lock = `${statePath}.lock`;
let locked = false;
const release = () => {
  if (locked) NodeFS.rmdirSync(lock);
  locked = false;
};
for (let tries = 0; !locked; tries++) {
  try {
    NodeFS.mkdirSync(lock);
    locked = true;
  } catch (error) {
    // One killed while it held the lock left it behind.
    if (error.code !== "EEXIST") throw error;
    if (tries === 1000) NodeFS.rmSync(lock, { recursive: true, force: true });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
}
process.on("exit", release);

const state = read();
let key = null;
try {
  key = JSON.parse(
    NodeFS.readFileSync(NodePath.join(folder, "aristotle", "credentials.json"), "utf8"),
  ).api_key;
} catch {}
if (args[0] === "python") {
  // The Python beside the CLI, asked with its own client what a project's runs cost: each time's
  // answer, the last for every later one too.
  const [, isolated, run, script, project] = args;
  (state.costsAsked ??= []).push(project);
  write(state);
  const reads = script?.includes("/billing/usage/projects/") && script.includes("client.get(");
  const cost = state.costs?.[Math.min(state.costsAsked.length, state.costs.length) - 1] ?? "gone";
  if (isolated !== "-I" || run !== "-c" || !reads || cost === "gone") {
    process.stderr.write("aristotlelib.api_request.AristotleAPIError: 404 Not Found\n");
    process.exit(1);
  }
  if (typeof cost === "string") process.stdout.write(cost);
  else {
    print({
      runs: Object.entries(cost).map(([id, credits]) => ({
        run_id: id,
        credits,
        credits_display: `${credits} small credits`,
        pending: { events: 0, oldest_event_at: null },
      })),
    });
  }
  process.exit(0);
}
state.calls.push(args);
state.envs.push(Object.keys(process.env).toSorted());
state.authed.push(key === state.key);
write(state);

// Each change to the fake's state is one second later, so `last_updated_at` orders them. They are
// just now, as a real run's are, unless a test has them `longAgo`.
const now = () => {
  state.clock = (state.clock ?? 0) + 1;
  state.began ??= state.longAgo === true ? Date.UTC(2026, 0, 1) : Date.now();
  return new Date(state.began + state.clock * 1000).toISOString().replace("Z", "+00:00");
};
const underWay = (task) => task.script.underWay ?? "IN_PROGRESS";
const taskJson = (task, status) => ({
  agent_task_id: task.id,
  project_id: task.project,
  status,
  last_updated_at: task.updated,
  // One an answer set going again keeps its last closing reply for a while.
  output_summary:
    status === "IN_PROGRESS" || status === "QUEUED"
      ? task.again === true
        ? task.script.result.summary
        : ""
      : (task.script.result?.summary ?? ""),
  out_of_credits_scope: status === "PAUSED" ? (task.script.result.scope ?? null) : null,
});
/** The task's questions with no answer, less those it went on without or asks only later. */
const openOf = (task) =>
  (task.script.questions ?? []).filter(
    (question) =>
      !(question.id in task.answers) &&
      (task.looks ?? 0) >= (task.script.asksAtLook ?? 0) &&
      !(task.script.goesOnAfter !== undefined && task.watches > task.script.goesOnAfter),
  );
/** Whether it has ended with its questions open, which its next watch or look then finds. */
const endedAsking = (task) =>
  task.script.endsAsking !== undefined &&
  task.watches >= task.script.endsAsking &&
  task.again !== true;
/** A conversation project's task that stopped halfway for an answer: it reads COMPLETE. */
const waitingJson = (task) => ({ ...taskJson(task, "COMPLETE"), output_summary: null });
const waits = (task) => task.script.stopsToWait === true && openOf(task).length > 0;
const allTasks = (s) => s.projects.flatMap((project) => project.tasks);
/** Those the run under test started: a scenario's own projects may come with tasks. */
const ownTasks = (s) => allTasks(s).filter((task) => task.before !== true);
// A conversation project's one task has the project's id, and later prompts keep it: the newest
// with an id is the one it names.
const taskById = (s, id) => allTasks(s).findLast((each) => each.id === id);
/** A task of `project` on its files as they stand, taking `prompt`. */
const newTask = (s, project, prompt) => {
  const task = {
    id: project.conversation ? project.id : `t-${ownTasks(s).length + 1}`,
    project: project.id,
    files: { ...project.files },
    prompt: NodeFS.readFileSync(prompt, "utf8"),
    script: s.script[ownTasks(s).length] ?? {
      result: { status: "COMPLETE", summary: "", properties: [] },
    },
    answers: {},
    watches: 0,
    updated: now(),
    events: [],
    ended: false,
  };
  // The prompt itself, an event of a conversation project.
  if (project.conversation) task.events.push({ agent_task_id: task.id, event_type: 1 });
  project.tasks.push(task);
  return task;
};
const page = (project) => `https://aristotle.test/${project}`;
const changedLast = (project) =>
  [project.touched ?? "2026-12-01T00:00:00+00:00", ...project.tasks.map((task) => task.updated)]
    .toSorted()
    .at(-1);
const STATUS = { proved: 3, refuted: 2, in_progress: 1, unresolved: 6, removed: 4 };
/**
 * Sets `properties` in the task's project, which holds every run's, as Aristotle's does: by name,
 * a new one getting an id. Each change is an event of the run.
 */
const setProperties = (s, task, properties) => {
  const project = s.projects.find((each) => each.id === task.project);
  project.properties ??= [];
  for (const set of properties) {
    let held = project.properties.find((each) => each.name === set.name);
    if (held === undefined) {
      held = {
        declaration_id: `d-${(s.declared = (s.declared ?? 0) + 1)}`,
        name: set.name,
        description: set.states ?? "",
        source_file: set.at ?? null,
        source_line: set.at === undefined ? null : 12,
        artifact_paths: set.paths ?? [],
        last_updated: now(),
      };
      project.properties.push(held);
      task.events.push({
        agent_task_id: task.id,
        event_type: 19,
        declaration_id: held.declaration_id,
      });
    } else {
      // Status changed, or touched and left reading as it did (modified).
      const moved =
        held.outcome !== set.outcome || held.evidence_message !== (set.evidence_message ?? "");
      if (moved) held.last_updated = now();
      task.events.push({
        agent_task_id: task.id,
        event_type: moved ? 21 : 20,
        declaration_id: held.declaration_id,
      });
    }
    Object.assign(held, {
      ...(set.at === undefined ? {} : { source_file: set.at, source_line: 12 }),
      ...(set.paths === undefined ? {} : { artifact_paths: set.paths }),
      outcome: set.outcome,
      status: STATUS[set.outcome] ?? 0,
      evidence: set.outcome === "refuted" ? 1 : null,
      evidence_message: set.evidence_message ?? "",
      // A declaration's alone: `show` leaves it out.
      failure_message: set.outcome === "unresolved" ? "unknown identifier 'ring'" : null,
    });
  }
};

/** A run that ends leaves its result's properties in its project. */
const end = (s, task) => {
  if (task.ended) return;
  task.ended = true;
  task.updated = now();
  setProperties(s, task, task.script.result.properties);
};

/**
 * The pause `task` is in at this look at it, after so many `watches`: its next one from the first
 * look on, or the first after `pausesAfter` of them. After its `looks`
 * its owner continued it, and this look finds it at work.
 */
const pausedNow = (s, task, watches) => {
  const pause = task.script.pauses?.[task.pausesOver ?? 0];
  if (pause === undefined || watches < (task.script.pausesAfter ?? 0)) return undefined;
  if (task.pausedLooks === undefined) {
    task.pausedLooks = 0;
    task.updated = now();
    setProperties(s, task, pause.properties);
  }
  if (task.pausedLooks++ < pause.looks) {
    const code = pause.exits?.[task.pausedLooks];
    if (code === undefined) return pause;
    write(s);
    process.stderr.write(code === 5 ? "Not signed in\n" : "The server didn't answer\n");
    process.exit(code);
  }
  task.pausesOver = (task.pausesOver ?? 0) + 1;
  delete task.pausedLooks;
  task.updated = now();
  return undefined;
};
const pausedJson = (task, pause) => ({
  ...taskJson(task, "PAUSED"),
  output_summary: pause.summary,
  out_of_credits_scope: pause.scope ?? null,
});

const [command] = args;
if (command === "balance") {
  // Each read's, the last for every later one too.
  const nth = state.calls.filter(([name]) => name === command).length;
  const left = state.credits?.[Math.min(nth, state.credits.length) - 1] ?? 1000;
  const reply = { status: "available", unit: "small_credits", balance: null, credit_status: null };
  if (left === "unread") {
    process.stderr.write("Credit balance unavailable: the server didn't answer\n");
    print({ ...reply, status: "unavailable", error: "Credit balance unavailable" });
    process.exit(3);
  }
  if (typeof left === "string") {
    // For a login that isn't its organization's admin.
    print({
      ...reply,
      status: "restricted",
      credit_status: left,
      error: "Exact balance restricted",
    });
  } else {
    print({ ...reply, balance: { credits: left, paid_credits: left, free_credits: 0 } });
  }
  process.exit(0);
}
if (command === "submit" && args.includes("--dry-run")) {
  if (state.dryRunRefused === true) {
    // Errors go to stderr; nothing goes to stdout.
    process.stderr.write("Error: no code to verify in the folder\n");
    process.exit(2);
  }
  print({ paths: Object.keys(filesOf(option("--project-dir"))) });
  process.exit(0);
}
if (command === "list") {
  if (state.looks === "limited") process.exit(6);
  // Newest first, a page at a time, the next page's key on stderr.
  const from = Number(option("--pagination-key") ?? 0);
  const size = state.pageSize ?? Number(option("--limit"));
  const shows = (state.lookups ?? 0) >= (state.showsAtLookup ?? 0);
  const created = (project) => project.created ?? "2026-01-01T00:00:00+00:00";
  const listed = state.projects
    .filter((project) => shows && (project.archived === true) === args.includes("--archived"))
    .toSorted((a, b) => Date.parse(created(b)) - Date.parse(created(a)));
  print(
    listed.slice(from, from + size).map((project) => ({
      project_id: project.id,
      name: project.name,
      created_at: created(project),
      last_updated: changedLast(project),
      read_only: project.readOnly === true,
      has_files: Object.keys(project.files).length > 0,
    })),
  );
  if (from + size < listed.length) {
    process.stderr.write(`Pagination key for next page: ${from + size}\n`);
  }
  process.exit(0);
}
if (command === "show" && args[1] !== "--json" && option("--task") === undefined) {
  // A project as it stands: whatever runs there, whoever started it.
  if (state.looks === "limited") process.exit(6);
  const project = state.projects.find((each) => each.id === args[1]);
  if (project === undefined) {
    process.stderr.write(`Project ${args[1]} not found\n`);
    process.exit(4);
  }
  const looks = (project.looks = (project.looks ?? 0) + 1);
  // Someone else's run, under way for its first looks, then ended with a change to the project.
  const other = project.otherRun;
  const going = other !== undefined && looks <= other.looks;
  if (other !== undefined && looks === other.looks + 1) {
    Object.assign(project.files, other.files ?? {});
    project.touched = now();
  }
  if (project.changesAtLook === looks) project.touched = now();
  const task = project.tasks.at(-1);
  if (task?.script.endsUnwatched === true) end(state, task);
  write(state);
  const last = going
    ? (other.status ?? "IN_PROGRESS")
    : task === undefined
      ? null
      : task.pausedLooks !== undefined
        ? "PAUSED"
        : task.ended
          ? task.script.result.status
          : waits(task)
            ? "COMPLETE"
            : "IN_PROGRESS";
  print({
    project_id: project.id,
    project: {
      project_id: project.id,
      name: project.name,
      status: last === "IN_PROGRESS" ? 1 : 2,
      latest_run_status: last,
      last_updated: changedLast(project),
      read_only: project.readOnly === true,
      has_files: Object.keys(project.files).length > 0,
    },
    task: task === undefined ? null : taskJson(task, last),
    web_url: page(project.id),
    properties: project.properties ?? [],
  });
  process.exit(0);
}
if (
  ["submit", "continue"].includes(command) &&
  state.refusesSends !== undefined &&
  ownTasks(state).length >= (state.refusesAfter ?? 0)
) {
  // Refused before anything ran, as without the credits for it: said on stdout.
  print({ outcome: "not_processed", error: state.refusesSends });
  process.exit(6);
}
if (["submit", "continue"].includes(command) && state.proxiedAfter !== undefined) {
  process.stderr.write(`Retrying in 1.2 s after ${state.proxiedAfter}\n`);
  process.stderr.write("Error: request blocked by a proxy (403 Forbidden, via proxy.test)\n");
  delete state.proxiedAfter;
  write(state);
  process.exit(4);
}
/** A send that went in, whose reply the CLI then couldn't read, as behind a proxy. */
const blockedAfter = (sent) => {
  if (state.blockedAfter !== command) return;
  delete state.blockedAfter;
  write(state);
  process.stderr.write(`${sent}\n`);
  process.stderr.write("Error: request blocked by a proxy (403 Forbidden, via proxy.test)\n");
  process.exit(4);
};
const wanting = state.outOfCredits;
if (
  ["submit", "continue"].includes(command) &&
  (wanting?.sends ?? 0) > 0 &&
  ownTasks(state).length >= (state.refusesAfter ?? 0)
) {
  // Refused for credits. An account of conversation projects says so on stderr alone.
  wanting.sends--;
  write(state);
  const why =
    wanting.scope === "member"
      ? "You reached your monthly credit budget. An organization admin can raise it, or you can try again once the month ends in UTC."
      : "Your organization needs credits to start a run. An admin of Acme Orchard can buy credits at https://aristotle.test/settings/billing?organization=1.";
  if (wanting.again !== undefined) {
    process.stderr.write(`Retrying in 1.2 s after ${wanting.again}\n`);
  }
  if (state.conversation === undefined) {
    print({
      outcome: "not_processed",
      error: `${why} No run was started, so it is safe to submit it again.`,
    });
  } else {
    process.stderr.write(`ERROR - ${why}\n`);
    // Its notice of a newer version comes last.
    process.stderr.write("A newer version of aristotlelib is out.\n");
  }
  process.exit(6);
}
if (command === "submit" && (state.dropSubmits ?? 0) > 0) {
  // It never arrived, which the CLI can't know.
  state.dropSubmits--;
  write(state);
  print({ outcome: "unknown", error: "Aristotle closed the connection.\nIt may have started." });
  process.exit(7);
}
if (command === "submit") {
  const project = {
    id: `p-${state.projects.length + 1}`,
    // A conversation project gets its name only after it is made, unless the CLI is cut off first.
    name: state.unnamed === true ? "Ring buffer bounds" : option("--name"),
    created: new Date().toISOString(),
    ...(state.archivesNew === true ? { archived: true } : {}),
    conversation: state.conversation === "new",
    files: filesOf(option("--project-dir")),
    tasks: [],
  };
  state.projects.push(project);
  const task = newTask(state, project, option("--prompt-file"));
  if (state.loseSubmit === true) {
    state.loseSubmit = false;
    write(state);
    print({ outcome: "unknown", error: "the reply was lost" });
    process.exit(7);
  }
  write(state);
  blockedAfter(`Project created: ${project.id}`);
  print({
    project: { project_id: project.id },
    task: taskJson(task, "QUEUED"),
    web_url: page(project.id),
  });
  process.exit(0);
}
if (command === "continue") {
  const project = state.projects.find((each) => each.id === args[1]);
  if (state.goneProject === true) {
    // Deleted or archived since the run read it: nothing is sent.
    process.stderr.write(`Project ${args[1]} not found\n`);
    process.exit(4);
  }
  if (state.oldServer === true) {
    // An older server starts the task without the folder, on the project's files as they were.
    const task = newTask(state, project, option("--prompt-file"));
    write(state);
    print({ project_id: project.id, task: taskJson(task, "QUEUED"), files_applied: null });
    process.exit(3);
  }
  // Each file sent replaces the project's at its path, or joins them; none is deleted.
  const sent = filesOf(option("--project-dir"));
  project.before = { ...project.files };
  Object.assign(project.files, sent);
  // On an account whose new projects are conversation projects, a continue makes an older
  // project with tasks one for good: its one task then has the project's id.
  if (state.conversation !== undefined) project.conversation = true;
  const task = newTask(state, project, option("--prompt-file"));
  if (state.loseContinue === "theirs") {
    // It never arrived, and its owner started one there meanwhile.
    task.prompt = "Go over the ring buffer once more.";
    write(state);
    print({ outcome: "unknown", error: "the reply was lost" });
    process.exit(7);
  }
  if (state.loseContinue === true) {
    state.loseContinue = false;
    write(state);
    print({ outcome: "unknown", error: "the reply was lost" });
    process.exit(7);
  }
  write(state);
  blockedAfter(`Prompt submitted to project ${project.id}, task ${task.id}`);
  print({
    project_id: project.id,
    task: taskJson(task, "QUEUED"),
    files_applied: project.conversation ? null : Object.keys(sent).length,
    web_url: page(project.id),
  });
  process.exit(0);
}
if (command === "tasks") {
  const project = state.projects.find((each) => each.id === args[1]);
  print({
    project_id: project.id,
    // A conversation project shows its work as one task, and no longer lists the earlier ones.
    tasks: (project.conversation
      ? [taskById(state, project.id)].filter((task) => task !== undefined)
      : project.tasks.toReversed()
    ).map((task) => taskJson(task, "IN_PROGRESS")),
    pagination_key: null,
  });
  process.exit(0);
}
if (command === "show" && args[1] === "--json" && args[2] === "--") {
  // Rate limited, with nothing on stdout.
  if (state.lookupLimited === true) process.exit(6);
  if (state.lookupBlocked === true || state.lookups >= (state.blockedAfterLookups ?? Infinity)) {
    process.stderr.write("Error: request blocked by a proxy (403 Forbidden, via proxy.test)\n");
    process.exit(4);
  }
  state.lookups = (state.lookups ?? 0) + 1;
  write(state);
  const named = state.projects.filter((each) => each.name === args[3] && each.archived !== true);
  if (named.length > 1) {
    process.stderr.write(`'${args[3]}' matches ${named.length} projects.\n`);
    process.exit(2);
  }
  const [project] = named;
  if (project === undefined || state.lookups < (state.showsAtLookup ?? 0)) {
    process.stderr.write(`ERROR - No project is named '${args[3]}'.\n`);
    process.exit(4);
  }
  if (project.ended !== undefined) {
    // Started elsewhere, as GitHub's nightly jobs do.
    print({
      project_id: project.id,
      project: { project_id: project.id },
      task: {
        agent_task_id: project.id,
        status: state.lookups < (project.endsAtLookup ?? 0) ? "IN_PROGRESS" : project.ended,
        ...project.task,
      },
      web_url: page(project.id),
    });
    process.exit(0);
  }
  print({
    project_id: project.id,
    project: { project_id: project.id },
    task: taskJson(project.tasks.at(-1), "IN_PROGRESS"),
    web_url: page(project.id),
  });
  process.exit(0);
}
if (command === "show" && !args.includes("--non-interactive")) {
  // A look at a task, waiting for nothing: with `--limit`, its latest events, at most 100.
  if (Number(option("--limit") ?? 0) > 100) {
    process.stderr.write("--limit must be between 0 and 100\n");
    process.exit(2);
  }
  // Rate limited, with nothing on stdout.
  if (state.looks === "limited") process.exit(6);
  const task = taskById(state, option("--task"));
  const project = state.projects.find((each) => each.id === task.project);
  task.looks = (task.looks ?? 0) + 1;
  const moved = task.script.lookProgress?.[task.looks];
  if (moved !== undefined) setProperties(state, task, moved);
  const unread = task.script.lookExits?.[task.looks];
  if (unread !== undefined) {
    write(state);
    process.stderr.write(unread === 5 ? "Not signed in\n" : "The server didn't answer\n");
    process.exit(unread);
  }
  const pause = pausedNow(state, task, task.watches);
  if (endedAsking(task) || task.looks >= task.script.endsAtLook) end(state, task);
  write(state);
  if (task.script.lookTakes !== undefined) {
    release();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, task.script.lookTakes);
  }
  const limit = Number(option("--limit") ?? 0);
  print({
    project_id: project.id,
    task:
      pause !== undefined
        ? pausedJson(task, pause)
        : waits(task)
          ? waitingJson(task)
          : taskJson(
              task,
              task.ended && task.again !== true ? task.script.result.status : underWay(task),
            ),
    web_url: page(project.id),
    // A conversation project's are every prompt's.
    events:
      limit === 0
        ? []
        : (project.conversation ? project.tasks : [task])
            .flatMap((each) => each.events)
            .slice(-limit),
    properties: state.looks === "unread" ? null : (project.properties ?? []),
  });
  process.exit(0);
}
if (command === "properties") {
  // Rate limited, with nothing on stdout.
  if (state.propertiesLimitedFrom <= state.calls.filter(([name]) => name === command).length) {
    process.exit(6);
  }
  const project = state.projects.find((each) => each.id === args[1]);
  // A declaration has its status as a number, and no `outcome`, which only `show` gives.
  const declarations = (project.properties ?? []).map(({ outcome, states, at, ...held }) =>
    project.ended === undefined
      ? {
          ...(states === undefined ? {} : { states }),
          ...(at === undefined ? {} : { at }),
          ...held,
        }
      : // One a test gives a run started elsewhere, as the CLI lists it.
        {
          status: STATUS[outcome] ?? 0,
          description: states ?? "",
          source_file: at ?? null,
          source_line: 12,
          ...held,
        },
  );
  // All of it, however long, before the exit cuts it off.
  const listed = JSON.stringify({ project_id: project.id, declarations, pagination_key: null });
  await new Promise((resolve) => process.stdout.write(listed, resolve));
  process.exit(0);
}
if (command === "show") {
  const task = taskById(state, option("--task"));
  const endsAsking = endedAsking(task);
  task.watches++;
  if (task.watches <= (task.script.asksAnew ?? 0)) {
    // It works a while, then asks something new.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
    const asked = { id: `new-${task.watches}`, content: `Question ${task.watches}?` };
    task.script.questions = [...(task.script.questions ?? []), asked];
  }
  const pause = pausedNow(state, task, task.watches - 1);
  if (pause !== undefined) {
    write(state);
    const project = state.projects.find((each) => each.id === task.project);
    print({
      project_id: task.project,
      task: pausedJson(task, pause),
      web_url: page(task.project),
      properties: task.pausedLooks <= (pause.unreadFor ?? 0) ? null : project.properties,
    });
    // As for a run that waits for an answer, but it gives no questions.
    process.exit(10);
  }
  const progress = task.script.progress?.[task.watches - 1];
  if (progress !== undefined) setProperties(state, task, progress);
  if (endsAsking) end(state, task);
  write(state);
  const open = openOf(task);
  // Once ended, only a conversation project that completed still gives its questions, and then
  // without its properties. Any other end reads as if nothing had been asked.
  const { conversation } = state.projects.find((each) => each.id === task.project);
  const over = task.ended && task.again !== true;
  const asksOn =
    conversation && ["COMPLETE", "COMPLETE_WITH_ERRORS"].includes(task.script.result?.status);
  const ask = () => {
    print({
      project_id: task.project,
      task: over
        ? taskJson(task, task.script.result.status)
        : waits(task)
          ? waitingJson(task)
          : taskJson(task, underWay(task)),
      questions: open.map((question) => ({
        question_id: question.id,
        content: question.content,
        suggestions: question.suggestions ?? [],
        state: over && task.script.closes === true ? "UNANSWERED" : (question.state ?? "PENDING"),
      })),
    });
    process.exit(10);
  };
  // It asks only as the first watch's time runs out.
  const late = task.script.asksLate === true && task.watches === 1;
  if (open.length > 0 && (!over || asksOn) && !late) ask();
  if (task.watches === task.script.signedOutAt) {
    // The login is gone.
    process.stderr.write("Not signed in\n");
    process.exit(5);
  }
  const holding =
    late ||
    (((task.script.hold === true && !task.ended) || task.again === true) &&
      (task.script.endOnWatch === undefined || task.watches < task.script.endOnWatch));
  if (holding) {
    release();
    // Runs until the wait's time ends it, as the CLI's --non-interactive wait does.
    process.on("SIGTERM", () => {
      if (late) ask();
      print({
        project_id: task.project,
        task: taskJson(task, "IN_PROGRESS"),
        web_url: page(task.project),
        properties: null,
      });
      process.exit(130);
    });
    setInterval(() => {}, 1000);
  } else if (task.watches <= (task.script.unlistedFor ?? 0)) {
    // Not listed yet: `show` prints no task.
    print({ project_id: task.project, task: null, properties: null });
    process.exit(task.script.unlistedExit ?? 0);
  } else if (task.watches <= (task.script.unreadFor ?? 0)) {
    // Ended, but its properties couldn't be read: the CLI exits as for the error.
    print({
      project_id: task.project,
      task: taskJson(task, task.script.result.status),
      properties: null,
    });
    process.exit(3);
  } else {
    // A conversation project's one task may still show its last run at first.
    const earlier = state.projects
      .find((each) => each.id === task.project)
      .tasks.filter((each) => each.id === task.id && each !== task)
      .at(-1);
    const stale =
      state.staleAlways === true || (state.staleFirstWatch === true && task.watches === 1);
    const shown = stale && earlier ? earlier : task;
    if (shown === task) end(state, task);
    write(state);
    const project = state.projects.find((each) => each.id === task.project);
    const result = shown.script.result;
    print({
      project_id: task.project,
      project: { project_id: task.project },
      task: taskJson(shown, result.status),
      web_url: page(task.project),
      properties: (project.properties ?? []).map(({ failure_message: _, ...shown }) => shown),
    });
    process.exit(result.status === "COMPLETE" ? 0 : 1);
  }
}
if (command === "questions" && !args.includes("--answer")) {
  if (["limited", "unasked"].includes(state.looks)) process.exit(6);
  const project = state.projects.find((each) => each.id === args[1]);
  const task =
    option("--task") === undefined ? project.tasks.at(-1) : taskById(state, option("--task"));
  // A project nothing ran in yet has no task, and nothing asked.
  if (task === undefined) {
    print({ project_id: project.id, task: null, questions: [] });
    process.exit(0);
  }
  // A conversation project lists every prompt's, and says PENDING of each without an answer, or
  // UNANSWERED where the script has its end `closes` them.
  const asking = project.conversation ? project.tasks : [task];
  print({
    project_id: project.id,
    task: taskJson(task, task.ended ? task.script.result.status : "IN_PROGRESS"),
    questions: asking.flatMap((each) =>
      (each.script.questions ?? []).map((question) => ({
        question_id: question.id,
        content: question.content,
        state:
          question.id in each.answers
            ? "ANSWERED"
            : !openOf(each).includes(question)
              ? "IGNORED"
              : task.ended && (!project.conversation || task.script.closes === true)
                ? "UNANSWERED"
                : (question.state ?? "PENDING"),
      })),
    ),
  });
  process.exit(0);
}
if (command === "questions") {
  const [id, ...rest] = option("--answer").split("=");
  const task = allTasks(state).find((each) =>
    (each.script.questions ?? []).some((question) => question.id === id),
  );
  if (task === undefined || task.script.closed === true) process.exit(4);
  if (task.ended) {
    if (!state.projects.find((each) => each.id === task.project).conversation) {
      process.stderr.write("The run has ended, so no answer can reach Aristotle now.\n");
      process.exit(4);
    }
    // An answer sets a conversation project's proof going again, for more credits.
    task.again = true;
  }
  if (task.script.answers === "lost") process.exit(7);
  if (task.script.answers === "interrupted") process.exit(130);
  if (task.script.answers === "limited") {
    // The answer's own request rate limited, after its lookup went through.
    process.stderr.write("Error: too many requests\n");
    process.exit(6);
  }
  if (task.script.answers === "refusedByProxy" || task.script.answers === "refused") {
    // The answer's own request refused on the way, by a proxy or a source the CLI can't name,
    // with nothing on stdout.
    process.stderr.write(
      task.script.answers === "refused"
        ? "Error: request refused (403 Forbidden)\n"
        : "Error: request blocked by a proxy (403 Forbidden, via proxy.test)\n",
    );
    process.exit(4);
  }
  if (task.script.answers === "unsent" || task.script.answers === "blocked") {
    // Its lookup failed before it sent anything: rate limited (6), or a proxy's refusal (4).
    print({ outcome: "not_processed", error: "the lookup failed" });
    process.exit(task.script.answers === "unsent" ? 6 : 4);
  }
  task.answers[id] = rest.join("=");
  write(state);
  print({ project_id: task.project, task: taskJson(task, "IN_PROGRESS"), questions: [] });
  process.exit(0);
}
if (command === "download" && !args.some((arg) => arg.startsWith("--artifact="))) {
  // The whole project, as one archive whose paths start at its root.
  if (state.archives === "refused") {
    process.stderr.write("Error: the archive is too large for Acme Orchard\n");
    process.exit(1);
  }
  const project = state.projects.find((each) => each.id === args[1]);
  const from = NodeFS.mkdtempSync(NodePath.join(folder, "archive-"));
  for (const [path, content] of Object.entries(project.files)) {
    const to = NodePath.join(from, path);
    NodeFS.mkdirSync(NodePath.dirname(to), { recursive: true });
    NodeFS.writeFileSync(to, content);
  }
  const names = NodeFS.readdirSync(from);
  NodeChildProcess.execFileSync("tar", ["-czf", option("--destination"), "-C", from, ...names]);
  NodeFS.rmSync(from, { recursive: true, force: true });
  print({ project_id: project.id, result_path: option("--destination") });
  process.exit(0);
}
if (command === "download") {
  // How this download goes: the last way given is every later one's too.
  const nth = state.calls.filter(
    ([name, ...rest]) => name === command && rest.some((arg) => arg.startsWith("--artifact=")),
  ).length;
  const how = state.downloads?.[Math.min(nth, state.downloads.length) - 1] ?? "sent";
  // None of these prints anything on stdout.
  if (how === "refused") {
    process.stderr.write("Error: request blocked by a proxy (403 Forbidden, via proxy.test)\n");
    process.exit(4);
  }
  if (how === "limited") {
    process.stderr.write("Error: too many requests\n");
    process.exit(6);
  }
  if (how === "cut") process.exit(130);
  const project = state.projects.find((each) => each.id === args[1]);
  // Aristotle still shows the project as it was before the last files sent.
  const shown = how === "before" ? (project.before ?? {}) : project.files;
  const to = option("--destination");
  const files = [];
  const missing = [];
  args.forEach((arg) => {
    if (!arg.startsWith("--artifact=")) return;
    const path = arg.slice("--artifact=".length);
    if (!(path in shown) || state.dropUploads === true) return missing.push(path);
    const saved = NodePath.join(to, path);
    NodeFS.mkdirSync(NodePath.dirname(saved), { recursive: true });
    NodeFS.writeFileSync(saved, shown[path]);
    files.push({ artifact_path: path, saved_path: saved });
  });
  print({ files, missing });
  process.exit(missing.length > 0 ? 4 : 0);
}
if (command === "cancel") process.exit(0);
// A `show` still holding waits for its SIGTERM; anything else is a command the fake doesn't know.
if (command !== "show") process.stderr.write(`the fake doesn't know ${command}\n`);
if (command !== "show") process.exit(2);
