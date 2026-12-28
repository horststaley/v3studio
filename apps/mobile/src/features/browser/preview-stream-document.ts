import type { DeviceHubAccess } from "@t3tools/client-runtime/device/hub-access";
import type { PreviewStreamHostSetup } from "@t3tools/contracts/preview";
import type {
  PreviewStreamControl,
  PreviewStreamDownload,
  PreviewStreamFileChooser,
  PreviewStreamLoginResult,
  PreviewStreamSelectMenu,
} from "@t3tools/client-runtime/preview/server-browser-stream";

/** A sign-in request's answer; the viewer adds the two ways it can fail to reach the server. */
export type PreviewStreamViewerLoginResult =
  | PreviewStreamLoginResult
  | { readonly outcome: "notSent" }
  | { readonly outcome: "connectionLost" };

/** A tap in sign-in place mode: page coordinates and the frame it was on, 0 for none known. */
export interface PreviewStreamPlaceTap {
  readonly x: number;
  readonly y: number;
  readonly frame: number;
}

export interface PreviewStreamConfiguration {
  readonly access: DeviceHubAccess;
  readonly threadId: string;
  readonly tabId: string;
  readonly interactive: boolean;
  readonly background: string;
  /** Translated in React Native: the WebView cannot load the catalogs. */
  readonly labels: {
    readonly page: string;
    readonly pageInput: string;
    readonly pictureInPictureNotReady: string;
    readonly pictureInPictureUnavailable: string;
  };
}

export type PreviewStreamMessage =
  | ({ readonly type: "control" } & PreviewStreamControl)
  | {
      readonly type: "status";
      readonly status: "connecting" | "streaming" | "error";
      readonly detail?: string;
    }
  | { readonly type: "unauthorized" }
  | { readonly type: "gone" }
  | ({ readonly type: "hostSetup" } & PreviewStreamHostSetup)
  | { readonly type: "viewport"; readonly width: number; readonly height: number }
  /** The direction a drag scrolls the page, sent every few dozen pixels of it. */
  | { readonly type: "scroll"; readonly direction: "up" | "down" }
  | { readonly type: "clipboard"; readonly text: string }
  | ({ readonly type: "download" } & PreviewStreamDownload)
  | { readonly type: "fileChooser"; readonly chooser: PreviewStreamFileChooser | null }
  | { readonly type: "selectMenu"; readonly menu: PreviewStreamSelectMenu | null }
  | {
      readonly type: "login";
      readonly requestId: string;
      readonly result: PreviewStreamViewerLoginResult;
    }
  | ({ readonly type: "placeTap" } & PreviewStreamPlaceTap)
  | {
      readonly type: "pictureInPicture";
      readonly supported: boolean;
      readonly active: boolean;
      readonly detail?: string;
    };

export function previewStreamDocument(
  configuration: string,
  script: string,
  stoppedDetail: string,
) {
  const safeConfiguration = configuration.replace(/</g, "\\u003c");
  const safeScript = script.replace(/<\/script/gi, "<\\/script");
  const safeStoppedDetail = JSON.stringify(stoppedDetail).replace(/</g, "\\u003c");
  const failure = `window.ReactNativeWebView.postMessage(JSON.stringify({type:"status",status:"error",detail:${safeStoppedDetail}}));`;
  // oxlint-disable-next-line t3code/no-untranslated-copy -- WebView document markup
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<style>
  html, body { height: 100%; overflow: hidden; }
  body { margin: 0; }
  body > div { position: fixed; left: 0; top: 0; width: 100%; height: 100%; overflow: hidden; }
  /* The viewer script sizes and places both over the frame. */
  canvas, video { position: absolute; left: 0; top: 0; object-fit: contain; }
  canvas { touch-action: none; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
  video { pointer-events: none; }
  /* The agent's pointer, positioned over the letterboxed frame by the viewer script. */
  .agent-cursor {
    position: absolute; left: 0; top: 0; width: 20px; height: 20px; pointer-events: none;
    opacity: 0; transition: opacity 150ms ease-out, transform 150ms ease-out;
  }
  .agent-cursor svg { position: relative; display: block; filter: drop-shadow(0 1px 1px rgba(0,0,0,.35)); }
  .agent-cursor .ping {
    position: absolute; left: 2px; top: 2px; width: 16px; height: 16px; border-radius: 50%;
    background: rgba(59,130,246,.3); animation: agent-cursor-ping 600ms ease-out forwards;
  }
  @keyframes agent-cursor-ping { from { transform: scale(.6); opacity: 1; } to { transform: scale(2.2); opacity: 0; } }
  @media (prefers-reduced-motion: reduce) {
    .agent-cursor { transition: none; }
    .agent-cursor .ping { animation: none; opacity: 0; }
  }
  /* Pinned so focus never scrolls; 16px keeps iOS from zooming on focus. */
  textarea {
    position: fixed; left: 0; top: 0; width: 1px; height: 1px;
    padding: 0; margin: -1px; border: 0; overflow: hidden;
    clip: rect(0, 0, 0, 0); white-space: nowrap; font-size: 16px;
  }
</style></head><body><script>window.addEventListener("error",function(){${failure}});window.addEventListener("unhandledrejection",function(){${failure}});\n${safeScript}\ntry{T3PreviewStream.start(${safeConfiguration});}catch{${failure}}</script></body></html>`;
}

/** JSON as a JavaScript literal that stays one string inside any script, `</script>` included. */
export function scriptLiteral(value: unknown): string {
  return JSON.stringify(value)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")
    .replace(/<\//g, "<\\/");
}

export function previewStreamMessage(data: string): PreviewStreamMessage | null {
  try {
    return JSON.parse(data) as PreviewStreamMessage;
  } catch {
    return null;
  }
}
