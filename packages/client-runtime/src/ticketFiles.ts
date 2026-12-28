import type { AssetResource } from "@t3tools/contracts/assets";
import { mediaKindFromPath } from "@t3tools/shared/mediaPreview";
import { parseTicketFileUrl } from "@t3tools/shared/ticketFiles";
import { videoMimeType } from "@t3tools/shared/video";

export interface TicketFileAsset {
  readonly resource: Extract<AssetResource, { readonly _tag: "attachment" }>;
  readonly name: string;
  /** Null for a file that is no picture, video or sound, which opens as a document. */
  readonly kind: ReturnType<typeof mediaKindFromPath>;
}

/** The server's copy of a file V3 Studio's own tickets show, or null for any other address. */
export function ticketFileAsset(url: string | null | undefined): TicketFileAsset | null {
  const file = parseTicketFileUrl(url);
  if (file === null) return null;
  // The server names the attachment by the type it found; the ticket's name may lack an ending.
  const stored = file.attachmentId.replace(/-([^-]+)$/u, ".$1");
  const name = file.fileName.trim().slice(0, 255).trim() || stored;
  const videoType = videoMimeType({ name: stored, mimeType: "" });
  return {
    resource: {
      _tag: "attachment",
      attachmentId: file.attachmentId,
      fileName: name,
      disposition: "inline",
      ...(videoType === null ? {} : { mimeType: videoType }),
    },
    name,
    kind: mediaKindFromPath(stored),
  };
}
