// A stand-in for Aristotle's CLI, as much of it as the proof steps use, with the JSON and exit
// codes its CLI reference gives. It keeps its state in `fake.json` in its login folder
// (XDG_CONFIG_HOME), and reads the key `aristotle login` would have stored there.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const folder = process.env.XDG_CONFIG_HOME ?? "";
const statePath = NodePath.join(folder, "fake.json");
const read = () => JSON.parse(NodeFS.readFileSync(statePath, "utf8"));
const write = (state) => NodeFS.writeFileSync(statePath, JSON.stringify(state, null, 1));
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

const state = read();
let key = null;
try {
  key = JSON.parse(
    NodeFS.readFileSync(NodePath.join(folder, "aristotle", "credentials.json"), "utf8"),
  ).api_key;
} catch {}
state.calls.push(args);
state.envs.push(Object.keys(process.env).toSorted());
state.authed.push(key === state.key);
write(state);

const taskJson = (task, status) => ({
  agent_task_id: task.id,
  project_id: task.project,
  status,
  output_summary:
    status === "IN_PROGRESS" || status === "QUEUED" ? "" : (task.script.result?.summary ?? ""),
});
const allTasks = (s) => s.projects.flatMap((project) => project.tasks);
const newTask = (s, project, sent, prompt) => {
  const task = {
    id: `t-${allTasks(s).length + 1}`,
    project: project.id,
    files: filesOf(sent),
    prompt: NodeFS.readFileSync(prompt, "utf8"),
    script: s.script[allTasks(s).length] ?? {
      result: { status: "COMPLETE", summary: "", properties: [] },
    },
    answers: {},
    watches: 0,
  };
  project.tasks.push(task);
  return task;
};

const [command] = args;
if (command === "submit" && args.includes("--dry-run")) {
  print({ paths: Object.keys(filesOf(option("--project-dir"))) });
  process.exit(0);
}
if (command === "submit") {
  const project = { id: `p-${state.projects.length + 1}`, name: option("--name"), tasks: [] };
  state.projects.push(project);
  const task = newTask(state, project, option("--project-dir"), option("--prompt-file"));
  if (state.loseSubmit === true) {
    state.loseSubmit = false;
    write(state);
    print({ outcome: "unknown", error: "the reply was lost" });
    process.exit(7);
  }
  write(state);
  print({
    project: { project_id: project.id },
    task: taskJson(task, "QUEUED"),
    web_url: `https://aristotle.test/${project.id}`,
  });
  process.exit(0);
}
if (command === "continue") {
  const project = state.projects.find((each) => each.id === args[1]);
  const task = newTask(state, project, option("--project-dir"), option("--prompt-file"));
  write(state);
  print({
    project_id: project.id,
    task: taskJson(task, "QUEUED"),
    files_applied: Object.keys(task.files).length,
  });
  process.exit(0);
}
if (command === "tasks") {
  const project = state.projects.find((each) => each.id === args[1]);
  print({
    project_id: project.id,
    tasks: project.tasks.toReversed().map((task) => taskJson(task, "IN_PROGRESS")),
    pagination_key: null,
  });
  process.exit(0);
}
if (command === "show" && args[1] === "--json" && args[2] === "--") {
  const project = state.projects.find((each) => each.name === args[3]);
  if (project === undefined) process.exit(4);
  print({
    project_id: project.id,
    project: { project_id: project.id },
    task: taskJson(project.tasks.at(-1), "IN_PROGRESS"),
  });
  process.exit(0);
}
if (command === "show") {
  const task = allTasks(state).find((each) => each.id === option("--task"));
  task.watches++;
  write(state);
  const open = (task.script.questions ?? []).filter((question) => !(question.id in task.answers));
  if (open.length > 0) {
    print({
      project_id: task.project,
      task: taskJson(task, "IN_PROGRESS"),
      questions: open.map((question) => ({
        question_id: question.id,
        content: question.content,
        suggestions: question.suggestions ?? [],
        state: "PENDING",
      })),
    });
    process.exit(10);
  }
  const holding =
    task.script.hold === true &&
    (task.script.endOnWatch === undefined || task.watches < task.script.endOnWatch);
  if (holding) {
    // Runs until the wait's time ends it, as the CLI's --non-interactive wait does.
    process.on("SIGTERM", () => {
      print({ project_id: task.project, task: taskJson(task, "IN_PROGRESS"), properties: null });
      process.exit(130);
    });
    setInterval(() => {}, 1000);
  } else {
    const result = task.script.result;
    print({
      project_id: task.project,
      project: { project_id: task.project },
      task: taskJson(task, result.status),
      web_url: `https://aristotle.test/${task.project}`,
      properties: result.properties,
    });
    process.exit(result.status === "COMPLETE" ? 0 : 1);
  }
}
if (command === "questions") {
  const [id, ...rest] = option("--answer").split("=");
  const task = allTasks(state).find((each) =>
    (each.script.questions ?? []).some((question) => question.id === id),
  );
  if (task === undefined || task.script.closed === true) process.exit(4);
  task.answers[id] = rest.join("=");
  write(state);
  print({ project_id: task.project, task: taskJson(task, "IN_PROGRESS"), questions: [] });
  process.exit(0);
}
if (command === "cancel") process.exit(0);
// A `show` still holding waits for its SIGTERM; anything else is a command the fake doesn't know.
if (command !== "show") process.stderr.write(`the fake doesn't know ${command}\n`);
if (command !== "show") process.exit(2);
