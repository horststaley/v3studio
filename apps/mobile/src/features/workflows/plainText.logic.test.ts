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

it("drops a heading's marks, and keeps number signs in code and in words", () => {
  expect(plain("Before\n## Design\r\n\n   ### The `map`\n#")).toBe("Before\nDesign\r\n\nThe map\n");
  expect(plain("```sh\n# install\n```\n# Next")).toBe("# install\nNext");
  const written = "#7 waters #beds\n####### Seven\nC# and # alone";
  expect(plain(written)).toBe(written);
});
