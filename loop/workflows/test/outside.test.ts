import { describe, expect, it } from "@effect/vitest";
import type { WorkflowSettingsValues } from "@t3tools/contracts";

import { wardenView } from "../lib/outside.ts";
import type { Machine } from "../lib/projects.ts";
import type { WardenSettings } from "../lib/warden.ts";

const values: WorkflowSettingsValues = {
  shared: {},
  entries: {
    app: { on: true, values: { project: "p1", repo: "Owner/App", base: "main" } },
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
      reviewers: [
        { name: "kimi", model: { instanceId: "x", model: "k" } },
        { name: "glm", model: { instanceId: "x", model: "g" } },
      ],
      checkout: "/code/app",
      worktrees: "/worktrees/app",
    },
  },
} as unknown as Machine;

const settings: WardenSettings = {
  daily_floors: { p1: 20_000_000 },
  builders_change_ci: ["p1"],
  gate: {
    reviewers: ["glm", "kimi"],
    repos: { "owner/app": { required_checks: ["ci"] } },
    confirmed_sessions: 2,
  },
  policies: ["loop.json"],
};

const view = (warden: Parameters<typeof wardenView>[0]["warden"], given?: { machine?: Machine }) =>
  wardenView({
    values,
    machine: given === undefined ? machine : given.machine,
    from: "projects.json",
    warden,
    exists: (path) => path !== "/worktrees/app",
  });

const done = (shown: ReturnType<typeof wardenView>, entry: string) =>
  shown.entries[entry]?.checklist.map((item) => item.done);

describe("what the settings page shows as set at the warden", () => {
  it("shows the warden's settings and each project's checklist", () => {
    const shown = view({ settings });
    expect(shown.problem).toBeNull();
    expect(shown.shared).toEqual([
      { label: "Reviewers the gate requires", value: "glm, kimi" },
      { label: "Your confirmed devices", value: "2" },
      { label: "Policy files", value: "loop.json" },
    ]);
    expect(shown.entries["app"]?.items).toEqual([
      { label: "Daily spending limit", value: "$20.00" },
      { label: "Required checks", value: "ci" },
      { label: "Builders may change CI files", value: "Yes" },
    ]);
    expect(shown.entries["web"]?.items.map((item) => item.value)).toEqual([
      "None set",
      "Not gated",
      "No",
    ]);
    // Gated, limited, listed, its reviewers match, a worktree folder missing, and two only GitHub
    // and the proxy can show.
    expect(done(shown, "app")).toEqual([true, true, true, true, false, null, null]);
    // Not in the file, so there's nothing yet to match its reviewers or folders against.
    expect(done(shown, "web")).toEqual([false, false, false, null, null, null]);
  });

  it("says when the reviewers in the file aren't the ones the gate requires", () => {
    const shown = view({
      settings: { ...settings, gate: { ...settings.gate!, reviewers: ["glm", "kimi", "qwen"] } },
    });
    expect(shown.entries["app"]?.checklist[3]).toMatchObject({
      label: "Its reviewers there are the ones the gate requires",
      done: false,
    });
  });

  it("leaves the warden's parts unknown when it can't be read, saying why", () => {
    const old = view({ settings: null });
    expect(old.problem).toContain("doesn't show its settings yet");
    expect(old.shared).toEqual([]);
    expect(old.entries["app"]?.items).toEqual([]);
    // Without the gate there are no reviewers to match; the file's parts still show.
    expect(done(old, "app")).toEqual([null, null, true, false, null, null]);

    const down = view({ problem: "connect ENOENT" });
    expect(down.problem).toBe("The warden couldn't be read: connect ENOENT");

    const noFile = view({ settings: null }, {});
    expect(noFile.problem).toBe(
      "projects.json is not on the server, so the warden's address isn't known.",
    );
    expect(done(noFile, "app")).toEqual([null, null, null, null, null, null]);
  });
});
