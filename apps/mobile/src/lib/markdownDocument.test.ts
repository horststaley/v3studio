import { unified } from "unified";
import { describe, expect, it, vi } from "vite-plus/test";
import { ENRICHED_INLINE_FILE_LINK_REGEX } from "./enrichedLinkPresentation";
import {
  markdownForNativeParsing,
  markdownForNativeRendering,
  markdownWithInlineFileLinks,
  hrefsStillInMarkdown,
  markdownWithHeldBackVideoText,
} from "./markdownDocument";

const render = (markdown: string) =>
  markdownForNativeRendering(markdown, ENRICHED_INLINE_FILE_LINK_REGEX);

describe("bare URLs", () => {
  it.each([
    [
      "参考链接：https://github.com/pingdotgg/t3code",
      "参考链接：<https://github.com/pingdotgg/t3code>",
    ],
    [
      "详见 https://github.com/pingdotgg/t3code，这里有说明",
      "详见 <https://github.com/pingdotgg/t3code>，这里有说明",
    ],
    [
      "Preview: https://demo--app.example.xyz/path.",
      "Preview: <https://demo--app.example.xyz/path>.",
    ],
    [
      "| Link | Status |\n| --- | --- |\n| https://demo--app.example.xyz|live|",
      "| Link | Status |\n| --- | --- |\n| <https://demo--app.example.xyz>|live|",
    ],
    ["Siehe https://de.example.org/wiki/Straße.", "Siehe <https://de.example.org/wiki/Straße>."],
    [
      "Log in at https://example.xyz/login?next=/repos/3 now",
      "Log in at <https://example.xyz/login?next=/repos/3> now",
    ],
    ["See **https://example.xyz/glob/*.ts**", "See **<https://example.xyz/glob/*.ts>**"],
    ["See https://example.xyz/price/$5 now", "See <https://example.xyz/price/$5> now"],
    ["参考链接：https://example.xyz/price/$5 。", "参考链接：<https://example.xyz/price/$5> 。"],
    [
      "Costs $5 to $10, see https://example.xyz/price/$5 now",
      "Costs $5 to $10, see <https://example.xyz/price/$5> now",
    ],
    [
      'Use URL="https://demo--app.example.xyz/path"',
      'Use URL="<https://demo--app.example.xyz/path>"',
    ],
  ])("are wrapped for the native renderer: %s", (markdown, expected) => {
    expect(render(markdown)).toBe(expected);
  });

  it.each([
    "参考：<https://example.com>",
    "[demo](https://demo--app.example.xyz) and `https://demo--app.example.xyz`",
    '<img src="https://example.xyz/a.png?a=',
    "Between $a$ and https://example.xyz/$b$",
  ])("are left alone in links, code, HTML attributes and math: %s", (markdown) => {
    expect(render(markdown)).toBe(markdown);
  });
});

it.each([
  ["finished paragraphs", "", (n: number) => `See https://a.dev/${n}\n\n`, 2],
  // A preprocessing pass already parses the growing paragraph; reuse its tree.
  [
    "one growing paragraph",
    "See <https://example.com> and https://a.dev",
    () => " for details",
    10,
  ],
])("parses each streamed snapshot at most once: %s", (_, head, chunk, budget) => {
  const reply = [head, ...Array.from({ length: 12 }, (_, n) => chunk(n))];
  using parse = vi.spyOn(Object.getPrototypeOf(unified()) as ReturnType<typeof unified>, "parse");
  for (let end = 1; end <= reply.length; end++) {
    const text = reply.slice(0, end).join("");
    render(text);
    markdownWithInlineFileLinks(markdownForNativeParsing(text), ENRICHED_INLINE_FILE_LINK_REGEX);
  }
  const parsed = parse.mock.calls.reduce((sum, [file]) => sum + String(file).length, 0);
  expect(parsed, "characters reparsed while streaming").toBeLessThan(
    reply.join("").length * budget,
  );
});

describe("ruby annotations", () => {
  it("keep readings apart from their base text when the markup has no rp", () => {
    expect(render("お<ruby>茶<rt>ちゃ</rt></ruby>を<ruby>飲<rt>の</rt></ruby>みます")).toBe(
      "お茶 (ちゃ) を飲 (の) みます",
    );
  });
});

describe("ruby annotations inside emphasis", () => {
  it.each([
    ["**<ruby>茶<rt>ちゃ</rt></ruby>**を", "**茶 (ちゃ)​**を"],
    ["~~<ruby>茶<rt>ちゃ</rt></ruby>~~", "~~茶 (ちゃ)​~~"],
  ])("keep the closing delimiter able to close: %s", (markdown, expected) => {
    expect(render(markdown)).toBe(expected);
  });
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
