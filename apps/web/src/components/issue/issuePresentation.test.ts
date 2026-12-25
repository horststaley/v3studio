import { describe, expect, it } from "vite-plus/test";

import { linkedPullRequestHost } from "./issuePresentation";

describe("linkedPullRequestHost", () => {
  it("keeps a git host's own host and reads a standalone tracker's from the address", () => {
    const url = "https://github.com/acme/archimedes/pull/3";
    expect(linkedPullRequestHost("github", "github.com", url)).toBe("github.com");
    expect(linkedPullRequestHost("v3studio", "v3studio", url)).toBe("github.com");
    expect(
      linkedPullRequestHost("linear", "linear.app", "https://GHE.acme.test:8443/a/b/pull/1"),
    ).toBe("ghe.acme.test:8443");
    expect(linkedPullRequestHost("v3studio", "v3studio", "acme/archimedes#3")).toBeUndefined();
  });
});
