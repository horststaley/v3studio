import { ticketFileUrl } from "@t3tools/shared/ticketFiles";
import { describe, expect, it } from "vite-plus/test";

import { splitPullRequestBody } from "./pullRequestMarkdown.ts";
import { ticketFileAsset } from "./ticketFiles.ts";

const url = (extension: string, fileName: string) =>
  ticketFileUrl({
    attachmentId: `ticket-files-3b2c8f0e-1111-4222-8333-444455556666-${extension}`,
    fileName,
  });

describe("ticketFileAsset", () => {
  it.each([
    ["png", "Screenshot", "image"],
    ["mp4", "demo.mp4", "video"],
    ["pdf", "Plan (final).pdf", null],
  ] as const)("reads a .%s by the type the server stored", (extension, name, kind) => {
    expect(ticketFileAsset(url(extension, name))).toMatchObject({
      name,
      kind,
      resource: { _tag: "attachment", fileName: name, disposition: "inline" },
    });
  });

  it("leaves every other address alone", () => {
    expect(ticketFileAsset("https://uploads.linear.app/a/b.png")).toBeNull();
    expect(ticketFileAsset("v3studio://files/thread-1-3b2c8f0e/a.png")).toBeNull();
  });
});

it("lifts a ticket's video out of its text, written as a picture or as a link", () => {
  const video = url("mp4", "demo.mp4");
  for (const line of [`![demo.mp4](${video})`, `[demo.mp4](${video})`]) {
    expect(splitPullRequestBody(`Before\n\n${line}\n\nAfter`, () => [])).toMatchObject([
      { kind: "markdown", text: "Before" },
      { kind: "attachment", media: "video", url: video, label: "demo.mp4" },
      { kind: "markdown", text: "After" },
    ]);
  }
});
