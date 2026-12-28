import type { TicketFileAsset } from "@t3tools/client-runtime/ticket-files";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PaperclipIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useAssetDownload } from "../files/useAssetDownload";
import { InlineButton } from "../ui/button";

/** A file V3 Studio keeps for a ticket, as its text links to it: pressing it saves the file. */
export function TicketFileLink({
  environmentId,
  file,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly file: TicketFileAsset;
  readonly children?: ReactNode;
}) {
  const download = useAssetDownload(environmentId);
  return (
    <InlineButton
      onClick={() =>
        download({
          name: file.name,
          resource: { ...file.resource, disposition: "attachment" },
        })
      }
    >
      <PaperclipIcon aria-hidden className="size-3" />
      {children ?? file.name}
    </InlineButton>
  );
}
