import { describe, expect, it } from "vite-plus/test";

import { webhookAddress } from "./webhookAddress.ts";

describe("webhookAddress", () => {
  it("is not copyable and says where to call the path when no base URL exists", () => {
    const result = webhookAddress({ path: "/hooks/abc", url: null, hasSecret: true }, null);
    expect(result.address).toBe("/hooks/abc");
    expect(result.copyable).toBe(false);
    expect(result.note).toBe("Call this path at this environment's address.");
  });
});
