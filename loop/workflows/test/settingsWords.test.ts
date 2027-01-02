// What a person reads on the loop's settings page names no part of the loop's own machinery.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import type {
  WorkflowSettingsOutside,
  WorkflowSettingsValues,
} from "@t3tools/contracts/workflowSettings";
import { afterEach } from "vite-plus/test";

import "./globals.ts";
import { type WardenRead, wardenView } from "../lib/outside.ts";
import { LOOP, type Machine } from "../lib/projects.ts";
import type { WardenSettings } from "../lib/warden.ts";

const BANNED = /\b(warden|gates?|gated|sweeps?|prox(y|ies)|nowhere)\b|projects\.json|\{\{/i;
/** Every text of `texts` that holds one of the words, each with where it is. */
const wrong = (texts: ReadonlyArray<readonly [string, string | undefined | null]>) =>
  texts.filter(([, text]) => typeof text === "string" && BANNED.test(text));

const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-words-"));
afterEach(() => {
  delete process.env["LOOP_PROJECTS"];
});

const model = (name: string) => ({ instanceId: "x", model: name });
const values: WorkflowSettingsValues = {
  shared: {},
  entries: {
    garden: {
      on: true,
      values: {
        project: "p1",
        repo: "demo/garden",
        base: "main",
        reviewers: [{ name: "a", model: model("k"), images: true }],
      },
    },
    // Nothing picked yet.
    kitchen: { on: false, values: {} },
  },
};
const machine = {
  projects: { garden: { briefs: "/briefs", experiments: ["compost-trial"] } },
} as unknown as Machine;
const settings: WardenSettings = {
  daily_floors: { p1: 20_000_000 },
  builders_change_ci: null,
  gate: {
    reviewers: 2,
    repos: { "demo/garden": { required_checks: ["test"] } },
    confirmed_sessions: 1,
  },
  policies: [],
};

describe("the words of the loop's settings page", () => {
  it("finds the words it is there to keep out", () => {
    const found = wrong([
      ["a", "Set at the warden"],
      ["b", "The Gate merges"],
      ["c", "Sweep"],
      ["d", "none moves it nowhere"],
      ["e", "in projects.json"],
      ["f", "Work on {{repo}}"],
      ["g", "The egress proxy"],
      ["h", "An investigation of the delegate"],
    ]);
    expect(found.map(([at]) => at)).toEqual(["a", "b", "c", "d", "e", "f", "g"]);
  });

  it("are plain in every title, help text, heading and choice", () => {
    const texts = Object.entries({ ...LOOP.shared, ...LOOP.fields }).flatMap(([key, field]) => {
      const given: Parameters<typeof T3.settings>[1]["fields"] = { [key]: field };
      const { title, help, pickHelp, group, empty, options, blanks } = given[key]!;
      return [
        [key, title] as const,
        [key, help] as const,
        [key, pickHelp] as const,
        [key, group] as const,
        [key, empty] as const,
        ...(options ?? []).map(
          (option) => [key, typeof option === "string" ? option : option.label] as const,
        ),
        ...(blanks ?? []).map((blank) => [`${key} ${blank.name}`, blank.becomes] as const),
      ];
    });
    expect(texts.length).toBeGreaterThan(100);
    expect(wrong([...texts, ["title", LOOP.title], ["description", LOOP.description]])).toEqual([]);
  });

  it("are plain in what is set on the server and what a project still needs, errors included", () => {
    const { gate } = settings;
    const answers: ReadonlyArray<WardenRead> = [
      { settings },
      { settings: { ...settings, gate: { ...gate!, reviewers: ["glm"] } } },
      { settings: { ...settings, gate: null, daily_floors: null } },
      { settings: null },
      { problem: "the warden: connect ENOENT /run/loop-warden/sock" },
      { problem: "the warden: connect EACCES /run/loop-warden/sock" },
      { problem: "the warden didn't answer within 5 seconds" },
      { problem: "the warden's answer is too long" },
    ];
    const read = (view: WorkflowSettingsOutside) => [
      ["title", view.title] as const,
      ["change", view.change] as const,
      ["guide", view.guide?.title] as const,
      ["problem", view.problem] as const,
      ...[view.shared, ...Object.values(view.entries).map((entry) => entry.items)]
        .flat()
        .flatMap((item) => [["label", item.label] as const, ["value", item.value] as const]),
      ...Object.values(view.entries)
        .flatMap((entry) => entry.checklist)
        .flatMap((item) => [["label", item.label] as const, ["how", item.how] as const]),
    ];
    const texts = answers.flatMap((warden) =>
      [machine, undefined].flatMap((given) =>
        read(wardenView({ values, machine: given, warden, exists: () => false })),
      ),
    );
    expect(wrong(texts)).toEqual([]);
    // Nor a path, which says nothing to the person reading it.
    expect(texts.filter(([, text]) => /\/run|sock|ENOENT|EACCES/.test(text ?? ""))).toEqual([]);
  });

  it("are plain in where the history says the first settings came from", () => {
    const file = NodePath.join(folder, "projects.json");
    NodeFS.copyFileSync(NodePath.join(import.meta.dirname, "..", "projects.example.json"), file);
    process.env["LOOP_PROJECTS"] = file;
    expect(LOOP.seed()?.from).toBe("the server's settings file");
    expect(wrong([["from", LOOP.seed()?.from]])).toEqual([]);
  });

  it("are plain in what a save is refused for", () => {
    const file = NodePath.join(folder, "projects.json");
    const example = NodePath.join(import.meta.dirname, "..", "projects.example.json");
    NodeFS.writeFileSync(
      file,
      JSON.stringify({ ...JSON.parse(NodeFS.readFileSync(example, "utf8")), aristotle: undefined }),
    );
    process.env["LOOP_PROJECTS"] = file;
    const bad = {
      project: "p1",
      repo: "Demo/Garden",
      base: "main",
      started: "Done",
      done: "Done",
      prove: "night",
      dispatcher: true,
      reviewers: [
        { name: "two words", model: model("k") },
        { name: "b", model: model("k") },
      ],
      dispatcher_sites: "https://example.com/a",
      dispatcher_sites_refused: "https://example.com/a",
      dispatcher_ssh_sites: "github.com",
      dispatcher_digest_times: "8.30",
      dispatcher_weekly_time: "soon",
      dispatcher_zone: "Paris time",
      brief_weekly: "a".repeat(20_001),
    };
    const found = LOOP.check(
      {
        shared: {},
        entries: {
          garden: { on: true, values: bad },
          web: { on: true, values: bad },
          kitchen: { on: true, values: { ...bad, repo: "garden" } },
        },
      },
      ({ model: name }) => name,
    ).map((problem) =>
      typeof problem === "string"
        ? (["all", problem] as const)
        : (["field" in problem ? problem.field : "entry", problem.message] as const),
    );
    expect(new Set(found.map(([field]) => field)).size).toBeGreaterThan(10);
    expect(wrong(found)).toEqual([]);
    expect(found.filter(([, text]) => text.includes(folder))).toEqual([]);
  });
});
