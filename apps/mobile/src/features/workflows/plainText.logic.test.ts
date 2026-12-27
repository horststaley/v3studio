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

it("drops a heading's marks and keeps its words on their own line", () => {
  expect(plain("Before\n## Design\n1. Water **dry** beds\n\n   ### The `map`\nAfter")).toBe(
    "Before\nDesign\n1. Water dry beds\n\nThe map\nAfter",
  );
  expect(plain("# One\r\n###### Six\r\n##\r\nEnd")).toBe("One\r\nSix\r\n\r\nEnd");
});

it("keeps number signs that mark no heading", () => {
  const written =
    "#7 waters #beds\n####### Seven\n    # indented code\nC# and # alone\n#\u00a0joined";
  expect(plain(written)).toBe(written);
});

it("keeps number signs in a code block", () => {
  expect(plain("```sh\n# install\n```\n# Next")).toBe("# install\nNext");
  expect(plain("1. Run:\n   ```sh\n   # install\n   ```\n# Next")).toBe(
    "1. Run:\n   # install\nNext",
  );
  expect(plain("~~~\n# a\n```\n~~~\n# Next")).toBe("# a\n```\nNext");
  expect(plain("```\n```\n# Next")).toBe("Next");
  expect(plain("Cut short:\n```sh\n# install")).toBe("Cut short:\n# install");
});

it("sees a code block and a heading in a list item", () => {
  expect(plain("- ```sh\n  # install\n  ```\nDone")).toBe("-\n  # install\nDone");
  expect(plain("10. Run:\n\n    ```sh\n    # install\n    ```\n# Next")).toBe(
    "10. Run:\n\n    # install\nNext",
  );
  expect(plain("- # Water\n- #7")).toBe("- Water\n- #7");
});

it("takes a fence indented as code for code, not for a fence", () => {
  expect(plain("```\n    ```\n# a **b**\n```\n# Next")).toBe("    ```\n# a **b**\nNext");
  const indented = "    ~~~\n    # install\n    ~~~";
  expect(plain(indented)).toBe(indented);
});

it("sees a tilde fence whose first line has backticks", () => {
  expect(plain("~~~ `sh`\n# a **b**\n~~~\n# Next")).toBe("# a **b**\nNext");
});

it("knows where a list item's words start, and where the item ends", () => {
  const code = "* * *\n    # after a divider\n\n-     Run:\n      # after five spaces";
  expect(plain(code)).toBe(code);
  expect(plain("- Run\nit all:\n\n    ```sh\n    # a\n    ```\n\n    # Next")).toBe(
    "- Run\nit all:\n\n    # a\n\nNext",
  );
  expect(plain("1. a\n  # Next\n    # code")).toBe("1. a\nNext\n    # code");
  expect(plain("- # Water\nText\n\n    # code")).toBe("- Water\nText\n\n    # code");
});
