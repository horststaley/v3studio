import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import type { WorkflowSettingsValues } from "@t3tools/contracts/workflowSettings";
import { afterEach } from "vite-plus/test";

import { declare } from "../../../apps/server/src/workflows/settings.ts";
import * as WorkflowSettings from "../../../apps/server/src/workflows/WorkflowSettings.ts";
import "./globals.ts";
import { fakeGitHub, installAristotle, REPO } from "./harness.ts";
import { notSites, notSshSites } from "../lib/sites.ts";
import {
  dispatchersOf,
  loadMachine,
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

const withoutFile = () => {
  process.env["LOOP_PROJECTS"] = NodePath.join(folder, "gone.json");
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
    expect(declared).toThrow("example: Another project here uses owner/example too");
  });
  describe("the variables of a program for paid experiments", () => {
    const loading = (environment: unknown) => {
      const paid = example.projects.example["paid"] as Record<string, unknown>;
      settingsWith({ paid: { ...paid, environment } });
      return loadMachine;
    };
    const many = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, at) => [`EXAMPLE_${at}`, "x"]));

    it("are taken by the names and values that fit, and may be left out", () => {
      const fine = {
        ...many(17),
        _A1: "x".repeat(1000),
        ENVIRONMENT: 'été 😀 = "$HOME"',
        PATHS: "1",
      };
      expect(loading(fine)()?.projects["example"]?.paid?.environment).toEqual(fine);
      expect(loading(undefined)()?.projects["example"]?.paid).not.toHaveProperty("environment");
    });

    it.each([
      "a",
      "aB",
      "1A",
      "A-B",
      "A B",
      "A=B",
      "É",
      "A\n",
      "",
      "PATH",
      "LANG",
      "HOME",
      "BASH_ENV",
      "ENV",
      "IFS",
      "LD_PRELOAD",
      "NODE_OPTIONS",
      "PYTHONPATH",
      "PYTHON",
      "GIT_DIR",
    ])("are refused for the name %j, which the error gives without the value", (name) => {
      const load = loading({ EXAMPLE_FINE: "never-shown", [name]: "never-shown" });
      expect(load).toThrow(
        `["projects"]["example"]["paid"]["environment"][${JSON.stringify(name)}]`,
      );
      expect(load).not.toThrow("never-shown");
    });

    it.each([
      ["empty", ""],
      ["too long", "never-shown".padEnd(1001, "x")],
      ["of two lines", "never-shown\nmore"],
      ["with a carriage return", "never-shown\r"],
      ["with a line separator", "never-shown\u2028more"],
      ["with a NUL", "never-shown\0"],
      ["with half a character", "never-shown\ud83d"],
      ["a number", 90125],
      ["a list", ["never-shown"]],
      ["nothing", null],
    ])("are refused for a value that is %s, which the error leaves out", (_, value) => {
      const load = loading({ EXAMPLE_FINE: "x", EXAMPLE_WRONG: value });
      expect(load).toThrow(`["projects"]["example"]["paid"]["environment"]["EXAMPLE_WRONG"]`);
      expect(load).not.toThrow(/never-shown|90125/);
    });

    it("are 20 at most, and names with values", () => {
      expect(loading(many(20))).not.toThrow();
      expect(loading(many(21))).toThrow(
        /At most 20 variables[^]*\["projects"\]\["example"\]\["paid"\]\["environment"\]/,
      );
      for (const wrong of ["never-shown", ["never-shown"]]) {
        expect(loading(wrong)).toThrow(`["example"]["paid"]["environment"]`);
        expect(loading(wrong)).not.toThrow("never-shown");
      }
    });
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
    expect(declared).toThrow("example: Pick another state: a merged ticket moves to Done already.");
  });
  it("refuses a repo not written in lowercase, as the warden names it", () => {
    settingsWith({ repo: "Owner/Example" });
    expect(declared).toThrow("example: Write the repository in small letters: owner/example");
  });
  it("has the digest and weekly report off until they are turned on, each with its times", () => {
    settingsWith({ dispatcher: { runs: 2, wakes: 6 } });
    const plans = (values: Record<string, unknown>) =>
      dispatchersOf(savedAs((now) => ({ ...now, ...values })))["example"]?.plans;
    expect(plans({})).toEqual({});
    const zone = "Europe/Paris";
    expect(
      plans({
        dispatcher_digest: true,
        dispatcher_digest_times: "18:00, 8:30",
        dispatcher_weekly: true,
        dispatcher_weekly_day: "5",
        dispatcher_zone: ` ${zone} `,
      }),
    ).toEqual({
      digest: { times: ["08:30", "18:00"], zone, day: null },
      weekly: { times: ["09:00"], zone, day: 5 },
    });
  });
  it("shows the time zone whatever else is on, with the server's as its default", () => {
    settingsWith({});
    const field = LOOP.fields.dispatcher_zone;
    expect(field).toMatchObject({
      title: "Time zone",
      default: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    expect(field).not.toHaveProperty("when");
  });
  it("refuses a time or a time zone that isn't one, and a brief no message could hold", () => {
    settingsWith({});
    const wrong = {
      dispatcher_digest_times: "8.30",
      dispatcher_weekly_time: "09:00 10:00",
      brief_weekly: "a".repeat(20_001),
      dispatcher_zone: "Paris time",
    };
    const saved = savedAs((now) => ({ ...now, ...wrong })).now();
    const found = LOOP.check(saved, ({ model }) => model).flatMap((problem) =>
      typeof problem === "string" || !("field" in problem) ? [] : [problem.field],
    );
    expect(found).toEqual(Object.keys(wrong));
  });
  it("refuses a dispatcher's site that is more than a site's name", () => {
    settingsWith({});
    const saved = declared().now();
    const { on, values } = saved.entries["example"]!;
    const refusals = (field: string, sites: string) =>
      LOOP.check?.({
        ...saved,
        entries: { example: { on, values: { ...values, [field]: sites } } },
      });
    for (const field of ["dispatcher_sites", "dispatcher_sites_refused"]) {
      expect(refusals(field, "docs.example.com *.example.org")).toEqual([]);
      expect(refusals(field, "docs.example.com https://example.org/a")).toEqual([
        {
          entry: "example",
          field,
          message:
            "Write each site as its name alone, such as docs.example.com or *.example.com, not https://example.org/a",
        },
      ]);
    }
    for (const field of ["dispatcher_ssh_sites", "dispatcher_ssh_sites_refused"]) {
      expect(refusals(field, "git.example.com")).toEqual([]);
      expect(refusals(field, "git.example.com *.example.org ssh.github.com")).toEqual([
        {
          entry: "example",
          field,
          message:
            "Write each site as its whole name, such as git.example.com, not *.example.org, ssh.github.com. GitHub is never open over SSH.",
        },
      ]);
    }
  });
  it("refuses two reviewers on one model", () => {
    const reviewers = example.projects.example["reviewers"] as ReadonlyArray<{
      readonly name: string;
      readonly model: unknown;
    }>;
    settingsWith({
      reviewers: reviewers.map((reviewer) => ({ ...reviewer, model: reviewers[0]?.model })),
    });
    expect(declared).toThrow(
      /example: Reviewers 1 and 2 are both on .*\. Each reviewer needs a model of its own\./,
    );
  });
  it("refuses a model its role can't run on this server, and only where the file says so", () => {
    const models = { builder: ["claude-opus-5-6"], reviewers: ["claude-*"] };
    settingsWith({}, {}, { models: undefined });
    expect(declared).not.toThrow();
    settingsWith({}, {}, { models });
    expect(declared).toThrow("is on gpt-5, which can't run as a reviewer on this server.");
    settingsWith({}, {}, { models: { ...models, reviewers: ["claude-*", "gpt-*"] } });
    expect(declared).not.toThrow();
    settingsWith({}, {}, { models: { planner: ["claude-opus-*"], builder: ["claude-opus"] } });
    expect(declared).toThrow(/Planner is on claude-sonnet-5-6, .*Builder is on claude-opus-5-6, /);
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
      message: 'Name each reviewer with letters, digits, dashes and underscores, not "two words"',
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
        message: expect.stringContaining("The server doesn't have web on its list"),
      }),
    );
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
        message: expect.stringContaining("here more than once"),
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
    expect(declared).toThrow("Time to plan");
  });
});

describe("how the loop's settings are picked", () => {
  /** The settings that are typed, each with why nothing could be offered to pick. Name a new one here. */
  const TYPED: Readonly<Record<string, string>> = {};
  const typed = (fields: Parameters<typeof T3.settings>[1]["fields"]) =>
    Object.entries(fields ?? {}).flatMap(([key, { kind, pick, picks, found }]) =>
      (kind === "text" && pick === undefined && found !== true) ||
      (kind === "number" && picks === undefined)
        ? [key]
        : [],
    );

  it("never by typing alone, unless the reason is stated here", () => {
    expect(
      typed({
        note: { kind: "text", title: "Note" },
        count: { kind: "number", title: "Count" },
        at: { kind: "text", title: "At", pick: "time" },
        few: { kind: "number", title: "Few", picks: [1, 2] },
        chat: { kind: "text", title: "Chat", found: true },
      }),
    ).toEqual(["note", "count"]);
    expect(typed({ ...LOOP.shared, ...LOOP.fields }).toSorted()).toEqual(
      Object.keys(TYPED).toSorted(),
    );
    expect(Object.values(TYPED).filter((reason) => reason.trim() === "")).toEqual([]);
  });

  it("with each default among what is offered", () => {
    for (const field of declare("loop", LOOP).declaration.fields) {
      if (field.picks !== undefined) expect(field.picks).toContain(field.default);
    }
  });

  it("with sites that the app refuses just as a save does", () => {
    const { dispatcher_sites: open, dispatcher_sites_refused: never } = LOOP.fields;
    expect(never.pattern).toBe(open.pattern);
    const allowed = new RegExp(open.pattern);
    for (const site of ["docs.example.com", "*.example.com", "a-b.example.co.uk"]) {
      expect([site, allowed.test(site), notSites(site)]).toEqual([site, true, []]);
    }
    for (const site of [
      "https://docs.example.com",
      "docs.example.com/a",
      "localhost",
      "a.loop.internal",
      "10.0.0.1",
      "*",
      "*.com*",
    ]) {
      expect([site, allowed.test(site), notSites(site)]).toEqual([site, false, [site]]);
    }
  });

  it("with sites over SSH by their whole names, and never GitHub", () => {
    const { dispatcher_ssh_sites: open, dispatcher_ssh_sites_refused: never } = LOOP.fields;
    expect([open.pick, never.pick, never.pattern]).toEqual(["sites", "sites", open.pattern]);
    const allowed = new RegExp(open.pattern);
    for (const site of ["git.example.com", "a-b.example.co.uk", "notgithub.com"]) {
      expect([site, allowed.test(site), notSshSites(site)]).toEqual([site, true, []]);
    }
    for (const site of [
      "*.example.com",
      "github.com",
      "ssh.github.com",
      "git@git.example.com",
      "git.example.com:22",
      "localhost",
      "10.0.0.1",
    ]) {
      expect([site, allowed.test(site), notSshSites(site)]).toEqual([site, false, [site]]);
    }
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
  it.effect("asks less of a round from the fourth, or from the one the project names", () =>
    Effect.gen(function* () {
      settingsWith({});
      const { late_round: unset } = yield* readProject(
        savedAs(({ late_round: _, ...values }) => values),
        "example",
      );
      const { late_round: named } = yield* readProject(
        savedAs((values) => ({ ...values, late_round: 7 })),
        "example",
      );
      expect([unset, named]).toEqual([4, 7]);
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
    withoutFile();
    expect(projectsOn(saved)).toEqual({});
  });
  it.effect(
    "proves nothing unless an entry asks, and refuses proving without Aristotle's CLI",
    () =>
      Effect.gen(function* () {
        settingsWith({});
        expect(declared().now().entries["example"]?.values["prove"]).toBe("off");
        const plain = yield* readProject(declared(), "example");
        expect(plain.prove).toBeUndefined();
        expect(plain.aristotle).toBeUndefined();
        settingsWith({ prove: { wait: "6 hours" } });
        expect(declared).toThrow("example: Aristotle isn't set up on the server yet");
        settingsWith({ prove: { wait: "6 hours", watch: "20 minutes" } }, {}, { aristotle });
        const proving = yield* readProject(declared(), "example");
        expect(proving.prove).toEqual({ wait: "6 hours", watch: "20 minutes" });
        expect(proving.aristotle).toEqual(aristotle);
        settingsWith({ prove: { wait: "6 hours", each: "night" } }, {}, { aristotle });
        const nights = yield* readProject(declared(), "example");
        expect(nights.prove).toEqual({ each: "night", wait: "6 hours" });
      }),
  );
  it.effect("keeps a time zone other than the server's own, for a project that proves", () =>
    Effect.gen(function* () {
      const zoned = (values: Record<string, unknown>) =>
        Effect.map(
          readProject(
            savedAs((now) => ({ ...now, ...values })),
            "example",
          ),
          ({ zone }) => zone,
        );
      settingsWith({ prove: { wait: "6 hours" } }, {}, { aristotle });
      expect(yield* zoned({})).toBeUndefined();
      expect(yield* zoned({ dispatcher_zone: " Europe/Paris " })).toBe("Europe/Paris");
      expect(yield* zoned({ dispatcher_zone: "Paris time" })).toBeUndefined();
      expect(yield* zoned({ prove: false })).toBeUndefined();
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
    expect(declared).toThrow("Wait for a proof");
  });
});

describe("proving in the app", () => {
  it.effect("importing, saving and undoing keep a project's proving", () =>
    Effect.gen(function* () {
      const folders = [{ folder: "src", id: "ring", name: "Ring proofs" }];
      settingsWith({ prove: { wait: "6 hours", watch: "20 minutes", folders } }, {}, { aristotle });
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
        const { prove, prove_wait, prove_watch, prove_folders } = example(group).values;
        return { prove, prove_wait, prove_watch, prove_folders };
      };
      const kept = {
        prove: "pull",
        prove_wait: "6 hours",
        prove_watch: "20 minutes",
        prove_folders: folders,
      };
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
      yield* change(saved, { prove: "off" });
      const off = yield* now;
      expect(example(off).values["prove"]).toBe("off");
      yield* service.undo({ name: "loop", baseVersion: off.version, version: off.version }, owner);
      const back = yield* now;
      expect(proving(back)).toEqual(kept);
      expect(example(back).values["rounds"]).toBe(5);
      const project = yield* readProject(declare("loop", LOOP, registry.source).handle, "example");
      expect(project.prove).toEqual({ wait: "6 hours", watch: "20 minutes", folders });
    }),
  );

  it.effect.each([
    [true, "pull"],
    [false, "off"],
  ] as const)("settings saved with proving as a switch, %s, read as %s", ([was, now]) =>
    Effect.gen(function* () {
      settingsWith({ prove: { wait: "6 hours" } }, {}, { aristotle });
      const { version: _, ...values } = declared().now();
      const entry = values.entries["example"]!;
      const example = { ...entry, values: { ...entry.values, prove: was } };
      const stored = { version: 1, values: { ...values, entries: { example } } };
      const loop = declare("loop", LOOP, { get: () => stored }).handle;
      expect(loop.now().entries["example"]?.values["prove"]).toBe(now);
      expect((yield* readProject(loop, "example")).prove).toEqual(
        was ? { wait: "6 hours" } : undefined,
      );
    }),
  );

  it.effect("settings saved before a folder could name a project read as they did", () =>
    Effect.gen(function* () {
      settingsWith({ prove: { wait: "6 hours" } }, {}, { aristotle });
      const project = yield* readProject(declared(), "example");
      expect(project.prove).toEqual({ wait: "6 hours" });
      const none = savedAs((values) => ({ ...values, prove_folders: [] }));
      expect((yield* readProject(none, "example")).prove).toEqual({ wait: "6 hours" });
    }),
  );

  it("refuses a folder named twice, one outside the repository and one with no project", () => {
    const refuses = (folders: unknown, says: string) => {
      settingsWith({ prove: { wait: "6 hours", folders } }, {}, { aristotle });
      expect(() => declared()).toThrow(says);
    };
    const ring = { folder: "src", id: "ring", name: "Ring proofs" };
    refuses([ring, { ...ring, id: "other" }], "names the folder src twice");
    const wrong = "pick a folder and its Aristotle project for each";
    refuses([{ ...ring, folder: "../src" }], wrong);
    refuses([{ ...ring, folder: "/src" }], wrong);
    refuses([{ ...ring, folder: "src/" }], wrong);
    refuses([{ ...ring, id: "" }], wrong);
    refuses(["src"], wrong);
  });
});

describe("the last checks in the app", () => {
  const named = (last_label?: string, last_check?: string) =>
    savedAs((values) => ({ ...values, last_label, last_check }));

  it.effect("are read for a run only where both parts are named", () =>
    Effect.gen(function* () {
      settingsWith({});
      expect(yield* readProject(declared(), "example")).not.toHaveProperty("last_checks");
      expect(yield* readProject(named("", " "), "example")).not.toHaveProperty("last_checks");
      const { last_checks } = yield* readProject(named("last-checks", "Last checks"), "example");
      expect(last_checks).toEqual({ label: "last-checks", check: "Last checks" });
    }),
  );

  it("ask for the part that is missing", () => {
    settingsWith({});
    const problems = (label: string, check: string) => LOOP.check(named(label, check).now());
    expect(problems("last-checks", "Last checks")).toEqual([]);
    expect(problems("last-checks", "")).toMatchObject([{ entry: "example", field: "last_check" }]);
    expect(problems("", "Last checks")).toMatchObject([{ entry: "example", field: "last_label" }]);
  });

  it.live("offer what GitHub has, the saved check too, and nothing when it doesn't answer", () =>
    Effect.gen(function* () {
      const github = yield* Effect.acquireRelease(Effect.promise(fakeGitHub), (made) =>
        Effect.sync(made.close),
      );
      github.state.repoLabels = ["last-checks", "loop"];
      const choices = (repo: string, config: object) => {
        settingsWith({ repo }, {}, { github: config });
        const values = {
          shared: {},
          entries: { example: { on: true, values: { repo, last_check: "Farm" } } },
        };
        return Effect.promise(async () => {
          const shown = await LOOP.outside(values, {
            stored: async () => [],
            completed: async () => false,
            thread: async () => undefined,
          });
          return shown.entries["example"]?.choices;
        });
      };
      const offered = yield* choices(REPO, github.config);
      expect(offered).toMatchObject({
        last_label: [{ value: "last-checks" }, { value: "loop" }],
        last_check: [{ value: "Farm", label: "Farm" }],
      });
      const unread = yield* choices("owner/elsewhere", {
        ...github.config,
        api: "http://127.0.0.1:9",
      });
      expect(unread).not.toHaveProperty("last_label");
      expect(unread).not.toHaveProperty("last_check");
    }),
  );
});

describe("picking a code folder and its Aristotle project", () => {
  const picking = Effect.fn("picking")(function* (
    use: (
      ask: (from: "folders" | "linked", search?: string) => ReturnType<typeof LOOP.choices>,
      state: Awaited<ReturnType<typeof fakeGitHub>>["state"],
    ) => Promise<void>,
    fake: Omit<Parameters<typeof installAristotle>[1], "script"> = {},
    // Each list is kept for a minute, by its branch.
    base = "main",
  ) {
    const github = yield* Effect.acquireRelease(Effect.promise(fakeGitHub), (made) =>
      Effect.sync(made.close),
    );
    const home = yield* Effect.acquireRelease(
      Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-picking-"))),
      (made) => Effect.sync(() => NodeFS.rmSync(made, { recursive: true, force: true })),
    );
    const { config } = installAristotle(home, { script: [], ...fake });
    settingsWith({ repo: REPO }, {}, { aristotle: config, github: github.config });
    const values = {
      shared: {},
      entries: { example: { on: true, values: { repo: REPO, base } } },
    };
    yield* Effect.promise(() =>
      use(
        (from, search = "") =>
          LOOP.choices({ from, search, entry: "example", field: "prove_folders" }, values),
        github.state,
      ),
    );
  });

  it.live("offers the folders that hold code at the base, found by their names", () =>
    picking(async (ask, state) => {
      for (const path of ["src/net/tcp.c", "src/ring.h", "docs/a.md", "tools/x.py"]) {
        state.files.set(path, "x");
      }
      expect(await ask("folders")).toEqual({
        choices: [
          { value: ".", label: "The whole repository" },
          { value: "src", label: "src" },
          { value: "src/net", label: "src/net" },
        ],
        problem: null,
      });
      expect((await ask("folders", " NET")).choices.map(({ value }) => value)).toEqual(["src/net"]);
      // One list serves every letter typed.
      expect(state.calls.filter((call) => call.includes("/git/trees/"))).toHaveLength(1);
    }),
  );

  it.live("says a repository has no code only where GitHub lists all of it", () =>
    Effect.gen(function* () {
      const said = (base: string, cut: boolean) =>
        picking(
          async (ask, state) => {
            state.files.set("docs/a.md", "x");
            state.cutTree = cut;
            state.bases = [base];
            const { choices, problem } = await ask("folders");
            expect(choices).toEqual([]);
            expect(problem).toBe(
              cut
                ? "The repository is too large to list whole, and what was listed has no code."
                : `${REPO} has no C, C++, Rust or Verilog code on ${base}.`,
            );
          },
          {},
          base,
        );
      yield* said("whole", false);
      yield* said("part", true);
    }),
  );

  it.live("offers the login's projects by name, 50 at a time, and says there are more", () =>
    picking(
      async (ask) => {
        const all = await ask("linked");
        expect(all.choices).toHaveLength(50);
        expect(all.more).toBe(true);
        const found = await ask("linked", "proofs 59");
        expect(found.choices.map(({ value, label }) => [value, label])).toEqual([
          ["p59", "Proofs 59"],
        ]);
        expect(found.more).toBeUndefined();
      },
      {
        projects: Array.from({ length: 60 }, (_, at) => ({
          id: `p${at}`,
          name: `Proofs ${at}`,
          files: {},
        })),
      },
    ),
  );

  it.live("says in plain words when Aristotle doesn't list them", () =>
    picking(
      async (ask) => {
        expect(await ask("linked")).toEqual({
          choices: [],
          problem: "Aristotle didn't list its projects just now.",
        });
      },
      { looks: "limited" },
    ),
  );
});

describe("reviewers in the app", () => {
  type Slot = {
    readonly name: string;
    readonly model: { readonly instanceId: string; readonly model: string };
    readonly images?: boolean;
  };
  const owner = { label: "Laptop", sessionId: "session" };
  const slot = (name: string, model: string, images: boolean): Slot => ({
    name,
    model: { instanceId: "codex", model },
    images,
  });
  /** The loop's settings in the app over `store`, loaded from the file as it is. */
  const inApp = Effect.fn(function* (store = WorkflowSettings.memoryStore()) {
    const registry = yield* WorkflowSettings.makeRegistry(store);
    const load = Effect.suspend(() =>
      registry.accept("ticket.ts", [declare("loop", LOOP, registry.source)]),
    );
    yield* load;
    const service = registry.service({
      runsUnderWay: () => Effect.succeed(0),
      changed: () => Effect.void,
      verify: () => Effect.undefined,
    });
    const group = Effect.map(service.list, (list) => list.groups[0]!);
    const slots = Effect.map(
      group,
      (read) =>
        read.values.entries["example"]!.values["reviewers"] as unknown as ReadonlyArray<Slot>,
    );
    const save = Effect.fn(function* (reviewers: ReadonlyArray<Slot>) {
      const read = yield* group;
      const example = read.values.entries["example"]!;
      const values = { ...example.values, reviewers } as unknown as typeof example.values;
      return yield* service.save(
        {
          name: "loop",
          baseVersion: read.version,
          values: { ...read.values, entries: { example: { ...example, values } } },
        },
        owner,
      );
    });
    const project = Effect.suspend(() =>
      readProject(declare("loop", LOOP, registry.source).handle, "example"),
    );
    return { load, service, group, slots, save, project };
  });
  const words = (slots: ReadonlyArray<Slot>) =>
    slots.map((each) => `${each.name} ${each.model.model} ${String(each.images)}`);

  it.effect("are added, removed and changed there, and the next run has them by their places", () =>
    Effect.gen(function* () {
      settingsWith({});
      const app = yield* inApp();
      const [first, second] = yield* app.slots;
      expect([first!.images, second!.images]).toEqual([true, false]);

      yield* app.save([first!, second!, slot("r-new", "gpt-5.5", true)]);
      const more = yield* app.project;
      expect(more.reviewers.map((each) => [each.name, each.model.model])).toEqual([
        ["reviewer-1", "claude-sonnet-5-6"],
        ["reviewer-2", "gpt-5"],
        ["reviewer-3", "gpt-5.5"],
      ]);
      expect(more.pictures?.seeing).toEqual(["reviewer-1", "reviewer-3"]);

      yield* app.save([second!, slot("r-new", "gpt-5.5", true)]);
      const fewer = yield* app.project;
      expect(fewer.reviewers.map((each) => [each.name, each.model.model])).toEqual([
        ["reviewer-1", "gpt-5"],
        ["reviewer-2", "gpt-5.5"],
      ]);
      expect(fewer.pictures?.seeing).toEqual(["reviewer-2"]);

      // The removal undone: the first is back in its place.
      const removed = (yield* app.group).version;
      yield* app.service.undo({ name: "loop", baseVersion: removed, version: removed }, owner);
      expect((yield* app.slots).map((each) => each.name)).toEqual(["first", "second", "r-new"]);
    }),
  );

  it.effect("review in the order the app has them, one after another unless it says at once", () =>
    Effect.gen(function* () {
      settingsWith({});
      const store = WorkflowSettings.memoryStore();
      const { shared, entries } = declared().now();
      const { on, values } = entries["example"]!;
      // Saved before there was a choice.
      const { review_order: _, ...old } = values;
      yield* store.insert(
        "loop",
        0,
        { shared, entries: { example: { on, values: old } } },
        owner,
        null,
      );
      const app = yield* inApp(store);
      expect((yield* app.project).review_order).toBe("turns");
      const [first, second] = yield* app.slots;
      yield* app.save([second!, first!]);
      expect((yield* app.project).reviewers.map((each) => each.model.model)).toEqual([
        second!.model.model,
        first!.model.model,
      ]);
      const atOnce = savedAs((now) => ({ ...now, review_order: "together" }));
      expect((yield* readProject(atOnce, "example")).review_order).toBe("together");
    }),
  );

  it.effect("are never fewer than two, two on one model, or silent about pictures", () =>
    Effect.gen(function* () {
      settingsWith({});
      const app = yield* inApp();
      const [first, second] = yield* app.slots;
      const refused = (slots: ReadonlyArray<Slot>) =>
        Effect.map(Effect.flip(app.save(slots)), (error) => error.message);
      expect(yield* refused([first!])).toContain("Reviewers");
      expect(yield* refused([first!, { ...second!, model: first!.model }])).toContain(
        "Reviewers 1 and 2 are both on",
      );
      const { images: _, ...silent } = second!;
      expect(yield* refused([first!, silent])).toContain("whether it looks at pictures");
      expect((yield* app.group).version).toBe(1);
    }),
  );

  it.effect("saved before pictures were set here can be changed on a server without the file", () =>
    Effect.gen(function* () {
      settingsWith({});
      const store = WorkflowSettings.memoryStore();
      const { shared, entries } = declared().now();
      const { on, values } = entries["example"]!;
      const reviewers = [
        { name: "first", model: { instanceId: "codex", model: "gpt-5.4" } },
        { name: "second", model: { instanceId: "codex", model: "gpt-5" } },
      ];
      const old = { shared, entries: { example: { on, values: { ...values, reviewers } } } };
      yield* store.insert("loop", 0, old, owner, null);
      withoutFile();
      const app = yield* inApp(store);
      const shown = yield* app.slots;
      expect(words(shown)).toEqual(["first gpt-5.4 false", "second gpt-5 false"]);
      expect((yield* app.group).version).toBe(1);
      yield* app.save([shown[0]!, slot("second", "gpt-5.5", false)]);
      expect(words(yield* app.slots)).toEqual(["first gpt-5.4 false", "second gpt-5.5 false"]);
    }),
  );

  it.effect(
    "saved while the file said which there are are taken over once, on the app's models",
    () =>
      Effect.gen(function* () {
        settingsWith({});
        // As the version before this saved them: names and models only, the first's from the app.
        const store = WorkflowSettings.memoryStore();
        const imported = declared().now();
        const { images: _, ...third } = slot("third", "gpt-5.6", false);
        const saved = (model: string, ...more: ReadonlyArray<object>): WorkflowSettingsValues => {
          const entry = imported.entries["example"]!;
          const reviewers = (entry.values["reviewers"] as unknown as ReadonlyArray<Slot>).map(
            ({ images: _, ...each }, at) =>
              at === 0 ? { ...each, model: { instanceId: "codex", model } } : each,
          );
          const all = [...reviewers, ...more];
          const values = { ...entry.values, reviewers: all } as unknown as typeof entry.values;
          return { shared: imported.shared, entries: { example: { on: true, values } } };
        };
        yield* store.insert("loop", 0, saved("gpt-5.4"), { label: "projects.json" }, null);
        // The file got a third, so the next save has it too, though it changed only the first.
        yield* store.insert("loop", 1, saved("gpt-5.5", third), owner, null);
        const listed = example.projects.example["reviewers"] as ReadonlyArray<unknown>;
        settingsWith({
          reviewers: [...listed, third],
        });

        const app = yield* inApp(store);
        const taken = ["first gpt-5.5 true", "second gpt-5 false", "third gpt-5.6 false"];
        expect(words(yield* app.slots)).toEqual(taken);
        const group = yield* app.group;
        expect(group.version).toBe(3);
        expect(group.history[0]).toMatchObject({
          note: "Took over reviewers from the server's settings file",
        });

        // From here the file no longer says anything about them, whatever names it has.
        settingsWith({ reviewers: listed.map((_, at) => slot(`other-${at}`, `gpt-${at}`, true)) });
        yield* app.load;
        expect(words(yield* app.slots)).toEqual(taken);
        expect((yield* app.group).history[1]?.changes).toMatchObject([
          { field: "reviewers", after: [{ name: "first" }, { name: "second" }] },
        ]);

        // It may leave them out too.
        settingsWith({ reviewers: undefined, pictures: undefined });
        yield* app.load;
        expect(words(yield* app.slots)).toEqual(taken);
        const since = yield* app.group;
        expect(since.version).toBe(3);

        // Taking them over is no change to undo, though the file no longer says who looks at pictures.
        expect(since.history[0]?.changes).toEqual([]);
        const refusal = yield* Effect.flip(
          app.service.undo({ name: "loop", baseVersion: 3, version: 3 }, owner),
        );
        expect(refusal.message).toContain("nothing to undo");
        expect(words(yield* app.slots)).toEqual(taken);

        // A change from before the takeover still undoes, and takes nothing else with it.
        yield* app.service.undo({ name: "loop", baseVersion: 3, version: 2 }, owner);
        expect(words(yield* app.slots)).toEqual(["first gpt-5.4 true", ...taken.slice(1)]);
      }),
  );
});

describe("the dispatcher's earlier chats", () => {
  /** The chats offered to a dispatcher that made 200, and how many the page read for it. */
  const offered = async (more: Record<string, string>) => {
    settingsWith({});
    const asked: Array<string> = [];
    const made = Array.from({ length: 200 }, (_, at) => `t${at}`);
    const shown = await LOOP.outside(
      {
        shared: {},
        entries: { example: { on: true, values: { project: "p1", repo: "a/b", ...more } } },
      },
      {
        completed: async () => false,
        stored: async () => ({ last: "t199", made }),
        thread: async (id) => {
          asked.push(id);
          return { title: id, usedAt: `2026-01-01T00:00:00.${id.slice(1).padStart(3, "0")}Z` };
        },
      },
    );
    const chats = shown.entries["example"]?.choices?.["dispatcher_thread"] ?? [];
    return { chats: chats.map(({ value }) => value), read: asked.length };
  };

  it("are the 50 newest, without its current one", async () => {
    const { chats, read } = await offered({});
    expect(chats).toEqual(Array.from({ length: 50 }, (_, at) => `t${198 - at}`));
    expect(read).toBe(50);
  });

  it("keep the one picked now, however old it is, or its current one", async () => {
    const old = await offered({ dispatcher_thread: "t3" });
    expect(old.chats).toHaveLength(51);
    expect(old.chats.at(-1)).toBe("t3");
    const current = await offered({ dispatcher_thread: "t199" });
    expect(current.chats[0]).toBe("t199");
  });
});
