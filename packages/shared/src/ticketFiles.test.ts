import { describe, expect, it } from "vite-plus/test";

import { parseTicketFileUrl, ticketFilesIn, ticketFileUrl } from "./ticketFiles.ts";

const attachmentId = "ticket-files-0f8fad5b-d9cb-469f-a165-70867728950e-png";

describe("ticket files", () => {
  it("reads back the address it wrote, whatever the file is called", () => {
    for (const fileName of ["shot.png", "A (first) [draft] 'one'.png", "Bild – später.png"]) {
      const url = ticketFileUrl({ attachmentId, fileName });
      expect(parseTicketFileUrl(url)).toEqual({ attachmentId, fileName });
      expect(ticketFilesIn(`See ![it](${url}), and <${url}>.`)).toEqual([
        { attachmentId, fileName },
        { attachmentId, fileName },
      ]);
    }
  });

  it("takes no other address for a file", () => {
    for (const url of [
      undefined,
      "",
      "https://uploads.example/files/a.png",
      "v3studio://tickets/GEN-1000",
      "v3studio://files/../../secrets/a.png",
      "v3studio://files/thread-0f8fad5b-d9cb-469f-a165-70867728950e/a.png",
      `v3studio://files/${attachmentId}/%E0%A4%A`,
    ]) {
      expect(parseTicketFileUrl(url)).toBeNull();
    }
  });
});
