import { describe, expect, it } from "vite-plus/test";

import { plainLine, truncate } from "./String.ts";

describe("truncate", () => {
  it("cuts by Unicode code point so emoji stay whole", () => {
    expect(truncate("👍👍👍", 5)).toBe("👍👍👍");
    expect(truncate("👍👍👍👍", 3)).toBe("👍👍👍...");
  });

  it("drops whitespace at the cut before the ellipsis", () => {
    expect(truncate("hello world", 6)).toBe("hello...");
  });
});

describe("plainLine", () => {
  it("keeps text from elsewhere to one line, without marks that turn or hide it", () => {
    expect(plainLine("Opus\r\nbuilt\tit", 80)).toBe("Opus built it");
    expect(plainLine("a\u202egnp.exe\u2066b\u2069\u200f", 80)).toBe("a gnp.exe b");
    expect(plainLine("line\u2028two\u0000three", 80)).toBe("line two three");
    expect(plainLine("  \n ", 80)).toBe("");
  });

  it("cuts long text short with an ellipsis, keeping emoji whole", () => {
    expect(plainLine("Kimi approved it", 8)).toBe("Kimi ap…");
    expect(plainLine("Kimi approved it", 6)).toBe("Kimi…");
    expect(plainLine("👍👍👍👍", 3)).toBe("👍👍…");
    expect(plainLine("short", 8)).toBe("short");
  });
});
