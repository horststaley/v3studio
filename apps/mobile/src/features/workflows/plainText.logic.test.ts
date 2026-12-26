import { expect, it } from "vite-plus/test";

import { plain } from "./plainText.logic";

it("drops the marks of emphasis and code", () => {
  expect(plain("Reads **the** `map` and __all__ of it")).toBe("Reads the map and all of it");
});

it("keeps what stands in a code block or in inline code as it is", () => {
  const written = "Fix `__init__` in **main.py**\n\n```\n**x**\n```";
  expect(
    plain(`To prove, in \`src/__a__.c\`:\n\`\`\`\`\n${written}\n\`\`\`\`\n\nThen **go**`),
  ).toBe(`To prove, in src/__a__.c:\n${written}\n\nThen go`);
  expect(plain("```cedar\npermit (principal);\n```")).toBe("permit (principal);");
  expect(plain("Use ``a`**b`` and `c``d`, **not** `e")).toBe("Use a`**b and c``d, not e");
  expect(plain("```\n**x**\n````\nThen **go**")).toBe("**x**\nThen go");
});
