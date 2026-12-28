import type { WorkflowSettingsGroup } from "@t3tools/contracts/workflowSettings";
import { describe, expect, it } from "vite-plus/test";

import { applied, busyOf, settled } from "./settingsDraft";

const group = (version: number, rounds: number): WorkflowSettingsGroup => ({
  declaration: {
    name: "loop",
    title: "Loop",
    shared: [],
    fields: [{ key: "rounds", kind: "number", title: "Rounds", optional: false, confirm: false }],
  },
  version,
  values: { shared: {}, entries: { app: { on: true, values: { rounds } } } },
  history: [],
  runsUnderWay: 0,
});

describe("a settings form on the phone", () => {
  it("keeps its edits while the server has the values it started from", () => {
    const fresh = settled(undefined, group(2, 3));
    expect(fresh).toMatchObject({ made: null, entry: null, more: null, saving: false });
    expect(fresh.problems).toEqual([]);
    const edited = {
      ...fresh,
      values: { shared: {}, entries: { app: { on: true, values: { rounds: 5 } } } },
      saving: true,
    };
    expect(settled(edited, group(2, 3))).toBe(edited);
  });

  it("starts again from a new version or new values, keeping the entry shown and More open", () => {
    const before = { ...settled(undefined, group(2, 3)), entry: "app", more: true, made: 3 };
    const next = settled(before, group(3, 4));
    expect(next.values.entries.app?.values.rounds).toBe(4);
    expect(next).toMatchObject({ entry: "app", more: true, made: null, saving: false });
    expect(next.problems).toEqual([]);
    expect(settled(before, group(2, 9)).values.entries.app?.values.rounds).toBe(9);
  });

  it("still waits for a save when the workflow's files load again before its answer", () => {
    const saving = { ...settled(undefined, group(2, 3)), saving: true };
    const reloaded = settled(saving, group(2, 9));
    expect(busyOf(reloaded, group(2, 9))).toBe(true);
    // And after it, until the version it made is listed.
    const answered = { ...saving, saving: false, made: 3 };
    expect(busyOf(settled(answered, group(2, 9)), group(2, 9))).toBe(true);
    expect(busyOf(settled(answered, group(3, 9)), group(3, 9))).toBe(false);
  });

  it("makes its edits again on the version one text's own save made", () => {
    const at = (rounds: number) => ({
      shared: {},
      entries: { app: { on: true, values: { rounds } } },
    });
    const before = {
      ...settled(undefined, group(2, 3)),
      carried: { version: 3, saved: at(3), draft: at(5) },
    };
    expect(settled(before, group(3, 3)).values).toEqual(at(5));
    expect(settled(before, group(4, 3)).values).toEqual(at(3));
  });

  it("keeps its edits when a text's own save fails late, after another device's version", () => {
    const at = (rounds: number) => ({
      shared: {},
      entries: { app: { on: true, values: { rounds } } },
    });
    const saving = {
      ...settled(undefined, group(2, 3)),
      values: at(5),
      saving: true,
      carried: { version: 3, saved: at(3), draft: at(5) },
    };
    const failed = { ...saving, saving: false };
    expect(settled(failed, group(3, 3)).values).toEqual(at(5));

    const edited = applied(failed, group(2, 3), (draft) => ({ ...draft, values: at(7) }));
    expect(edited.carried).toBeNull();
  });
});
