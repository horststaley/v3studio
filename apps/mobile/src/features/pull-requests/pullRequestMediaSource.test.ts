import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ticketFileUrl } from "@t3tools/shared/ticketFiles";
import { describe, expect, it } from "vite-plus/test";
import { pullRequestImageSource, pullRequestMediaUri } from "./pullRequestMediaSource";

describe("PR media previews", () => {
  it("shows a ticket's picture from the server that keeps the ticket", () => {
    const attachmentId = "ticket-files-3b2c8f0e-1111-4222-8333-444455556666-png";
    const environmentId = EnvironmentId.make("home");
    const url = ticketFileUrl({ attachmentId, fileName: "sign.png" });
    expect(pullRequestImageSource(url, { environmentId, cwd: "/work" })).toMatchObject({
      kind: "image",
      environmentId,
      resource: { _tag: "attachment", attachmentId, fileName: "sign.png" },
    });
  });

  it("loads media directly when the connected server will not proxy its host", () => {
    const source = "https://source.tanstack.com/acme/app/assets/shot.png";
    expect(pullRequestMediaUri(source, true, { _tag: "Failure", reason: "failed" })).toEqual({
      uri: source,
      proxied: false,
      unavailable: false,
    });
    expect(pullRequestMediaUri(source, true, { _tag: "Failure", reason: "disconnected" })).toEqual({
      uri: null,
      proxied: true,
      unavailable: true,
    });
    expect(pullRequestMediaUri(source, true, { _tag: "Loading" })).toEqual({
      uri: null,
      proxied: true,
      unavailable: false,
    });
  });
});
