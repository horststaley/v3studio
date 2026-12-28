import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as NodeSqlite from "node:sqlite";

import { run, ScenarioError } from "../scenarios/shell.ts";
import { demoTickets } from "./demo-tickets.ts";

const KIMI = "accounts/fireworks/models/kimi-k3p1-pro";
const DEEPSEEK = "accounts/fireworks/models/deepseek-v4p1-flash-1214";
const GLM = "accounts/fireworks/models/glm-5p3";
/** The one provider every role's model is on, which the server reports as not signed in. */
const BOXED = "claude_boxed";

export const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const levels = (standard: string | null, ...ids: ReadonlyArray<string>) => ({
  optionDescriptors: [
    {
      id: "effort",
      label: "Reasoning",
      type: "select",
      options: ids.map((id) => ({
        id,
        label: `${id[0]!.toUpperCase()}${id.slice(1)}`,
        ...(id === standard ? { isDefault: true } : {}),
      })),
    },
  ],
});

const model = (slug: string, effort?: string) => ({
  instanceId: BOXED,
  model: slug,
  ...(effort === undefined ? {} : { options: [{ id: "effort", value: effort }] }),
});

/** The demo server's own settings: workflows on, and two Claude providers, both signed out. */
export const serverSettings = Effect.map(Path.Path, (path) => {
  const binaryPath = path.join(import.meta.dirname, "demo-claude.mjs");
  return {
    workflowsEnabled: true,
    defaultModelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-6" },
    providerModelPreferences: {
      [BOXED]: { hiddenModels: ["claude-opus-5-5", "claude-sonnet-5-5"], modelOrder: [] },
    },
    providerInstances: {
      claudeAgent: { driver: "claudeAgent", enabled: true, config: { binaryPath } },
      [BOXED]: {
        driver: "claudeAgent",
        enabled: true,
        displayName: "Claude (boxed)",
        config: {
          binaryPath,
          customModels: [
            {
              slug: KIMI,
              name: "Kimi K3.1 Pro",
              capabilities: levels("high", "low", "high", "max"),
            },
            { slug: DEEPSEEK, name: "DeepSeek V4.1 Flash" },
            { slug: GLM, name: "GLM 5.3", capabilities: levels(null, "low", "high") },
          ],
        },
      },
    },
  };
});

/**
 * A project "garden" whose loop settings use every kind of field, declared by the commit's own
 * loop, and "workshop", which isn't ready for it yet. The loop's workflows are not there, so
 * nothing can start a run from them. These and one more project are on the server's own tracker.
 */
export const placeLoop = Effect.fn("placeLoop")(function* (
  baseDir: string,
  dbPath: string,
  cli: (
    ...args: ReadonlyArray<string>
  ) => Effect.Effect<string, ScenarioError, ChildProcessSpawner.ChildProcessSpawner>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const addProject = (title: string, workspace: string) =>
    cli("project", "add", "--base-dir", baseDir, "--title", title, workspace).pipe(
      Effect.map((stdout) => /[0-9a-f]{8}-[0-9a-f-]{27}/.exec(stdout)?.[0]),
      Effect.filterOrFail(
        (id) => id !== undefined,
        () => new ScenarioError({ message: `The project ${title} was not added.` }),
      ),
    );

  const checkout = path.join(baseDir, "workspace", "garden");
  yield* run("git", ["init", "--quiet", "--initial-branch=main", checkout]);
  const git = (...args: ReadonlyArray<string>) =>
    run("git", [
      "-C",
      checkout,
      "-c",
      "user.name=Demo",
      "-c",
      "user.email=demo@example.com",
      ...args,
    ]);
  yield* git("commit", "--quiet", "--allow-empty", "--message", "The garden");
  yield* git("branch", "spring");
  yield* git("remote", "add", "origin", "https://github.com/demo/garden.git");
  const project = yield* addProject("Garden", checkout);
  const addEmpty = Effect.fnUntraced(function* (title: string) {
    const workspace = path.join(baseDir, "workspace", title.toLowerCase());
    yield* fs.makeDirectory(workspace);
    return yield* addProject(title, workspace);
  });
  const workshop = yield* addEmpty("Workshop");
  const attic = yield* addEmpty("Attic");

  const loop = path.join(import.meta.dirname, "..", "..", "loop", "workflows");
  const placed = path.join(baseDir, "workflows", "loop");
  yield* fs.makeDirectory(placed);
  yield* fs.copy(path.join(loop, "lib"), path.join(placed, "lib"));
  yield* fs.copy(path.join(loop, "briefs.example"), path.join(placed, "briefs"));
  const shared = {
    base: "main",
    labels: ["loop"],
    started: "In Progress",
    done: "Done",
    briefs: path.join(placed, "briefs"),
    dispatch: model("claude-sonnet-5-6", "high"),
    builder: model("claude-opus-5-6", "high"),
    reviewers: [
      { name: "first", model: model(KIMI, "high") },
      { name: "second", model: model(DEEPSEEK) },
    ],
    rounds: 3,
    merge_method: "squash",
    timeouts: { dispatch: "30 minutes", build: "4 hours", review: "1 hour", question: "7 days" },
    ci: { poll: "2 minutes", polls: 60 },
  };
  yield* fs.writeFileString(
    path.join(placed, "projects.json"),
    yield* encodeJson({
      // Nothing listens there, so the page says that the spending limit couldn't be read.
      warden: { path: path.join(placed, "no-warden.sock") },
      github: {
        api: "https://api.github.com",
        app: { client_id: "made-up", private_key: path.join(placed, "none.pem"), installation: 1 },
        gate_app: "loop-gate[bot]",
      },
      aristotle: { cli: path.join(placed, "aristotle"), config: path.join(placed, "aristotle.d") },
      projects: {
        // Two values other than the defaults, which "More" names while it is folded.
        garden: {
          ...shared,
          project,
          repo: "demo/garden",
          rounds: 5,
          merge_method: "rebase",
          checkout,
          worktrees: path.join(baseDir, "worktrees"),
        },
        // Not ready yet: its folders are missing.
        workshop: { ...shared, project: workshop, repo: "demo/workshop" },
      },
    }),
  );
  const runs = yield* fs.readFileString(path.join(import.meta.dirname, "demo-workflow.js"));
  yield* fs.writeFileString(
    path.join(baseDir, "workflows", "demo.ts"),
    [
      `import { dispatcherSteps } from "./loop/lib/dispatcherWords.ts";`,
      `import { LOOP } from "./loop/lib/projects.ts";`,
      `T3.settings("loop", LOOP);`,
      runs,
    ].join("\n"),
  );

  const minutesAgo = yield* clock;
  // Two projects with tickets of the server's own tracker, and one that has none yet.
  const projects = [
    { id: project, prefix: "GEN" },
    { id: workshop, prefix: "SHOP" },
    { id: attic, prefix: "ATT" },
  ];
  yield* Effect.try({
    try: () => {
      const db = new NodeSqlite.DatabaseSync(dbPath, { timeout: 30_000 });
      try {
        const bind = db.prepare(
          `INSERT OR REPLACE INTO issue_tracker_bindings (project_id, tracker, scope, updated_at)
           VALUES (?, 'v3studio', ?, ?)`,
        );
        for (const { id, prefix } of projects) bind.run(id, prefix, "2026-01-01T00:00:00.000Z");
        // First among the projects, so the Tickets page opens on it.
        db.prepare("UPDATE projection_projects SET pinned_at = ? WHERE project_id = ?").run(
          "2026-01-01T00:00:00.000Z",
          project,
        );
        addChat(db, project, checkout, minutesAgo);
      } finally {
        db.close();
      }
    },
    catch: (cause) =>
      new ScenarioError({ message: `The demo projects have no tracker or chat: ${String(cause)}` }),
  });
  const tickets = path.join(baseDir, "tickets.json");
  yield* fs.writeFileString(
    tickets,
    yield* encodeJson(yield* demoTickets({ garden: project, workshop })),
  );
  yield* cli("tickets", "import", "--base-dir", baseDir, tickets);
  // One with no tracker and no dispatcher.
  const glass = path.join(baseDir, "workspace", "greenhouse");
  yield* fs.makeDirectory(glass);
  return { garden: project, greenhouse: yield* addProject("Greenhouse", glass) };
});

const CHAT = "garden-dispatcher";
type MinutesAgo = (minutes: number) => string;
const clock = Effect.map(
  DateTime.now,
  (now): MinutesAgo =>
    (minutes) =>
      DateTime.formatIso(DateTime.subtract(now, { minutes })),
);

/** The dispatcher's chat, which the server reads on its next start, as it does the demo threads. */
const addChat = (
  db: NodeSqlite.DatabaseSync,
  project: string,
  checkout: string,
  minutesAgo: MinutesAgo,
) => {
  const said = [
    ["user", "Keep an eye on frost this week, please.", 95],
    [
      "assistant",
      "I will. DEMO-26 warns before the first frost, so I started it before the others.",
      94,
    ],
    ["user", "Which tickets need me today?", 13],
    [
      "assistant",
      "Four. DEMO-12, DEMO-21 and DEMO-24 are ready to merge, and DEMO-15 has a design for you to read. DEMO-22 and DEMO-26 go on without you.",
      12,
    ],
  ] as const;
  db.prepare(
    `INSERT INTO projection_threads (
       thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
       worktree_path, latest_turn_id, latest_user_message_at, created_at, updated_at
     ) VALUES (?, ?, 'Garden dispatcher', ?, 'full-access', 'default', ?, ?, ?, ?, ?)`,
  ).run(
    CHAT,
    project,
    '{"instanceId":"claudeAgent","model":"claude-opus-5-6"}',
    checkout,
    `${CHAT}-turn`,
    minutesAgo(13),
    minutesAgo(600),
    minutesAgo(12),
  );
  const message = db.prepare(
    `INSERT INTO projection_thread_messages (
       message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
  );
  for (const [index, [role, text, minutes]] of said.entries()) {
    const at = minutesAgo(minutes);
    message.run(`${CHAT}-${index}`, CHAT, `${CHAT}-turn`, role, text, at, at);
  }
};

/** Makes the dispatcher's wakes turns in its chat, some time apart; no agent runs here. */
export const giveChat = (dbPath: string) =>
  Effect.flatMap(clock, (minutesAgo) =>
    Effect.try({
      try: () => {
        const db = new NodeSqlite.DatabaseSync(dbPath, { timeout: 30_000 });
        try {
          const turns = db
            .prepare(
              `SELECT rowid AS id FROM workflow_steps
             WHERE run_id = (SELECT run_id FROM workflow_runs WHERE workflow = 'demo-dispatcher')
               AND status = 'completed' AND (name = 'thread' OR name LIKE 'wake/%')
             ORDER BY rowid DESC`,
            )
            .all();
          if (turns.length < 6) throw new Error(`it was woken ${turns.length} times`);
          const turn = db.prepare(
            `UPDATE workflow_steps SET kind = 'agent', thread_id = ?, started_at = ?, ended_at = ?
           WHERE rowid = ?`,
          );
          for (const [index, { id }] of turns.entries()) {
            turn.run(CHAT, minutesAgo(16 + index * 47), minutesAgo(15 + index * 47), id as number);
          }
        } finally {
          db.close();
        }
      },
      catch: (cause) =>
        new ScenarioError({ message: `The dispatcher has no chat: ${String(cause)}` }),
    }),
  ).pipe(Effect.retry({ times: 30, schedule: Schedule.spaced("1 second") }));

/** Puts a dispatcher's advice under the demo's question `name`, as the engine keeps it. */
export const adviseOn = Effect.fn("adviseOn")(function* (
  dbPath: string,
  name: string,
  text: string,
) {
  const at = "2026-01-01T00:00:00.000Z";
  const advice = yield* encodeJson({ text, at });
  const { changes } = yield* Effect.acquireUseRelease(
    Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath, { timeout: 30_000 })),
    (db) =>
      Effect.sync(() =>
        db
          .prepare(
            `INSERT OR REPLACE INTO workflow_store (key, value_json, updated_at)
             SELECT 'engine/question-advice/' || json_array(run_id, name, asking), ?, ?
             FROM workflow_step_requests WHERE name = ? AND asking IS NOT NULL`,
          )
          .run(advice, at, name),
      ),
    (db) => Effect.sync(() => db.close()),
  );
  if (changes === 0) {
    return yield* new ScenarioError({ message: `The demo asked no question ${name}.` });
  }
});
