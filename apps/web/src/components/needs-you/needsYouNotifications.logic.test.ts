import { describe, expect, it } from "vite-plus/test";

import { takeUnannounced } from "./needsYouNotifications.logic";

describe("takeUnannounced", () => {
  it("announces each open question once", () => {
    const first = takeUnannounced([], ["a", "b"]);
    expect(first.fresh).toEqual(["a", "b"]);
    const second = takeUnannounced(first.remembered, ["a", "b", "c"]);
    expect(second.fresh).toEqual(["c"]);
    expect(second.remembered).toEqual(["a", "b", "c"]);
  });

  it("keeps the remembered list when nothing is new", () => {
    const announced = ["a", "b"];
    const result = takeUnannounced(announced, ["b"]);
    expect(result.fresh).toEqual([]);
    expect(result.remembered).toBe(announced);
  });

  it("remembers a question that closed, so it is not announced again", () => {
    const { remembered } = takeUnannounced(["a"], []);
    expect(takeUnannounced(remembered, ["a"]).fresh).toEqual([]);
  });

  it("forgets the oldest first past the limit", () => {
    const result = takeUnannounced(["a", "b", "c"], ["d", "d"], 3);
    expect(result.fresh).toEqual(["d"]);
    expect(result.remembered).toEqual(["b", "c", "d"]);
  });
});
