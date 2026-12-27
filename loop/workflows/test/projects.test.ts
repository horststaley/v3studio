import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import type { WorkflowSettingsValues } from "@t3tools/contracts";
import { afterEach } from "vite-plus/test";

import { sitesIn } from "../../../apps/server/src/workflows/DispatcherPages.ts";
import { declare } from "../../../apps/server/src/workflows/settings.ts";
import * as WorkflowSettings from "../../../apps/server/src/workflows/WorkflowSettings.ts";
import "./globals.ts";
import {
  dispatchersOf,
  LOOP,
  loopStarts,
  projectsOn,
  readDispatching,
  readProject,
} from "../lib/projects.ts";

const example = JSON.parse(
  NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", "projects.example.json"), "utf8"),
) as { projects: { example: Record<string, unknown> } };
const briefs = NodePath.join(import.meta.dirname, "..", "briefs.example");
const aristotle = {
  cli: "/usr/local/bin/aristotle",
  config: "/home/OWNER/.config/loop/aristotle",
};

const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-projects-"));
afterEach(() => {
  delete process.env["LOOP_PROJECTS"];
});

const settingsWith = (
  entry: Record<string, unknown>,
  more: Record<string, unknown> = {},
  top: Record<string, unknown> = {},
) => {
  const file = NodePath.join(folder, "projects.json");
  NodeFS.writeFileSync(
    file,
    JSON.stringify({
      ...example,
      ...top,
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
  it("refuses two reviewers with one name, as the reviewers field does", () => {
    const reviewers = example.projects.example["reviewers"] as ReadonlyArray<{
      readonly name: string;
      readonly model: unknown;
    }>;
    settingsWith({ reviewers: reviewers.map((reviewer) => ({ ...reviewer, name: "same" })) });
    expect(declared).toThrow("example: Reviewers names one twice.");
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
  it("lets a project added in the app wait, off, for its entry in the file", () => {
    settingsWith({});
    const saved = declared().now();
    const { reviewers: _reviewers, ...copied } = saved.entries["example"]!.values;
    const added = (on: boolean) => ({
      ...saved,
      entries: {
        ...saved.entries,
        web: { on, values: { ...copied, project: "p2", repo: "owner/web" } },
      },
    });
    expect(LOOP.check?.(added(false))).toEqual([]);
    expect(LOOP.check?.(added(true))).toContainEqual(
      expect.objectContaining({
        entry: "web",
        message: expect.stringContaining("no entry for web"),
      }),
    );
  });
  it("takes as sites a dispatcher may read only the names the server reads there", () => {
    settingsWith({});
    const saved = declared().now();
    const example = saved.entries["example"]!;
    const refusedFor = (sites: string) =>
      (
        LOOP.check?.({
          ...saved,
          entries: {
            example: { ...example, values: { ...example.values, dispatcher_sites: sites } },
          },
        }) ?? []
      ).filter((problem) => typeof problem !== "string" && problem.field === "dispatcher_sites");
    const good = ["docs.example.com", "*.example.org", "Example.net", "xn--bcher-kva.example"];
    expect(refusedFor(good.join(" "))).toEqual([]);
    expect(refusedFor(good.join(", "))).toEqual([]);
    expect(refusedFor("")).toEqual([]);
    expect(sitesIn(good.join(", "))).toEqual(good.map((site) => site.toLowerCase()));
    for (const site of [
      "https://docs.example.com",
      "docs.example.com/guide",
      "docs.example.com:8443",
      "localhost",
      "10.0.0.1",
      "[::1]",
      "*",
      "*.com",
      "docs.*.com",
    ]) {
      expect(refusedFor(`docs.example.com ${site}`), site).toEqual([
        expect.objectContaining({ entry: "example", message: expect.stringContaining(site) }),
      ]);
      expect(sitesIn(site), site).toEqual([]);
    }
  });
  it("leaves every entry's runs in a V3 Studio project to the dispatcher on in it", () => {
    settingsWith({});
    const loop = declared();
    const now = loop.now();
    const values = now.entries["example"]?.values ?? {};
    const saved = (project: string) =>
      ({
        ...loop,
        now: () => ({
          ...now,
          version: 2,
          entries: {
            example: { on: true, values: { ...values, dispatcher: true } },
            web: { on: true, values: { ...values, project, repo: "owner/web", dispatcher: false } },
          },
        }),
      }) as typeof loop;
    expect(loopStarts(saved(values["project"] as string), "web")).toBe(false);
    expect(loopStarts(saved("another"), "web")).toBe(true);
  });
  it("keeps one dispatcher on in a V3 Studio project whose settings were saved with two", () => {
    settingsWith({});
    const loop = declared();
    const now = loop.now();
    const values = { ...now.entries["example"]?.values, dispatcher: true };
    const saved = {
      ...loop,
      now: () => ({
        ...now,
        version: 2,
        entries: {
          web: { on: true, values: { ...values, repo: "owner/web" } },
          example: { on: true, values },
        },
      }),
    } as typeof loop;
    const on = Object.entries(dispatchersOf(saved)).map(([name, entry]) => [name, entry.on]);
    expect(Object.fromEntries(on)).toEqual({ example: true, web: false });
  });
  it("keeps a V3 Studio project with a dispatcher on to one entry", () => {
    settingsWith({});
    const saved = declared().now();
    const values = saved.entries["example"]!.values;
    const two = (dispatcher: boolean, project: string, first = true) => ({
      ...saved,
      entries: {
        example: { on: true, values: { ...values, dispatcher: first } },
        web: { on: true, values: { ...values, project, repo: "owner/web", dispatcher } },
      },
    });
    const refusals = (settings: ReturnType<typeof two>) =>
      (LOOP.check?.(settings) ?? []).filter(
        (problem) => typeof problem !== "string" && problem.field === "dispatcher",
      );
    expect(refusals(two(true, values["project"] as string))).toEqual([
      expect.objectContaining({
        entry: "example",
        message: expect.stringContaining("example and web"),
      }),
      expect.objectContaining({ entry: "web" }),
    ]);
    // Another entry in it, even with no dispatcher of its own, would start runs beside it.
    expect(refusals(two(false, values["project"] as string))).toHaveLength(2);
    expect(refusals(two(false, values["project"] as string, false))).toEqual([]);
    expect(refusals(two(true, "another"))).toEqual([]);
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
  it.effect(
    "keeps a saved dispatcher off for a project whose agents run in a linked environment",
    () =>
      Effect.gen(function* () {
        // The machine file names the environment after the dispatcher was saved on.
        settingsWith({ environment: "env-1" });
        const saved = savedAs((values) => ({ ...values, dispatcher: true }));
        expect(dispatchersOf(saved)["example"]?.on).toBe(false);
        const read = yield* Effect.flip(readDispatching(saved, "example"));
        expect(read.message).toContain("linked environment");
        settingsWith({});
        expect(dispatchersOf(saved)["example"]?.on).toBe(true);
      }),
  );
  it("leaves starting a project's runs to its dispatcher while it is on", () => {
    settingsWith({});
    expect(
      loopStarts(
        savedAs((values) => ({ ...values, dispatcher: false })),
        "example",
      ),
    ).toBe(true);
    expect(
      loopStarts(
        savedAs((values) => ({ ...values, dispatcher: true })),
        "example",
      ),
    ).toBe(false);
    // Turned off as a project, or in a linked environment, the loop starts its runs again.
    expect(
      loopStarts(
        savedAs((values) => ({ ...values, dispatcher: true }), false),
        "example",
      ),
    ).toBe(true);
    settingsWith({ environment: "env-1" });
    expect(
      loopStarts(
        savedAs((values) => ({ ...values, dispatcher: true })),
        "example",
      ),
    ).toBe(true);
  });
  it("starts nothing once the machine file is gone, whatever is saved", () => {
    settingsWith({});
    const saved = savedAs((values) => values);
    expect(Object.keys(projectsOn(saved))).toEqual(["example"]);
    process.env["LOOP_PROJECTS"] = NodePath.join(folder, "gone.json");
    expect(projectsOn(saved)).toEqual({});
  });
  it.effect(
    "proves nothing unless an entry asks, and refuses proving without Aristotle's CLI",
    () =>
      Effect.gen(function* () {
        settingsWith({});
        expect(declared().now().entries["example"]?.values["prove"]).toBe(false);
        const plain = yield* readProject(declared(), "example");
        expect(plain.prove).toBeUndefined();
        expect(plain.aristotle).toBeUndefined();
        settingsWith({ prove: { wait: "6 hours" } });
        expect(declared).toThrow("example: proving needs Aristotle's CLI and login folder");
        settingsWith({ prove: { wait: "6 hours", watch: "20 minutes" } }, {}, { aristotle });
        const proving = yield* readProject(declared(), "example");
        expect(proving.prove).toEqual({ wait: "6 hours", watch: "20 minutes" });
        expect(proving.aristotle).toEqual(aristotle);
      }),
  );
  it("refuses a relative path to Aristotle's CLI or login", () => {
    settingsWith(
      { prove: { wait: "6 hours" } },
      {},
      { aristotle: { cli: "/usr/local/bin/aristotle", config: "./aristotle-login" } },
    );
    expect(declared).toThrow();
  });
  it("refuses a proof wait that isn't a span", () => {
    settingsWith({ prove: { wait: "soon" } }, {}, { aristotle });
    expect(declared).toThrow("Proof wait");
  });
});

describe("proving in the app", () => {
  it.effect("importing, saving and undoing keep a project's proving", () =>
    Effect.gen(function* () {
      settingsWith({ prove: { wait: "6 hours", watch: "20 minutes" } }, {}, { aristotle });
      const registry = yield* WorkflowSettings.makeRegistry(WorkflowSettings.memoryStore());
      yield* registry.accept("ticket.ts", [declare("loop", LOOP, registry.source)]);
      const service = registry.service({
        runsUnderWay: () => Effect.succeed(0),
        changed: () => Effect.void,
        verify: (_file, name, values) =>
          Effect.sync(() => {
            try {
              declare(name, LOOP, { get: () => ({ version: 99, values }) });
              return undefined;
            } catch (error) {
              return String(error);
            }
          }),
      });
      const owner = { label: "Laptop", sessionId: "session" };
      const now = service.list.pipe(Effect.map((listed) => listed.groups[0]!));
      const example = (group: { readonly values: WorkflowSettingsValues }) =>
        group.values.entries["example"]!;
      const proving = (group: { readonly values: WorkflowSettingsValues }) => {
        const { prove, prove_wait, prove_watch } = example(group).values;
        return { prove, prove_wait, prove_watch };
      };
      const kept = { prove: true, prove_wait: "6 hours", prove_watch: "20 minutes" };
      const change = (
        group: { readonly version: number; readonly values: WorkflowSettingsValues },
        values: WorkflowSettingsValues["shared"],
      ) =>
        service.save(
          {
            name: "loop",
            baseVersion: group.version,
            values: {
              ...group.values,
              entries: {
                example: { ...example(group), values: { ...example(group).values, ...values } },
              },
            },
          },
          owner,
        );

      const imported = yield* now;
      expect(proving(imported)).toEqual(kept);
      // A save of something else keeps it.
      yield* change(imported, { rounds: 5 });
      const saved = yield* now;
      expect(proving(saved)).toEqual(kept);
      // Turned off, then that undone: it comes back as it was.
      yield* change(saved, { prove: false });
      const off = yield* now;
      expect(example(off).values["prove"]).toBe(false);
      yield* service.undo({ name: "loop", baseVersion: off.version, version: off.version }, owner);
      const back = yield* now;
      expect(proving(back)).toEqual(kept);
      expect(example(back).values["rounds"]).toBe(5);
      const project = yield* readProject(declare("loop", LOOP, registry.source).handle, "example");
      expect(project.prove).toEqual({ wait: "6 hours", watch: "20 minutes" });
    }),
  );
});

describe("reviewers in the app", () => {
  it.effect("a reviewer's model changes in the app, and a run reads the new one", () =>
    Effect.gen(function* () {
      settingsWith({});
      const registry = yield* WorkflowSettings.makeRegistry(WorkflowSettings.memoryStore());
      yield* registry.accept("ticket.ts", [declare("loop", LOOP, registry.source)]);
      const service = registry.service({
        runsUnderWay: () => Effect.succeed(0),
        changed: () => Effect.void,
        verify: () => Effect.undefined,
      });
      const owner = { label: "Laptop", sessionId: "session" };
      const group = (yield* service.list).groups[0]!;
      const example = group.values.entries["example"]!;
      const reviewers = example.values["reviewers"] as ReadonlyArray<{
        readonly name: string;
        readonly model: { readonly instanceId: string; readonly model: string };
      }>;
      const save = (slots: WorkflowSettingsValues["shared"][string]) =>
        service.save(
          {
            name: "loop",
            baseVersion: group.version,
            values: {
              ...group.values,
              entries: {
                example: { ...example, values: { ...example.values, reviewers: slots } },
              },
            },
          },
          owner,
        );
      const changed = reviewers.map((reviewer, at) =>
        at === 0 ? { ...reviewer, model: { instanceId: "codex", model: "gpt-5.5" } } : reviewer,
      );
      // Two reviewers on one model is still refused, and so is a name the file doesn't give.
      const same = yield* save(
        reviewers.map((reviewer) => ({ ...reviewer, model: reviewers[1]!.model })),
      ).pipe(Effect.flip);
      expect(same.message).toContain("each reviewer needs a model of its own");
      const renamed = yield* save(
        changed.map((reviewer, at) => (at === 0 ? { ...reviewer, name: "third" } : reviewer)),
      ).pipe(Effect.flip);
      expect(renamed.message).toContain(
        "The names and number of reviewers come from projects.json",
      );

      yield* save(changed);
      const project = yield* readProject(declare("loop", LOOP, registry.source).handle, "example");
      expect(project.reviewers.map((reviewer) => [reviewer.name, reviewer.model.model])).toEqual([
        ["first", "gpt-5.5"],
        ["second", "gpt-5"],
      ]);
    }),
  );
});
