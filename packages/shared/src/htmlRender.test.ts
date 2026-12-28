import { describe, expect, it } from "vite-plus/test";

import {
  htmlRemoteContentUrl,
  htmlRenderFrameHeight,
  htmlRenderFitHeight,
  injectHtmlRenderBootstrap,
  readHtmlRenderImageRequest,
  readHtmlRenderLinkRequest,
  withHtmlLocalContentPolicy,
} from "./htmlRender.ts";
import { htmlRenderFromToolItem } from "./toolOutput.ts";

const reference = { attachmentId: "thread-abc-123.html", title: "Chart", height: 420 };

describe("htmlRenderFrameHeight", () => {
  const responsive = {
    attachmentId: "a",
    title: "Report",
    height: 600,
    heights: [
      [728, 350],
      [1000, 700],
      [1144, 250],
    ],
  } as const;

  it("preserves tall measurements through tool output while keeping scrolling frames capped", () => {
    const render = htmlRenderFromToolItem({
      toolName: "html_render",
      output: {
        htmlRender: {
          ...reference,
          height: 2000,
          heights: [
            [430, 7212],
            [520, 6156],
            [640, 5100],
            [728, 4572],
          ],
        },
      },
    })!;
    expect(htmlRenderFitHeight(render, 488)).toBe(6156);
    expect(htmlRenderFitHeight(render, 644)).toBe(5100);
    expect(htmlRenderFitHeight(render, 644, 5320)).toBe(5320);
    expect(htmlRenderFrameHeight(render, 488)).toBe(2000);
  });

  it("uses the last measured height at and above the widest sampled width", () => {
    expect(
      [1143, 1144, 1145, 1300].map((width) => htmlRenderFrameHeight(responsive, width)),
    ).toEqual([700, 250, 250, 250]);
  });
});

describe("injectHtmlRenderBootstrap", () => {
  it("puts the theme ahead of the page's own head content", () => {
    const html =
      "<!doctype html><html><head><style>:root{--background:red}</style></head><body>x</body></html>";
    const injected = injectHtmlRenderBootstrap(html);
    const themeAt = injected.indexOf('<style id="t3-theme">');
    expect(themeAt).toBeGreaterThan(injected.indexOf("<head>"));
    expect(themeAt).toBeLessThan(injected.indexOf(":root{--background:red}"));
    expect(injected).toContain('<meta charset="utf-8">');
    expect(injected).toContain('name="viewport"');
  });

  it("wraps fragments without a head and keeps existing meta tags", () => {
    const fragment =
      '<meta charset="utf-8"><meta data-if="a<b" name="viewport" content="width=device-width"><p>hi</p>';
    const injected = injectHtmlRenderBootstrap(fragment);
    expect(injected.startsWith("<!doctype html><head>")).toBe(true);
    expect(injected.match(/charset/g)).toHaveLength(1);
    expect(injected.match(/name="viewport"/g)).toHaveLength(1);
    expect(injected.endsWith("<p>hi</p>")).toBe(true);
  });

  it.each(["<!-->", "<!--->", "<!-- x --!>"])(
    "finds the head and viewport after the comment %s",
    (comment) => {
      const html = `${comment}<html><head><meta name="viewport" content="width=1"></head><body><!-- --></body></html>`;
      const injected = injectHtmlRenderBootstrap(html);
      expect(injected.indexOf('<meta charset="utf-8">')).toBe(
        html.indexOf("<head>") + "<head>".length,
      );
      expect(injected.match(/name="viewport"/g)).toHaveLength(1);
    },
  );
});

describe("readHtmlRenderLinkRequest", () => {
  it("accepts only http(s) URLs in an MCP Apps ui/open-link request", () => {
    const link = (url: unknown, modifiers = {}) => ({
      jsonrpc: "2.0",
      id: 1,
      method: "ui/open-link",
      params: { url, ...modifiers },
    });
    expect(readHtmlRenderLinkRequest(link("https://example.com/a"))).toEqual({
      id: 1,
      url: "https://example.com/a",
      metaKey: false,
      ctrlKey: false,
    });
    expect(
      readHtmlRenderLinkRequest(link("https://example.com/a", { metaKey: true, ctrlKey: "yes" })),
    ).toEqual({ id: 1, url: "https://example.com/a", metaKey: true, ctrlKey: false });
    expect(readHtmlRenderLinkRequest(link("javascript:alert(1)"))).toBeUndefined();
    expect(readHtmlRenderLinkRequest(link("file:///etc/passwd"))).toBeUndefined();
    expect(
      readHtmlRenderLinkRequest({
        jsonrpc: "2.0",
        method: "ui/open-link",
        params: { url: "https://example.com" },
      }),
    ).toBeUndefined();
    expect(
      readHtmlRenderLinkRequest({ type: "t3-html-render-link", url: "https://example.com" }),
    ).toBeUndefined();
  });
});

describe("readHtmlRenderImageRequest", () => {
  it("accepts http(s) and inline image URLs in an open-image notification", () => {
    const image = (params: unknown) => ({
      jsonrpc: "2.0",
      method: "t3/notifications/open-image",
      params,
    });
    expect(
      readHtmlRenderImageRequest(image({ src: "data:image/png;base64,AA", name: " Chart " })),
    ).toEqual({ images: [{ src: "data:image/png;base64,AA", name: "Chart" }], index: 0 });
    expect(readHtmlRenderImageRequest(image({ src: "https://example.com/a.png" }))).toEqual({
      images: [{ src: "https://example.com/a.png", name: "Image" }],
      index: 0,
    });
    const boundaryImage = readHtmlRenderImageRequest(
      image({ src: "https://example.com/a.png", name: "a".repeat(199) + "😀" }),
    );
    expect(boundaryImage?.images[0]?.name.isWellFormed()).toBe(true);
    expect(boundaryImage?.images[0]?.name).toBe("a".repeat(199));
    const modifiedEmoji = readHtmlRenderImageRequest(
      image({ src: "https://example.com/a.png", name: "a".repeat(197) + "👍🏽" }),
    );
    expect(modifiedEmoji?.images[0]?.name).toBe("a".repeat(197));
    expect(readHtmlRenderImageRequest(image({ src: "javascript:alert(1)" }))).toBeUndefined();
    expect(readHtmlRenderImageRequest(image({ src: "data:text/html,<p>" }))).toBeUndefined();
    expect(readHtmlRenderImageRequest(image({ src: "blob:null/1" }))).toBeUndefined();
  });
  it("shows only images the page's policy let it load", () => {
    const page = "https://host:3773/api/assets/p.s/page.html#theme=dark";
    const own = { src: "https://host:3773/api/assets/q.t/a.png", name: "Own" };
    const inline = { src: "data:image/png;base64,AA", name: "Inline" };
    const remote = { src: "https://cdn.example.com/b.png", name: "Remote" };
    const open = (clicked: object, pageSrc: string) =>
      readHtmlRenderImageRequest(
        {
          jsonrpc: "2.0",
          method: "t3/notifications/open-image",
          params: { ...clicked, images: [own, remote, inline], index: 0 },
        },
        pageSrc,
      );
    expect(open(remote, page)).toBeUndefined();
    expect(open(own, page)).toEqual({ images: [own, inline], index: 0 });
    expect(open(inline, "blob:https://app.example/1")).toEqual({ images: [inline], index: 0 });
    expect(open(own, htmlRemoteContentUrl(page, "k"))).toEqual({
      images: [own, remote, inline],
      index: 0,
    });
  });

  it("opens an image the page rendered from an octet-stream data URL", () => {
    const src = "data:application/octet-stream;base64,/9j/4AAQSkZJRg==";
    expect(
      readHtmlRenderImageRequest({
        jsonrpc: "2.0",
        method: "t3/notifications/open-image",
        params: { src, name: "Photo", images: [{ src, name: "Photo" }], index: 0 },
      }),
    ).toEqual({ images: [{ src, name: "Photo" }], index: 0 });
    for (const generic of ["data:binary/octet-stream;base64,AA", "data:;base64,AA"]) {
      expect(
        readHtmlRenderImageRequest({
          jsonrpc: "2.0",
          method: "t3/notifications/open-image",
          params: { src: generic },
        }),
      ).toEqual({ images: [{ src: generic, name: "Image" }], index: 0 });
    }
  });
});

describe("htmlRenderFromToolItem", () => {
  const result = { htmlRender: reference, message: "Rendered above your reply." };

  it("reads the reference from each provider's result envelope", () => {
    for (const [toolName, output] of [
      ["mcp__t3-code__html_render", [{ type: "text", text: JSON.stringify(result) }]],
      ["t3-code.html_render", { structuredContent: result, content: [] }],
      ["t3-code-thread_1_html_render", JSON.stringify(result)],
      ["html_render", result],
      // OpenCode 2 Code Mode reports a script's nested html_render call as one `execute` item.
      ["execute", JSON.stringify(result)],
      // Antigravity runs the `acp-mcp-call` terminal fallback and wraps its stdout.
      [
        "t3-code.html_render",
        {
          output: `Created At: 2026-11-19T02:54:02Z\nCompleted At: 2026-11-19T02:54:02Z\nCommand exited with code 0.\n\nCommand output:\n${JSON.stringify({ content: [], structuredContent: result, isError: false })}\r\n`,
          exit_code: 0,
        },
      ],
    ] as const) {
      expect(htmlRenderFromToolItem({ toolName, output })).toEqual(reference);
    }
  });
});
describe("withHtmlLocalContentPolicy", () => {
  const meta =
    "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; form-action 'self'\">";

  const bytes = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0));
  const text = (page: Uint8Array) => String.fromCharCode(...page);

  it("puts the policy after the doctype, so the page keeps standards mode", () => {
    expect(
      text(withHtmlLocalContentPolicy(bytes("<!DOCTYPE html><html><body>Hi</body></html>"))),
    ).toBe(`<!DOCTYPE html>${meta}<html><body>Hi</body></html>`);
  });

  it("puts the policy first in a page without a doctype", () => {
    expect(text(withHtmlLocalContentPolicy(bytes("<p>Hi</p>")))).toBe(`${meta}<p>Hi</p>`);
  });

  it("keeps the page's own bytes, so its declared encoding still applies", () => {
    // An early declaration stays in the first 1024 bytes, so nothing is copied: Chromium finds it
    // with its tokenizer, which a copy from the spec's simpler prescan could disagree with.
    for (const page of [
      '<meta charset="windows-1252"><p>caf\xe9</p>',
      '<script>var s="<meta charset=koi8-r>"</script><meta charset="windows-1251"><p>\xe0</p>',
    ]) {
      expect(text(withHtmlLocalContentPolicy(bytes(page)))).toBe(`${meta}${page}`);
    }
    expect(text(withHtmlLocalContentPolicy(bytes(`\xef\xbb\xbf<!doctype html><p>Hi</p>`)))).toBe(
      `\xef\xbb\xbf<!doctype html>${meta}<p>Hi</p>`,
    );
  });

  it("keeps a late encoding declaration within the first 1024 bytes", () => {
    const filler = "x".repeat(900);
    const page = `<!doctype html><title>${filler}</title><meta http-equiv="Content-Type" content="text/html; charset=Shift_JIS">`;
    const result = text(withHtmlLocalContentPolicy(bytes(page)));
    expect(result.startsWith(`<!doctype html><meta charset="shift_jis">${meta}<title>`)).toBe(true);
    expect(
      text(withHtmlLocalContentPolicy(bytes('<!-- <meta charset="koi8-r"> --><p>Hi</p>'))),
    ).toBe(`<!-- <meta charset="koi8-r"> -->${meta}<p>Hi</p>`);
  });

  // The charset copied ahead of the policy when the page declares it near the end of its first
  // 1024 bytes, which the filler before it arranges.
  const copied = (page: string) =>
    /^(<meta charset="[^"]*">)?/.exec(
      text(withHtmlLocalContentPolicy(bytes(`<p>${"x".repeat(880)}</p>${page}`))),
    )?.[1];

  it("copies only a charset the browser would use", () => {
    const description = '<meta name="description" content="Set charset=koi8-r in Apache">';
    expect(copied(`${description}<meta charset="utf-8">`)).toBe('<meta charset="utf-8">');
    expect(copied("<meta content='text/html; charset=koi8-r' http-equiv=Content-Type>")).toBe(
      '<meta charset="koi8-r">',
    );
  });

  it("reads the declaration the browser would use", () => {
    // A "<meta" inside another tag's attribute value isn't a tag.
    expect(copied('<p title="<meta charset=koi8-r>">x</p><meta charset="shift_jis">')).toBe(
      '<meta charset="shift_jis">',
    );
    // `<!-->` ends at once, so the declaration after it counts.
    expect(
      copied('<!--><meta charset="windows-1251"><title>x</title><!-- n --><meta charset="utf-8">'),
    ).toBe('<meta charset="windows-1251">');
    // An unknown label is skipped, and a label is copied as its encoding's name.
    expect(copied('<meta charset="bogus"><meta charset="latin1">')).toBe(
      '<meta charset="windows-1252">',
    );
    expect(copied('<meta data-charset="shift_jis"><p>Hi</p>')).toBeUndefined();
    // A failed charset label skips the whole <meta>, content included.
    expect(
      copied(
        '<meta charset="bogus" content="text/html; charset=shift_jis" http-equiv="content-type"><meta charset="windows-1252">',
      ),
    ).toBe('<meta charset="windows-1252">');
    // A tag the bytes end inside of ends the prescan with nothing.
    expect(copied('<p>caf\xe9</p><meta charset="shift_jis" data-x="unterminated')).toBeUndefined();
    // A label for the replacement encoding stops the prescan, which then shows nothing.
    expect(copied('<meta charset="ISO-2022-KR"><meta charset="utf-8"><script>x()</script>')).toBe(
      '<meta charset="replacement">',
    );

    expect(copied('<meta charset="utf-16le">')).toBe('<meta charset="utf-8">');
    // Only HTML whitespace is trimmed from a label, so this one is unknown and skipped.
    expect(copied('<meta charset="iso-2022-kr\xa0"><meta charset="windows-1251">')).toBe(
      '<meta charset="windows-1251">',
    );
  });

  it("keeps a leading XML declaration at byte 0, where the browser reads its encoding", () => {
    for (const declaration of [
      `<?xml version="1.0" encoding='Shift_JIS'?>`,
      '<?xml version="1.0"\x00 encoding="shift_jis"?>',
      '<?xml version="1.0" encoding="x-user-defined"?>\n<!-- c -->',
    ]) {
      expect(text(withHtmlLocalContentPolicy(bytes(`${declaration}<p>Hi</p>`)))).toBe(
        `${declaration}${meta}<p>Hi</p>`,
      );
    }
  });

  it("keeps comments and an XML declaration ahead of the doctype", () => {
    expect(text(withHtmlLocalContentPolicy(bytes("<!-- c --><!doctype html><p>Hi</p>")))).toBe(
      `<!-- c --><!doctype html>${meta}<p>Hi</p>`,
    );
    expect(
      text(withHtmlLocalContentPolicy(bytes('<?xml version="1.0"?>\n<!DOCTYPE html><p>Hi</p>'))),
    ).toBe(`<?xml version="1.0"?>\n<!DOCTYPE html>${meta}<p>Hi</p>`);
    for (const comment of [bytes("<!-- caf\xe9 -->"), new TextEncoder().encode("<!-- café -->")]) {
      const page = new Uint8Array([...comment, ...bytes("<!doctype html><p>Hi</p>")]);
      expect(text(withHtmlLocalContentPolicy(page))).toBe(
        `${text(comment)}<!doctype html>${meta}<p>Hi</p>`,
      );
    }
    // Comments end where the browser's tokenizer ends them, ">" inside one included.
    for (const comment of ["<!-- 1 > 0 -->", "<!-- a --!>", "<!-->", "<!--->", "<!---->"]) {
      expect(text(withHtmlLocalContentPolicy(bytes(`${comment}<!doctype html>-->`)))).toBe(
        `${comment}<!doctype html>${meta}-->`,
      );
    }
    expect(text(withHtmlLocalContentPolicy(bytes("<!-- <!doctype html> --><p>Hi</p>")))).toBe(
      `<!-- <!doctype html> -->${meta}<p>Hi</p>`,
    );
  });

  it("puts a copied charset where it ends within the first 1024 bytes", () => {
    const declaration = "<meta charset=koi8-r>";
    // The page's declaration ends at byte 1024; the copy can't follow the whole prolog.
    for (const prolog of [
      `<!--${"x".repeat(996)}-->`,
      `<!--${"x".repeat(986)}-->${" ".repeat(10)}`,
    ]) {
      const result = text(withHtmlLocalContentPolicy(bytes(`${prolog}${declaration}`)));
      const copy = '<meta charset="koi8-r">';
      expect(result.indexOf(copy)).toBeGreaterThanOrEqual(0);
      expect(result.indexOf(copy) + copy.length).toBeLessThanOrEqual(1024);
      expect(result.replace(copy, "").replace(meta, "")).toBe(`${prolog}${declaration}`);
    }
    // A BOM settles the encoding, so nothing is copied.
    const withBom = `\xef\xbb\xbf<p>${"x".repeat(900)}</p>${declaration}`;
    expect(text(withHtmlLocalContentPolicy(bytes(withBom)))).toBe(
      `\xef\xbb\xbf${meta}<p>${"x".repeat(900)}</p>${declaration}`,
    );
    // A short prolog still goes ahead of the copy.
    const page = `<!-- c --><!doctype html><p>${"x".repeat(900)}</p>${declaration}`;
    expect(text(withHtmlLocalContentPolicy(bytes(page)))).toBe(
      `<!-- c --><!doctype html><meta charset="koi8-r">${meta}<p>${"x".repeat(900)}</p>${declaration}`,
    );
  });

  it("keeps a doctype with non-ASCII or control bytes ahead of the policy", () => {
    for (const doctype of ['<!doctype html system "caf\xe9">', '<!doctype html "a\x00b">']) {
      expect(text(withHtmlLocalContentPolicy(bytes(`${doctype}<p>Hi</p>`)))).toBe(
        `${doctype}${meta}<p>Hi</p>`,
      );
    }
    const utf8 = new TextEncoder().encode('<!doctype html system "café"><p>Hi</p>');
    expect(new TextDecoder().decode(withHtmlLocalContentPolicy(utf8))).toBe(
      `<!doctype html system "café">${meta}<p>Hi</p>`,
    );
  });

  it("puts the policy first when the doctype could change how it decodes", () => {
    const page =
      '<!doctype html \x1b$B>\x1b(B<meta charset="iso-2022-jp"><img src="https://t/p.png">';
    const result = withHtmlLocalContentPolicy(bytes(page));
    expect(text(result).startsWith(`${meta}<!doctype`)).toBe(true);
    expect(new TextDecoder("iso-2022-jp").decode(result)).toContain(meta);
    const comment = '<!-- \x1b$B --><meta charset="iso-2022-jp"><p>Hi</p>';
    expect(text(withHtmlLocalContentPolicy(bytes(comment)))).toBe(`${meta}${comment}`);
  });

  it("re-encodes a UTF-16 XML page that has no BOM", () => {
    const declaration = '<?xml version="1.0" encoding="UTF-16"?>';
    const page = `${declaration}<p>é</p>`;
    const le = new Uint8Array([...page].flatMap((c) => [c.charCodeAt(0), 0]));
    const be = new Uint8Array([...page].flatMap((c) => [0, c.charCodeAt(0)]));
    for (const utf16 of [le, be]) {
      const result = withHtmlLocalContentPolicy(utf16);
      expect([...result.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
      // The BOM decides the encoding, so no charset is copied.
      expect(new TextDecoder().decode(result)).toBe(`${declaration}${meta}<p>é</p>`);
    }
  });

  it("re-encodes a UTF-16 page as UTF-8 with a BOM", () => {
    const utf16 = new Uint8Array([
      0xff,
      0xfe,
      ...[..."<p>é</p>"].flatMap((c) => [c.charCodeAt(0), 0]),
    ]);
    expect(new TextDecoder().decode(withHtmlLocalContentPolicy(utf16))).toBe(`${meta}<p>é</p>`);
    expect([...withHtmlLocalContentPolicy(utf16).subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  });
});

describe("htmlRemoteContentUrl", () => {
  it("adds the parameter before any fragment", () => {
    expect(htmlRemoteContentUrl("https://h/a/b.html", "1")).toBe("https://h/a/b.html?remote=1");
    expect(htmlRemoteContentUrl("https://h/a?x=1#top", "k-_")).toBe(
      "https://h/a?x=1&remote=k-_#top",
    );
  });
});
