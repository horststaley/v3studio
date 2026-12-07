import { describe, expect, it } from "@effect/vitest";

import { remoteImageAllowed, remoteImageHost, toolActivityFaviconUrl } from "./favicon.ts";

describe("toolActivityFaviconUrl", () => {
  it("uses the page origin instead of a third-party favicon service", () => {
    expect(toolActivityFaviconUrl({ pageUrl: "https://example.com/docs/page?q=1" }, "light")).toBe(
      "https://example.com/favicon.ico",
    );
    expect(toolActivityFaviconUrl({ pageUrl: "http://localhost:5173/app" }, "light")).toBe(
      "http://localhost:5173/favicon.ico",
    );
  });
});

describe("remoteImageHost", () => {
  it("names the host of http, https and protocol-relative images", () => {
    expect(remoteImageHost("https://Images.Example.com/a.png")).toBe("images.example.com");
    expect(remoteImageHost("http://example.com/a.png")).toBe("example.com");
    expect(remoteImageHost("//cdn.example.com/a.png")).toBe("cdn.example.com");
  });

  it("leaves inline, relative and loopback images alone", () => {
    expect(remoteImageHost("data:image/png;base64,AAAA")).toBeNull();
    expect(remoteImageHost("blob:https://example.com/1234")).toBeNull();
    expect(remoteImageHost("docs/a.png")).toBeNull();
    expect(remoteImageHost("http://localhost:5173/a.png")).toBeNull();
    expect(remoteImageHost("http://127.0.0.1/a.png")).toBeNull();
    expect(remoteImageHost("http://[::1]:3000/a.png")).toBeNull();
    expect(remoteImageHost("http://app.localhost/a.png")).toBeNull();
    expect(remoteImageHost("/a.png")).toBeNull();
  });

  it("finds the host of forms a page resolves to another site", () => {
    expect(remoteImageHost("\\\\cdn.example.com/a.png")).toBe("cdn.example.com");
    expect(remoteImageHost("https:cdn.example.com/a.png")).toBe("cdn.example.com");
    expect(remoteImageHost(` https://cdn.example.com/${"a".repeat(10_000)}.png`)).toBe(
      "cdn.example.com",
    );
    expect(remoteImageHost("http:cdn.example.com/a.png")).toBe("cdn.example.com");
    expect(remoteImageHost("https://example.com/a.png".padStart(5000, " "))).toBe("example.com");
  });
});

describe("remoteImageAllowed", () => {
  const off = { remoteImagesAutoLoad: false, remoteImageAllowedHosts: ["example.com"] };

  it("waits for the user unless the switch is on or the site is allowed", () => {
    expect(remoteImageAllowed("https://other.com/a.png", off)).toBe(false);
    expect(remoteImageAllowed("https://example.com/a.png", off)).toBe(true);
    expect(remoteImageAllowed("https://sub.example.com/a.png", off)).toBe(false);
    expect(remoteImageAllowed("data:image/png;base64,AAAA", off)).toBe(true);
    expect(
      remoteImageAllowed("https://other.com/a.png", { ...off, remoteImagesAutoLoad: true }),
    ).toBe(true);
  });
});
