import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import type { WorkflowSettingsValues } from "@t3tools/contracts";
import { afterEach } from "vite-plus/test";

import { declare } from "../../../apps/server/src/workflows/settings.ts";
import "./globals.ts";
import { LOOP, projectsOn, readProject } from "../lib/projects.ts";

const example = JSON.parse(
  NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", "projects.example.json"), "utf8"),
) as { projects: { example: Record<string, unknown> } };
const briefs = NodePath.join(import.meta.dirname, "..", "briefs.example");

const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-projects-"));
afterEach(() => {
  delete process.env["LOOP_PROJECTS"];
});

const settingsWith = (
  entry: Record<string, unknown>,
  more: Record<string, unknown> = {},
  machine: Record<string, unknown> = {},
) => {
  const file = NodePath.join(folder, "projects.json");
  NodeFS.writeFileSync(
    file,
    JSON.stringify({
      ...example,
      ...machine,
      projects: { example: { ...example.projects.example, briefs, ...entry }, ...more },
    }),
  );
  process.env["LOOP_PROJECTS"] = file;
};

const declared = () => T3.settings("loop", LOOP);

/** The loop's settings as they would be saved, with `example` as `change` leaves it. */
const savedAs = (
  change: (values: Record<string, unknown>) => Record<string, unknown>,
  on = true,
) => {
  const loop = declared();
  const now = loop.now();
  const values = change({ ...now.entries["example"]?.values });
  return {
    ...loop,
    now: () => ({ ...now, version: 2, entries: { example: { on, values } } }),
  } as typeof loop;
};

describe("the loop's settings", () => {
  it("refuses two entries on one repo", () => {
    settingsWith({}, { other: { ...example.projects.example, briefs, project: "another" } });
    expect(declared).toThrow("example and other share owner/example");
  });
  it("imports the example as it is, its briefs among it", () => {
    settingsWith({});
    const values = declared().now().entries["example"]?.values;
    expect(values?.["repo"]).toBe("owner/example");
    expect(values?.["timeout_build"]).toBe("4 hours");
    expect(values?.["brief_builder"]).toBe(
      NodeFS.readFileSync(NodePath.join(briefs, "builder.md"), "utf8"),
    );
  });
  it("imports an entry with no started state, which moves nothing at pickup", () => {
    settingsWith({ started: undefined });
    expect(declared().now().entries["example"]?.values["started"]).toBeUndefined();
    settingsWith({});
    expect(declared().now().entries["example"]?.values["started"]).toBe("In Progress");
  });
  it("refuses a started state that is the done state", () => {
    settingsWith({ started: "Done" });
    expect(declared).toThrow("example: started and done name one state, Done");
  });
  it("refuses a repo not written in lowercase, as the warden names it", () => {
    settingsWith({ repo: "Owner/Example" });
    expect(declared).toThrow("example: write repo in lowercase, owner/example");
  });
  it("refuses two reviewers on one model", () => {
    const reviewers = example.projects.example["reviewers"] as ReadonlyArray<{
      readonly name: string;
      readonly model: unknown;
    }>;
    settingsWith({
      reviewers: reviewers.map((reviewer) => ({ ...reviewer, model: reviewers[0]?.model })),
    });
    expect(declared).toThrow("example: each reviewer needs a model of its own");
  });
  it("refuses a reviewer name a run's steps can't carry, in a save as in the file", () => {
    settingsWith({});
    const saved = declared().now();
    const example = saved.entries["example"]!;
    const reviewers = example.values["reviewers"] as ReadonlyArray<
      WorkflowSettingsValues["shared"]
    >;
    const renamed = {
      ...saved,
      entries: {
        example: {
          ...example,
          values: {
            ...example.values,
            reviewers: reviewers.map((reviewer, at) =>
              at === 0 ? { ...reviewer, name: "two words" } : reviewer,
            ),
          },
        },
      },
    };
    expect(LOOP.check?.(renamed)).toContainEqual({
      entry: "example",
      field: "reviewers",
      message: 'name each reviewer with letters, digits, dashes and underscores, not "two words"',
    });
  });
  it("leaves a value the app holds now be in the file, but checks it as the first settings", () => {
    settingsWith({});
    const saved = declared().now();
    // Left stale in the file after the import: the app's values count, and the loop loads.
    settingsWith({ rounds: 0, timeouts: "soon", merge_method: "fast" }, {}, { sweep: 5 });
    const loop = declare("loop", LOOP, {
      get: () => ({ version: 2, values: { shared: saved.shared, entries: saved.entries } }),
    });
    expect(loop.handle.now().entries["example"]?.values["rounds"]).toBe(
      saved.entries["example"]?.values["rounds"],
    );
    // As the first settings, the declaration checks them, a group that isn't one among them.
    expect(declared).toThrow("Review rounds");
    settingsWith({ timeouts: "1 hour" });
    expect(declared).toThrow("Planning");
  });
});

describe("readProject", () => {
  it.effect("reads a project's settings with the machine's part beside them", () =>
    Effect.gen(function* () {
      settingsWith({});
      const project = yield* readProject(
        savedAs((values) => ({ ...values, rounds: 5, brief_builder: "Build {{ticket}}" })),
        "example",
      );
      expect(project.rounds).toBe(5);
      expect(project.templates.builder).toBe("Build {{ticket}}");
      expect(project.timeouts).toEqual({
        dispatch: "30 minutes",
        build: "4 hours",
        review: "1 hour",
        question: "7 days",
      });
      expect(project.checkout).toBe(example.projects.example["checkout"]);
      expect(project.github.gate_app).toBe("loop-gate[bot]");
    }),
  );
  it.effect("refuses a project that is turned off, and leaves it out of the triggers", () =>
    Effect.gen(function* () {
      settingsWith({});
      const off = savedAs((values) => values, false);
      expect(projectsOn(off)).toEqual({});
      const read = yield* Effect.flip(readProject(off, "example"));
      expect(read.message).toBe("example is turned off in the loop's settings");
    }),
  );
  it("starts nothing once the machine file is gone, whatever is saved", () => {
    settingsWith({});
    const saved = savedAs((values) => values);
    expect(Object.keys(projectsOn(saved))).toEqual(["example"]);
    process.env["LOOP_PROJECTS"] = NodePath.join(folder, "gone.json");
    expect(projectsOn(saved)).toEqual({});
  });
});
