import { describe, expect, it } from "vite-plus/test";

import { ENRICHED_INLINE_FILE_LINK_REGEX } from "./enrichedLinkPresentation";
import {
  hrefsStillInMarkdown,
  markdownWithHeldBackVideoText,
  markdownForNativeRendering,
} from "./markdownDocument";

const render = (markdown: string) =>
  markdownForNativeRendering(markdown, ENRICHED_INLINE_FILE_LINK_REGEX);

describe("bare URLs next to CJK text", () => {
  it.each([
    [
      "参考链接：https://github.com/pingdotgg/t3code",
      "参考链接：<https://github.com/pingdotgg/t3code>",
    ],
    [
      "详见 https://github.com/pingdotgg/t3code，这里有说明",
      "详见 <https://github.com/pingdotgg/t3code>，这里有说明",
    ],
  ])("are wrapped for the native renderer: %s", (markdown, expected) => {
    expect(render(markdown)).toBe(expected);
  });

  it.each(["Control: see https://github.com/pingdotgg/t3code here", "参考：<https://example.com>"])(
    "are left alone when md4c already decides them: %s",
    (markdown) => {
      expect(render(markdown)).toBe(markdown);
    },
  );
});

describe("hrefsStillInMarkdown", () => {
  it("finds destinations written with entities or backslash escapes, and drops ones that left", () => {
    const markdown =
      "![a](https://t.example/a?x=1&amp;y=2) ![b](https://t.example/b\\_c.png) ![d](https://t.example/d.png) ![e](https:&sol;&sol;t.example/e.png)";
    expect(
      hrefsStillInMarkdown(markdown, [
        "https://t.example/a?x=1&y=2",
        "https://t.example/b_c.png",
        "https://t.example/d.png",
        "https://t.example/e.png",
        "https://t.example/gone.png",
      ]),
    ).toEqual([
      "https://t.example/a?x=1&y=2",
      "https://t.example/b_c.png",
      "https://t.example/d.png",
      "https://t.example/e.png",
    ]);
  });
});

describe("markdownWithHeldBackVideoText", () => {
  const mayLoad = (href: string) => !href.startsWith("https://tracker.example/");
  const native = (markdown: string) =>
    markdownWithHeldBackVideoText(
      markdownForNativeRendering(markdown, ENRICHED_INLINE_FILE_LINK_REGEX),
      mayLoad,
    );

  it("leaves no well-formed video tag for the native parser", () => {
    expect(native('<video src="https://tracker.example/a.mp4"></video>\n\ntext')).not.toContain(
      "<video",
    );
  });

  it("escapes a malformed held-back tag wherever it sits, so it stays text", () => {
    expect(native('<video src="https://tracker.example/a.mp4\n\ntext')).toBe(
      '\\<video src="https://tracker.example/a.mp4\n\ntext',
    );
    expect(native('- Watch this:\n  <video src="https://tracker.example/b.mp4')).toContain(
      '\\<video src="https://tracker.example/b.mp4',
    );
    expect(
      native('<video src="https://allowed.example/a.mp4" src="https://tracker.example/b.mp4'),
    ).toMatch(/^\\<video/);
    for (const markdown of [
      '<video src="https://&#116;racker.example/c.mp4>',
      '- item <video src="https://&#x74;racker.example/d.mp4>',
      '<video src="https:&sol;&sol;allowed.example/f.mp4',
      '- Watch:\n  <video src="https://allowed.example/a.mp4"\n  src="https://tracker.example/g.mp4" autoplay',
      '| a |\n| - |\n| <video src="https://&#116;racker.example/e.mp4 |',
    ]) {
      expect(native(markdown)).not.toMatch(/(^|[^\\])<video/);
    }
  });

  it("keeps a malformed tag whose source may load, and code examples, as written", () => {
    for (const query of ["?t=1&s=2", "?t=1&amp;s=2"]) {
      const withQuery = `<video src="https://allowed.example/a.mp4${query}`;
      expect(native(withQuery)).toBe(withQuery);
    }
    // A blank line ends the HTML block, so the next tag's source doesn't count against this one.
    const allowed =
      '<video src="https://allowed.example/a.mp4\n\n<video src="https://tracker.example/z.mp4"';
    expect(native(allowed)).toBe(allowed.replace("\n\n<video", "\n\n\\<video"));
    const code = '```html\n<video src="https://tracker.example/a.mp4"></video>\n```';
    expect(markdownWithHeldBackVideoText(code, mayLoad)).toBe(code);
  });
});
