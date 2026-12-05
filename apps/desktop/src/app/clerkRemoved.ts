// V3 Studio ships without T3 Connect, so the desktop app leaves the Clerk SDK out: vite.config.ts
// resolves @clerk/electron and its subpaths to this file when it packs main.ts and preload.ts.
// DesktopClerk keeps its deep-link handling; of the bridge, only the scheme registration stays.
import * as Electron from "electron";

export function createClerkBridge(options: { readonly renderer?: { readonly scheme: string } }) {
  if (options.renderer !== undefined)
    Electron.app.setAsDefaultProtocolClient(options.renderer.scheme);
  return { cleanup: () => {}, isPrimaryInstance: true };
}

export const storage = () => undefined;

export function exposeClerkBridge() {}
