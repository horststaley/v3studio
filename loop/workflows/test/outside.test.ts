import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import type { WorkflowSettingsValues } from "@t3tools/contracts/workflowSettings";

import "./globals.ts";
import { mergedHere, wardenView } from "../lib/outside.ts";
import type { Machine } from "../lib/projects.ts";
import type { WardenSettings } from "../lib/warden.ts";

const values: WorkflowSettingsValues = {
  shared: {},
  entries: {
    app: {
      on: true,
      values: {
        project: "p1",
        repo: "Owner/App",
        base: "main",
        reviewers: [
          { name: "a", model: { instanceId: "x", model: "k" }, images: true },
          { name: "b", model: { instanceId: "x", model: "g" }, images: false },
        ],
      },
    },
    web: { on: false, values: { project: "p2", repo: "owner/web", base: "dev" } },
  },
};

const machine = {
  warden: { path: "/run/loop-warden/sock" },
  github: {
    api: "https://api.github.com",
    app: { client_id: "c", private_key: "/k.pem", installation: 1 },
    gate_app: "loop-gate[bot]",
  },
  projects: {
    app: {
      briefs: "/briefs/app",
      checkout: "/code/app",
      worktrees: "/worktrees/app",
    },
  },
} as unknown as Machine;

const settings: WardenSettings = {
  daily_floors: { p1: 20_000_000 },
  builders_change_ci: ["p1"],
  gate: {
    reviewers: 2,
    repos: { "owner/app": { required_checks: ["ci"] } },
    confirmed_sessions: 2,
  },
  policies: ["loop.json"],
};

const view = (
  warden: Parameters<typeof wardenView>[0]["warden"],
  given?: { machine?: Machine | undefined; records?: Parameters<typeof wardenView>[0]["records"] },
) =>
  wardenView({
    values,
    machine: given !== undefined && "machine" in given ? given.machine : machine,
    warden,
    exists: (path) => path !== "/worktrees/app",
    ...(given?.records === undefined ? {} : { records: given.records }),
  });

/** What an entry's page asks for: `false` is known to be missing, null can't be told from here. */
const asked = (shown: ReturnType<typeof wardenView>, entry: string) =>
  shown.entries[entry]?.checklist.map((item) => [item.label, item.done]);

const RULE = ["GitHub lets only approved changes into main", null];
const REACH = ["Its agents can reach owner/app", null];

describe("what the settings page shows as set on the server", () => {
  it("shows the values there and only what each project still needs", () => {
    const shown = view({ settings });
    expect(shown.problem).toBeNull();
    expect(shown.shared).toEqual([
      { label: "Fewest reviewers to merge", value: "2" },
      { label: "Your devices that can confirm", value: "2" },
      { label: "Rule files", value: "loop.json" },
    ]);
    expect(shown.entries["app"]?.items).toEqual([
      { label: "Daily spending limit", value: "$20.00" },
      { label: "Checks that must pass", value: "ci" },
      { label: "The builder may change the checks", value: "Yes" },
    ]);
    expect(shown.entries["web"]?.items.map((item) => item.value)).toEqual([
      "None set",
      "Merging isn't set up",
      "No",
    ]);
    // Merging, the limit, the list and the reviewers are there, so none of them is asked for.
    expect(asked(shown, "app")).toEqual([["Its folders are on the server", false], RULE, REACH]);
    // No reviewers yet, and not on the list, so there are no folders to look for.
    expect(asked(shown, "web")).toEqual([
      ["Merging is set up for owner/web", false],
      ["It has a daily spending limit", false],
      ["The server has this project on its list", false],
      ["It has enough reviewers: at least 2 must approve", false],
      ["Its folders are on the server", null],
      ["GitHub lets only approved changes into dev", null],
      ["Its agents can reach owner/web", null],
    ]);
  });

  it("asks for nothing once a project merged a ticket, but for what is known to be missing", () => {
    const records = { app: { merged: true, chats: [] } };
    const whole = { ...settings, daily_floors: { p1: 1 } };
    const there = wardenView({
      values,
      machine,
      warden: { settings: whole },
      exists: () => true,
      records,
    });
    expect(asked(there, "app")).toEqual([]);
    // Its spending limit was taken out since: that still stops it.
    const gone = view({ settings: { ...settings, daily_floors: {} } }, { records });
    expect(asked(gone, "app")).toEqual([
      ["It has a daily spending limit", false],
      ["Its folders are on the server", false],
    ]);
    expect(gone.entries["app"]?.items[0]).toEqual({
      label: "Daily spending limit",
      value: "None set",
    });
  });

  it("takes a merge as proof only for the project, repository and branch it went to", () => {
    const fields = { project: "p1", repo: "owner/app", base: "main" };
    const run = (projectId: string, pr: string, base?: string) => ({
      input: { project: "app", issue: { projectId, scope: "APP", key: "1" } },
      result: { pr, merged: true, ...(base === undefined ? {} : { base }) },
    });
    expect(mergedHere(run("p1", "owner/app#3", "main"), fields)).toBe(true);
    // One from before the branch was kept.
    expect(mergedHere(run("p1", "owner/app#3"), fields)).toBe(true);
    // The entry had another project, repository or branch then.
    expect(mergedHere(run("p2", "owner/app#3", "main"), fields)).toBe(false);
    expect(mergedHere(run("p1", "owner/app-old#3", "main"), fields)).toBe(false);
    expect(mergedHere(run("p1", "owner/app#3", "dev"), fields)).toBe(false);
    expect(mergedHere({ input: undefined, result: undefined }, fields)).toBe(false);
  });

  it("offers a dispatcher's earlier chats and names the experiments it may start, if any", () => {
    const chats = [{ value: "t1", label: "app's dispatcher", usedAt: "2026-05-01T08:00:00.000Z" }];
    const listed = {
      ...machine,
      projects: { app: { ...machine.projects["app"], experiments: ["compost-trial"] } },
    } as unknown as Machine;
    const shown = view(
      { settings },
      { machine: listed, records: { app: { merged: false, chats } } },
    );
    expect(shown.entries["app"]?.choices).toEqual({ dispatcher_thread: chats });
    expect(shown.entries["app"]?.items.at(-1)).toEqual({
      label: "Experiments it may start",
      value: "compost-trial",
    });
    expect(shown.entries["web"]?.choices).toBeUndefined();
    expect(shown.entries["web"]?.items).toHaveLength(3);
  });

  it("gives the switch for the server's updates only to the project it is updated from", () => {
    const shown = wardenView({
      values,
      machine,
      warden: { settings },
      exists: () => true,
      updates: ({ repo, base }) => repo === "owner/app" && base === "main",
    });
    expect(shown.entries["app"]?.some).toEqual(["dispatcher_server_updates"]);
    expect(shown.entries["web"]?.some).toBeUndefined();
  });

  it("says when a project has fewer reviewers than must approve", () => {
    const shown = view({ settings: { ...settings, gate: { ...settings.gate!, reviewers: 3 } } });
    expect(asked(shown, "app")).toContainEqual([
      "It has enough reviewers: at least 3 must approve",
      false,
    ]);
  });

  it("says when the server is from before the reviewers were set here", () => {
    const shown = view({
      settings: { ...settings, gate: { ...settings.gate!, reviewers: ["glm", "kimi"] } },
    });
    expect(shown.shared[0]?.value).toBe("Update needed on the server");
    expect(asked(shown, "app")).toContainEqual(["The server accepts these reviewers", false]);
  });

  it("says that the spending limit couldn't be read, and why, without a path", () => {
    const why = (warden: Parameters<typeof wardenView>[0]["warden"]) => {
      const shown = view(warden);
      expect(shown.shared).toEqual([]);
      // The sentence says it, so no line says it again.
      expect(shown.entries["app"]?.items).toEqual([]);
      // The list on the server still says what it can.
      expect(asked(shown, "app")).toEqual([
        ["Merging is set up for owner/app", null],
        ["It has a daily spending limit", null],
        ["Its folders are on the server", false],
        RULE,
        REACH,
      ]);
      return shown.problem;
    };
    const what = "The daily spending limit and what else is set on the server couldn't be read";
    expect(why({ settings: null })).toBe(
      `${what}: the service there that keeps it is too old to show it. Update it to see it here.`,
    );
    expect(why({ problem: "the warden: connect ENOENT /run/loop-warden/sock" })).toBe(
      `${what}: the service there that keeps it isn't running.`,
    );
    expect(why({ problem: "the warden didn't answer within 5 seconds" })).toBe(
      `${what}: the service there that keeps it didn't answer in time.`,
    );
    const noList = view({ settings: null }, { machine: undefined });
    expect(noList.problem).toBe(`${what}: the server has no list of the loop's projects yet.`);
    expect(noList.entries["app"]?.items).toEqual([]);
  });

  it("still shows an unreadable limit once the project merged a ticket", () => {
    const shown = view(
      { problem: "connect ENOENT" },
      { records: { app: { merged: true, chats: [] } } },
    );
    expect(asked(shown, "app")).toEqual([["Its folders are on the server", false]]);
    expect(shown.problem).toContain("The daily spending limit");
  });

  it("links the part of the guide that has the steps", () => {
    const { guide } = view({ settings });
    const [page, part] = guide!.url.split("#");
    expect(page).toMatch(/\/loop\/workflows\/README\.md$/);
    const text = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "../README.md"), "utf8");
    expect(text).toContain(`### ${guide!.title}\n`);
    expect(part).toBe(guide!.title.toLowerCase().replaceAll(" ", "-"));
  });
});
