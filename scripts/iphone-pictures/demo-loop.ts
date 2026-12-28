import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type { ChildProcessSpawner } from "effect/process";
import * as NodeSqlite from "node:sqlite";

import { run, ScenarioError } from "../scenarios/shell.ts";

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
 * loop. Its workflows are not there, so nothing can start a run from them.
 */
export const placeLoop = Effect.fn("placeLoop")(function* (
  baseDir: string,
  dbPath: string,
  addProject: (
    workspace: string,
  ) => Effect.Effect<string, ScenarioError, ChildProcessSpawner.ChildProcessSpawner>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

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
  const project = yield* addProject(checkout);

  const loop = path.join(import.meta.dirname, "..", "..", "loop", "workflows");
  const placed = path.join(baseDir, "workflows", "loop");
  yield* fs.makeDirectory(placed);
  yield* fs.copy(path.join(loop, "lib"), path.join(placed, "lib"));
  yield* fs.copy(path.join(loop, "briefs.example"), path.join(placed, "briefs"));
  yield* fs.writeFileString(
    path.join(placed, "projects.json"),
    yield* encodeJson({
      // Nothing listens there, so the page says that the warden didn't answer.
      warden: { path: path.join(placed, "no-warden.sock") },
      github: {
        api: "https://api.github.com",
        app: { client_id: "made-up", private_key: path.join(placed, "none.pem"), installation: 1 },
        gate_app: "loop-gate[bot]",
      },
      aristotle: { cli: path.join(placed, "aristotle"), config: path.join(placed, "aristotle.d") },
      projects: {
        garden: {
          project,
          repo: "demo/garden",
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
          timeouts: {
            dispatch: "30 minutes",
            build: "4 hours",
            review: "1 hour",
            question: "7 days",
          },
          ci: { poll: "2 minutes", polls: 60 },
          checkout,
          worktrees: path.join(baseDir, "worktrees"),
        },
      },
    }),
  );
  const demo = path.join(baseDir, "workflows", "demo.ts");
  const questions = yield* fs.readFileString(demo);
  yield* fs.writeFileString(
    demo,
    `import { LOOP } from "./loop/lib/projects.ts";\nT3.settings("loop", LOOP);\n${questions}`,
  );

  // The server's own tracker, whose first prefix is GEN, so that labels and states have choices.
  yield* Effect.try({
    try: () => {
      const db = new NodeSqlite.DatabaseSync(dbPath, { timeout: 30_000 });
      try {
        db.prepare(
          `INSERT OR REPLACE INTO issue_tracker_bindings (project_id, tracker, scope, updated_at)
           VALUES (?, 'v3studio', 'GEN', ?)`,
        ).run(project, "2026-01-01T00:00:00.000Z");
        // As BuiltInIssueTracker makes it, which it does only once the tracker is first read.
        db.exec(
          `CREATE TABLE IF NOT EXISTS builtin_issue_labels (
             prefix TEXT NOT NULL, name TEXT NOT NULL, color TEXT, PRIMARY KEY (prefix, name)
           )`,
        );
        const label = db.prepare(
          "INSERT OR IGNORE INTO builtin_issue_labels (prefix, name) VALUES ('GEN', ?)",
        );
        for (const name of ["loop", "beds", "watering"]) label.run(name);
      } finally {
        db.close();
      }
    },
    catch: (cause) =>
      new ScenarioError({ message: `The garden project has no tracker: ${String(cause)}` }),
  });
});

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
