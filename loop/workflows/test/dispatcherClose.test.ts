import { describe, expect, it } from "vite-plus/test";

import "./globals.ts";
import { closedState } from "../lib/dispatcherClose.ts";

const closed = (name: string, closeReason?: string) => ({ category: "closed", name, closeReason });
const TODO = { category: "open", name: "Cancelled" };

describe("the state a closed ticket moves to", () => {
  it.each([
    ["Linear's", [closed("Duplicate", "canceled"), closed("Canceled", "canceled")], "Canceled"],
    [
      "a team's own word for it",
      [
        closed("Done", "completed"),
        closed("Duplicate", "canceled"),
        closed("Won't do", "canceled"),
      ],
      "Won't do",
    ],
    [
      "GitHub's",
      [closed("Duplicate", "duplicate"), closed("Not planned", "not-planned")],
      "Not planned",
    ],
    ["Azure DevOps's", [closed("Resolved"), closed("Closed"), closed("Removed")], "Removed"],
    ["a tracker's that gives no reason", [closed("Cancelled")], "Cancelled"],
    ["none", [closed("Done", "completed"), closed("Duplicate", "canceled")], undefined],
  ])("is, when it won't be done, %s", (_, states, state) => {
    expect(closedState([TODO, ...states], "Cancelled", "Done")).toBe(state);
  });

  it("is the settings' own when it is done, and only a closed one", () => {
    expect(closedState([closed("Shipped"), closed("Done")], "Done", "Done")).toBe("Done");
    expect(closedState([{ category: "open", name: "Done" }], "Done", "Done")).toBeUndefined();
  });
});
