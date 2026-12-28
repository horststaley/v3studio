// oxlint-disable effecttsgo/global-timers, effecttsgo/global-fetch -- This browser and WebView transport runs without an Effect runtime.
import { type DeviceHubAccess, withDeviceHubQuery } from "../device/hubAccess.ts";
import {
  PREVIEW_STREAM_HOST_SETUP_CLOSE_CODE,
  PREVIEW_STREAM_UNAVAILABLE_CLOSE_CODE,
  type PreviewStreamHostSetup,
  type PreviewViewportSetting,
} from "@t3tools/contracts/preview";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export const PREVIEW_STREAM_BASE_PATH = "/api/preview-stream";

export interface PreviewStreamViewport {
  readonly width: number;
  readonly height: number;
}

export type PreviewStreamMouseButton = "none" | "left" | "middle" | "right";

export interface PreviewStreamControl {
  readonly canOperate: boolean;
  readonly controller: "agent" | "you" | "another-viewer" | "unclaimed";
  readonly generation: number;
  readonly dialog: null | {
    readonly dialogId?: string;
    readonly type: string;
    readonly message: string;
    readonly defaultValue: string;
    readonly authChallengeId?: string;
  };
}

export const previewStreamControlLabel = (
  control: PreviewStreamControl | null,
  resolve: M = mSource,
): string =>
  !control
    ? resolve(msg("Connecting..."))
    : !control.canOperate
      ? resolve(msg("Read-only"))
      : control.controller === "you"
        ? resolve(msg("You have control"))
        : control.controller === "agent"
          ? resolve(msg("Agent has control"))
          : control.controller === "another-viewer"
            ? resolve(msg("Another viewer has control"))
            : resolve(msg({ context: "preview stream status, viewing without control" })`Watching`);

/** How long after its stream drops a viewer that held control takes it back on return. */
export const PREVIEW_STREAM_CONTROL_GRACE_MS = 120_000;

/** `"released"` from choosing Release control until control leaves this viewer. */
export type PreviewStreamHeldControl =
  | {
      readonly tabId: string;
      /** When the stream holding control dropped; `null` while it still holds it. */
      readonly lostAt: number | null;
    }
  | "released";

/**
 * Follows the control a viewer holds across its stream dropping, as when the phone app leaves
 * to copy a password and the server hands control back, and says when to take it again.
 */
export const retainPreviewStreamControl = (
  held: PreviewStreamHeldControl | null,
  tabId: string,
  control: PreviewStreamControl | null,
  now: number,
): { readonly held: PreviewStreamHeldControl | null; readonly retake: boolean } => {
  if (control === null) {
    return {
      held:
        typeof held === "object" && held?.lostAt === null
          ? { tabId: held.tabId, lostAt: now }
          : held,
      retake: false,
    };
  }
  if (control.controller === "you") {
    return { held: held === "released" ? held : { tabId, lostAt: null }, retake: false };
  }
  // A reconnect can attach before the server drops the old connection, which still holds control.
  if (control.controller === "another-viewer") return { held, retake: false };
  const retake =
    typeof held === "object" &&
    held !== null &&
    held.tabId === tabId &&
    held.lostAt !== null &&
    now - held.lostAt <= PREVIEW_STREAM_CONTROL_GRACE_MS &&
    control.canOperate;
  return { held: null, retake };
};

const isPreviewStreamDialog = (value: unknown): value is PreviewStreamControl["dialog"] =>
  value === null ||
  (typeof value === "object" &&
    "type" in value &&
    typeof value.type === "string" &&
    "message" in value &&
    typeof value.message === "string" &&
    "defaultValue" in value &&
    typeof value.defaultValue === "string" &&
    (!("dialogId" in value) || typeof value.dialogId === "string") &&
    (!("authChallengeId" in value) || typeof value.authChallengeId === "string"));

/** Coordinates are page CSS px. */
export type PreviewStreamInput =
  | { readonly type: "takeControl" }
  | { readonly type: "releaseControl" }
  | {
      readonly type: "dialog";
      /** The dialog the person saw; another may have opened since. */
      readonly dialogId?: string | undefined;
      readonly accept: boolean;
      readonly promptText?: string;
      readonly authChallengeId?: string | undefined;
      readonly username?: string;
      readonly password?: string;
    }
  | { readonly type: "viewport"; readonly setting: PreviewViewportSetting }
  | {
      readonly type: "mouse";
      readonly action: "move" | "down" | "up";
      readonly x: number;
      readonly y: number;
      readonly button: PreviewStreamMouseButton;
      /** Pressed buttons: left 1, right 2, middle 4. */
      readonly buttons: number;
      readonly clickCount: number;
      readonly modifiers: number;
    }
  | {
      readonly type: "wheel";
      readonly x: number;
      readonly y: number;
      readonly deltaX: number;
      readonly deltaY: number;
      readonly modifiers: number;
    }
  | {
      readonly type: "key";
      readonly action: "down" | "up";
      readonly key: string;
      readonly code: string;
      /** Windows virtual key code (DOM `keyCode`); Enter, Backspace, and arrows need it. */
      readonly keyCode?: number;
      /** Only for printable keys without Ctrl or Meta. */
      readonly text?: string;
      readonly modifiers: number;
    }
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "resize"; readonly width: number; readonly height: number }
  | { readonly type: "navigate"; readonly url: string }
  | { readonly type: "history"; readonly delta: -1 | 1 }
  | { readonly type: "reload"; readonly ignoreCache?: boolean }
  | { readonly type: "stopLoading" }
  | { readonly type: "probe"; readonly x: number; readonly y: number }
  | { readonly type: "selectMenu"; readonly id: string; readonly index: number }
  | PreviewStreamLoginRequest;

export type PreviewStreamLoginFieldKind = "username" | "password" | "oneTimeCode";

/**
 * Sign-in from the viewer's own sheet. `loginSite` asks for the page's origin, which `login`
 * then names: the server types only into a document still on it, and never submits.
 * `loginPlace` types one value into the field under a tap, at page coordinates, on the frame
 * the viewer counted as `frame` among the images this connection got.
 */
export type PreviewStreamLoginRequest =
  | { readonly type: "loginSite"; readonly requestId: string }
  | {
      readonly type: "login";
      readonly requestId: string;
      readonly origin: string;
      readonly username?: string;
      readonly password?: string;
      readonly oneTimeCode?: string;
    }
  | {
      readonly type: "loginPlace";
      readonly requestId: string;
      readonly origin: string;
      readonly kind: PreviewStreamLoginFieldKind;
      readonly x: number;
      readonly y: number;
      readonly frame: number;
      readonly value: string;
    };

/** The kind of field a tapped value went into. */
export type PreviewStreamLoginPlacedField =
  | "password"
  | "email"
  | "tel"
  | "number"
  | "text"
  | "boxes";

/** The server's answer to a sign-in request, which never carries a value. */
export type PreviewStreamLoginResult =
  | { readonly outcome: "site"; readonly origin: string | null }
  | {
      readonly outcome: "filled";
      readonly filled: ReadonlyArray<PreviewStreamLoginFieldKind>;
      /** Values their field took as other than they were (letters for a number field). */
      readonly refused?: ReadonlyArray<PreviewStreamLoginFieldKind>;
    }
  | { readonly outcome: "noField" }
  | {
      readonly outcome: "placed";
      readonly kind: PreviewStreamLoginFieldKind;
      readonly field: PreviewStreamLoginPlacedField;
    }
  /** Nothing under the tap takes typing. */
  | { readonly outcome: "notField" }
  | { readonly outcome: "wrongField"; readonly field: "notPassword" | "newPassword" | "password" }
  /** The page changed since the frame the tap was on. */
  | { readonly outcome: "moved" }
  /** The tapped field didn't take the value as it was. */
  | { readonly outcome: "refused" }
  /** `typed`: the page left as it was being filled, after a value went in. */
  | { readonly outcome: "siteChanged"; readonly origin: string; readonly typed?: true }
  | { readonly outcome: "crossSiteFrame"; readonly origin: string }
  | { readonly outcome: "notInControl" }
  | { readonly outcome: "failed" };

const LOGIN_FIELD_KINDS: ReadonlyArray<PreviewStreamLoginFieldKind> = [
  "username",
  "password",
  "oneTimeCode",
];

const PLACED_FIELDS: ReadonlyArray<PreviewStreamLoginPlacedField> = [
  "password",
  "email",
  "tel",
  "number",
  "text",
  "boxes",
];

const decodeLoginResult = (value: unknown): PreviewStreamLoginResult | null => {
  if (typeof value !== "object" || value === null) return null;
  const { outcome, origin, filled, refused, typed, kind, field } = value as Record<string, unknown>;
  const kinds = (list: unknown) =>
    Array.isArray(list) ? LOGIN_FIELD_KINDS.filter((each) => list.includes(each)) : [];
  switch (outcome) {
    case "site":
      return origin === null || typeof origin === "string" ? { outcome, origin } : null;
    case "filled": {
      if (!Array.isArray(filled)) return null;
      const turnedDown = kinds(refused);
      return turnedDown.length > 0
        ? { outcome, filled: kinds(filled), refused: turnedDown }
        : { outcome, filled: kinds(filled) };
    }
    case "placed": {
      const placedKind = LOGIN_FIELD_KINDS.find((each) => each === kind);
      const placedField = PLACED_FIELDS.find((each) => each === field);
      return placedKind && placedField ? { outcome, kind: placedKind, field: placedField } : null;
    }
    case "wrongField":
      return field === "notPassword" || field === "newPassword" || field === "password"
        ? { outcome, field }
        : null;
    case "siteChanged":
      if (typeof origin !== "string") return null;
      return typed === true ? { outcome, origin, typed } : { outcome, origin };
    case "crossSiteFrame":
      return typeof origin === "string" ? { outcome, origin } : null;
    case "noField":
    case "notField":
    case "moved":
    case "refused":
    case "notInControl":
    case "failed":
      return { outcome };
    default:
      return null;
  }
};

export interface PreviewStreamDownload {
  readonly fileName: string;
  readonly sizeBytes: number;
  /** Authenticated with the stream's own access; cookie sessions must send credentials. */
  readonly url: string;
}

export interface PreviewStreamFileChooser {
  readonly multiple: boolean;
  readonly accept: string;
  /** POST multipart `file` parts here; an empty form cancels the page's picker. */
  readonly uploadUrl: string;
  readonly credentials: boolean;
}

const previewStreamUploadUrl = (
  target: Pick<PreviewStreamTarget, "access" | "threadId" | "tabId">,
  chooser: string,
): string =>
  withDeviceHubQuery(
    `${target.access.httpBase}/upload?${new URLSearchParams({
      threadId: target.threadId,
      tabId: target.tabId,
      chooser,
    }).toString()}`,
    target.access,
  );

export async function uploadPreviewStreamFiles(
  chooser: PreviewStreamFileChooser,
  files: ReadonlyArray<Blob & { readonly name?: string }>,
): Promise<void> {
  const body = new FormData();
  for (const file of files) body.append("file", file, file.name ?? "file");
  const response = await fetch(chooser.uploadUrl, {
    method: "POST",
    body,
    credentials: chooser.credentials ? "include" : "omit",
  });
  if (!response.ok) throw new Error((await response.text()) || "The upload was refused.");
}

export const previewStreamDownloadUrl = (
  target: Pick<PreviewStreamTarget, "access" | "threadId" | "tabId">,
  id: string,
): string =>
  withDeviceHubQuery(
    `${target.access.httpBase}/download?${new URLSearchParams({
      threadId: target.threadId,
      tabId: target.tabId,
      id,
    }).toString()}`,
    target.access,
  );

/** A native select the controller pressed; answer with a `selectMenu` input. Box in page CSS px. */
export interface PreviewStreamSelectMenu {
  readonly id: string;
  readonly options: ReadonlyArray<{ readonly label: string; readonly disabled: boolean }>;
  readonly selectedIndex: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

const isSelectMenuOptions = (value: unknown): value is PreviewStreamSelectMenu["options"] =>
  Array.isArray(value) &&
  value.every(
    (option) =>
      typeof option === "object" &&
      option !== null &&
      typeof option.label === "string" &&
      typeof option.disabled === "boolean",
  );

export interface PreviewStreamProbe {
  readonly x: number;
  readonly y: number;
  readonly editable: boolean;
}

export interface PreviewStreamPointer {
  readonly phase: "move" | "click";
  readonly x: number;
  readonly y: number;
  readonly sequence: number;
}

export const previewStreamModifiers = (event: {
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
}): number =>
  (event.altKey ? 1 : 0) |
  (event.ctrlKey ? 2 : 0) |
  (event.metaKey ? 4 : 0) |
  (event.shiftKey ? 8 : 0);

export interface PreviewStreamTarget {
  readonly access: DeviceHubAccess;
  readonly threadId: string;
  readonly tabId: string;
  /** Viewer backing-store size in device px. The server never sends larger frames. */
  readonly maxWidth: number;
  readonly maxHeight: number;
  /** Passive viewers reduce their own access, including automatic control grants. */
  readonly interactive?: boolean;
  /** Starts with frame streaming paused while keeping viewer presence attached. */
  readonly paused?: boolean;
}

export interface PreviewStreamEvents {
  /** `frame` counts the images this connection got, which a sign-in tap names. */
  readonly onFrame: (jpeg: ArrayBuffer, frame: number) => void;
  readonly onViewport: (viewport: PreviewStreamViewport) => void;
  readonly onProbe?: (probe: PreviewStreamProbe) => void;
  readonly onPointer?: (pointer: PreviewStreamPointer) => void;
  readonly onControl?: (control: PreviewStreamControl) => void;
  readonly onClipboard?: (text: string) => void;
  readonly onDownload?: (download: PreviewStreamDownload) => void;
  readonly onPopup?: (tabId: string) => void;
  readonly onFileChooser?: (chooser: PreviewStreamFileChooser | null) => void;
  /** `null` when the page withdraws the menu or the connection that offered it ends. */
  readonly onSelectMenu?: (menu: PreviewStreamSelectMenu | null) => void;
  readonly onLogin?: (requestId: string, result: PreviewStreamLoginResult) => void;
  readonly onConnectedChange: (connected: boolean) => void;
  /** The upgrade was refused; refresh access and start a new client. */
  readonly onUnauthorized: () => void;
  readonly onGone?: () => void;
  readonly onHostSetup?: (setup: PreviewStreamHostSetup) => void;
  /** The server's browser cannot start; `reason` says why. */
  readonly onUnavailable?: (reason: string) => void;
}

export interface PreviewStreamClient {
  readonly send: (input: PreviewStreamInput) => boolean;
  readonly setPaused: (paused: boolean) => void;
  /**
   * Changes the frame size cap on the open connection, since reconnecting drops control.
   * False when the server cannot (an older one, or not connected yet): reconnect instead.
   */
  readonly setFrameCap: (maxWidth: number, maxHeight: number) => boolean;
  readonly stop: () => void;
}

const ACK_MESSAGE = JSON.stringify({ type: "ack" });
const PAUSE_MESSAGE = JSON.stringify({ type: "pause" });
const RESUME_MESSAGE = JSON.stringify({ type: "resume" });
export function createPreviewStreamClient(
  target: PreviewStreamTarget,
  events: PreviewStreamEvents,
): PreviewStreamClient {
  let paused = target.paused === true;
  let maxWidth = Math.max(1, Math.round(target.maxWidth));
  let maxHeight = Math.max(1, Math.round(target.maxHeight));
  let frameCapSupported = false;
  const streamUrl = () => {
    const query = new URLSearchParams({
      threadId: target.threadId,
      tabId: target.tabId,
      maxWidth: String(maxWidth),
      maxHeight: String(maxHeight),
    });
    if (target.interactive === false) query.set("interactive", "false");
    if (paused) query.set("paused", "true");
    return withDeviceHubQuery(`${target.access.wsBase}/ws?${query.toString()}`, target.access);
  };
  let stopped = false;
  let socket: WebSocket | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let failures = 0;
  let control: PreviewStreamControl | null = null;
  let fileChooser: string | null = null;
  let selectMenu: string | null = null;
  // Older servers ignore pause; their latest frame paints on resume so an idle page is not stale.
  let pausedFrame: { readonly jpeg: ArrayBuffer; readonly frame: number } | null = null;

  // The server re-offers a picker still open, under a new id, when this viewer reattaches.
  const withdrawFileChooser = () => {
    if (fileChooser === null) return;
    fileChooser = null;
    events.onFileChooser?.(null);
  };
  // A menu's answer only reaches the server session that offered it.
  const withdrawSelectMenu = () => {
    if (selectMenu === null) return;
    selectMenu = null;
    events.onSelectMenu?.(null);
  };

  const connect = () => {
    if (stopped) return;
    const connectedPaused = paused;
    frameCapSupported = false;
    const ws = new WebSocket(streamUrl());
    ws.binaryType = "arraybuffer";
    socket = ws;
    let opened = false;
    let frames = 0;
    let hostSetup: PreviewStreamHostSetup | null = null;
    let unavailable: string | null = null;
    ws.addEventListener("open", () => {
      if (socket !== ws) return;
      opened = true;
      if (paused !== connectedPaused) ws.send(paused ? PAUSE_MESSAGE : RESUME_MESSAGE);
      events.onConnectedChange(true);
    });
    ws.addEventListener("message", (event) => {
      if (socket !== ws) return;
      if (event.data instanceof ArrayBuffer) {
        failures = 0;
        ws.send(ACK_MESSAGE);
        // An empty message is the server timing the link by its ack.
        if (event.data.byteLength === 0) return;
        frames += 1;
        if (paused) pausedFrame = { jpeg: event.data, frame: frames };
        else events.onFrame(event.data, frames);
        return;
      }
      if (typeof event.data !== "string") return;
      let message: unknown;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (typeof message !== "object" || message === null) return;
      const {
        type,
        x,
        y,
        width,
        height,
        editable,
        canOperate,
        controller,
        generation,
        dialog,
        text,
        id,
        fileName,
        sizeBytes,
        multiple,
        accept,
        phase,
        sequence,
        tabId,
        options,
        selectedIndex,
        requestId,
        result,
        message: reason,
      } = message as Record<string, unknown>;
      if (type === "frameCapSupported") {
        frameCapSupported = true;
      } else if (type === "hostSetup") {
        hostSetup = decodeHostSetup(event.data);
      } else if (type === "unavailable" && typeof reason === "string") {
        unavailable = reason;
      } else if (
        type === "fileChooser" &&
        typeof id === "string" &&
        typeof multiple === "boolean" &&
        typeof accept === "string"
      ) {
        fileChooser = id;
        events.onFileChooser?.({
          multiple,
          accept,
          uploadUrl: previewStreamUploadUrl(target, id),
          credentials: target.access.credentials,
        });
      } else if (
        type === "selectMenu" &&
        typeof id === "string" &&
        isSelectMenuOptions(options) &&
        typeof selectedIndex === "number" &&
        typeof x === "number" &&
        typeof y === "number" &&
        typeof width === "number" &&
        typeof height === "number"
      ) {
        selectMenu = id;
        events.onSelectMenu?.({ id, options, selectedIndex, x, y, width, height });
      } else if (type === "selectMenuClosed" && typeof id === "string") {
        if (selectMenu === id) withdrawSelectMenu();
      } else if (type === "fileChooserClosed" && typeof id === "string") {
        if (fileChooser !== id) return;
        fileChooser = null;
        events.onFileChooser?.(null);
      } else if (
        type === "pointer" &&
        (phase === "move" || phase === "click") &&
        typeof x === "number" &&
        typeof y === "number" &&
        typeof sequence === "number"
      ) {
        events.onPointer?.({ phase, x, y, sequence });
      } else if (type === "login" && typeof requestId === "string") {
        const decoded = decodeLoginResult(result);
        if (decoded) events.onLogin?.(requestId, decoded);
      } else if (type === "popup" && typeof tabId === "string") {
        events.onPopup?.(tabId);
      } else if (type === "clipboard" && typeof text === "string") {
        events.onClipboard?.(text);
      } else if (
        type === "download" &&
        typeof id === "string" &&
        typeof fileName === "string" &&
        typeof sizeBytes === "number"
      ) {
        events.onDownload?.({
          fileName,
          sizeBytes,
          url: previewStreamDownloadUrl(target, id),
        });
      } else if (type === "viewport" && typeof width === "number" && typeof height === "number") {
        failures = 0;
        events.onViewport({ width, height });
      } else if (
        type === "probe" &&
        typeof x === "number" &&
        typeof y === "number" &&
        typeof editable === "boolean"
      ) {
        events.onProbe?.({ x, y, editable });
      } else if (
        type === "control" &&
        typeof canOperate === "boolean" &&
        (controller === "agent" ||
          controller === "you" ||
          controller === "another-viewer" ||
          controller === "unclaimed") &&
        typeof generation === "number" &&
        isPreviewStreamDialog(dialog)
      ) {
        const nextControl: PreviewStreamControl = {
          canOperate,
          controller,
          generation,
          dialog,
        };
        control = nextControl;
        events.onControl?.(nextControl);
      }
    });
    ws.addEventListener("close", (event) => {
      if (socket !== ws) return;
      socket = null;
      control = null;
      pausedFrame = null;
      withdrawFileChooser();
      withdrawSelectMenu();
      if (opened) events.onConnectedChange(false);
      if (stopped) return;
      if (event.code === 4404) {
        stopped = true;
        events.onGone?.();
        return;
      }
      if (event.code === PREVIEW_STREAM_HOST_SETUP_CLOSE_CODE) {
        stopped = true;
        events.onHostSetup?.(hostSetup ?? decodeHostSetup(event.reason));
        return;
      }
      if (event.code === PREVIEW_STREAM_UNAVAILABLE_CLOSE_CODE) {
        stopped = true;
        events.onUnavailable?.(unavailable ?? event.reason);
        return;
      }
      // Rejected upgrades surface as 1006 before open for both cookies and tickets.
      if (event.code === 1008 || event.code === 4401 || (!opened && event.code === 1006)) {
        stopped = true;
        events.onUnauthorized();
        return;
      }
      retryTimer = setTimeout(connect, Math.min(500 * 2 ** failures++, 10_000));
    });
    ws.addEventListener("error", () => ws.close());
  };

  connect();

  return {
    send: (input) => {
      if (socket?.readyState !== WebSocket.OPEN) return false;
      if (!control?.canOperate) return false;
      if (input.type !== "takeControl" && control.controller !== "you") return false;
      socket.send(JSON.stringify(input));
      return true;
    },
    setPaused: (nextPaused) => {
      if (stopped || paused === nextPaused) return;
      paused = nextPaused;
      if (socket?.readyState === WebSocket.OPEN) {
        socket.send(nextPaused ? PAUSE_MESSAGE : RESUME_MESSAGE);
      }
      const frame = pausedFrame;
      pausedFrame = null;
      if (!nextPaused && frame) events.onFrame(frame.jpeg, frame.frame);
    },
    setFrameCap: (nextWidth, nextHeight) => {
      nextWidth = Math.max(1, Math.round(nextWidth));
      nextHeight = Math.max(1, Math.round(nextHeight));
      if (stopped || (nextWidth === maxWidth && nextHeight === maxHeight)) return true;
      maxWidth = nextWidth;
      maxHeight = nextHeight;
      if (socket?.readyState !== WebSocket.OPEN || !frameCapSupported) return false;
      socket.send(JSON.stringify({ type: "frameCap", maxWidth, maxHeight }));
      return true;
    },
    stop: () => {
      stopped = true;
      if (retryTimer !== null) clearTimeout(retryTimer);
      const ws = socket;
      socket = null;
      control = null;
      pausedFrame = null;
      withdrawFileChooser();
      withdrawSelectMenu();
      ws?.close();
    },
  };
}

export interface PreviewFramePainter<Tag = undefined> {
  /** `tag` comes back to `onPainted` once this frame is the one on the canvas. */
  readonly paint: (jpeg: ArrayBuffer, tag?: Tag) => void;
  readonly stop: () => void;
}

/** One decode at a time, keeping only the latest waiting frame for slow viewers. */
export function createPreviewFramePainter<Tag = undefined>(
  canvas: HTMLCanvasElement,
  onPainted?: (tag?: Tag) => void,
): PreviewFramePainter<Tag> {
  const context = canvas.getContext("2d");
  let stopped = false;
  let decoding = false;
  let waiting: { readonly jpeg: ArrayBuffer; readonly tag: Tag | undefined } | null = null;
  const draw = (jpeg: ArrayBuffer, tag: Tag | undefined) => {
    decoding = true;
    void createImageBitmap(new Blob([jpeg], { type: "image/jpeg" }))
      .then((bitmap) => {
        if (stopped || !context) {
          bitmap.close();
          return;
        }
        if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
        }
        context.drawImage(bitmap, 0, 0);
        bitmap.close();
        onPainted?.(tag);
      })
      .catch(() => undefined)
      .finally(() => {
        decoding = false;
        const next = waiting;
        waiting = null;
        if (next && !stopped) draw(next.jpeg, next.tag);
      });
  };
  return {
    paint: (jpeg, tag) => {
      if (stopped) return;
      if (decoding) waiting = { jpeg, tag };
      else draw(jpeg, tag);
    },
    stop: () => {
      stopped = true;
      waiting = null;
    },
  };
}

const decodeHostSetup = (reason: string): PreviewStreamHostSetup => {
  try {
    const value = JSON.parse(reason) as Partial<PreviewStreamHostSetup>;
    if (
      (value.need === "sandbox" || value.need === "libraries") &&
      typeof value.command === "string"
    ) {
      return { need: value.need, command: value.command };
    }
    if (value.need === "download") {
      return typeof value.bytes === "number"
        ? { need: "download", command: "", bytes: value.bytes }
        : { need: "download", command: "" };
    }
  } catch {}
  return { need: "sandbox", command: "sudo t3 browser setup" };
};

export const previewStreamHostSetupMessage = (
  setup: PreviewStreamHostSetup,
  resolve: M = mSource,
) =>
  setup.need === "download"
    ? setup.bytes === undefined
      ? resolve(
          msg(
            "This server's browser is not installed. It is Chrome for Testing's headless shell, downloaded from Google's storage.googleapis.com, which T3 fetches only when you ask.",
          ),
        )
      : resolve(
          msg`This server's browser is not installed. It is Chrome for Testing's headless shell, a ${{ megabytes: Math.round(setup.bytes / 1_000_000) }} MB download from Google's storage.googleapis.com, which T3 fetches only when you ask.`,
        )
    : setup.need === "sandbox"
      ? resolve(
          msg(
            "This server's host blocks the sandbox its browser runs in. Run this once on the host, then try again:",
          ),
        )
      : resolve(
          msg(
            "This server's host is missing libraries its browser needs. Run this once on the host, then try again:",
          ),
        );
