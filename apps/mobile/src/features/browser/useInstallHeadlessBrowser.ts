import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PreviewInstallBrowserResult } from "@t3tools/contracts/preview";
import { useState } from "react";

import { previewEnvironment } from "../../state/preview";
import { useAtomCommand } from "../../state/use-atom-command";

export interface HeadlessBrowserDownload {
  readonly downloadedBytes: number;
  readonly totalBytes: number;
}

// Each call waits a bounded time, then reports progress while the download continues.
async function installUntilDone(
  next: () => Promise<PreviewInstallBrowserResult>,
  onProgress: (download: HeadlessBrowserDownload) => void,
): Promise<void> {
  for (;;) {
    const result = await next();
    if (result.installed) return;
    onProgress({ downloadedBytes: result.downloadedBytes, totalBytes: result.totalBytes });
  }
}

/** Downloads a server's headless browser on the user's request, reporting progress until it is installed. */
export function useInstallHeadlessBrowser(environmentId: EnvironmentId) {
  const run = useAtomCommand(previewEnvironment.installBrowser, { reportFailure: false });
  const [download, setDownload] = useState<HeadlessBrowserDownload | null>(null);
  const install = (): Promise<void> => {
    const next = async () => {
      const result = await run({ environmentId, input: {} });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      return result.value;
    };
    setDownload({ downloadedBytes: 0, totalBytes: 0 });
    return installUntilDone(next, setDownload).finally(() => setDownload(null));
  };
  return { install, download };
}

export const megabytes = (bytes: number) => Math.round(bytes / 1_000_000);
