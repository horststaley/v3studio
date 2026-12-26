import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { command, login, placeMode, start, stop } from "./preview-stream.browser";

class FakeSocket extends EventTarget {
  static readonly OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 1;
  binaryType = "";
  readonly sent: string[] = [];
  readonly url: URL;
  constructor(url: string) {
    super();
    this.url = new URL(url);
    FakeSocket.all.push(this);
  }
  send(value: string) {
    this.sent.push(value);
  }
  close() {
    this.readyState = 3;
  }
  message(data: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
  inputs() {
    return this.sent
      .map((value) => JSON.parse(value) as { type: string })
      .filter((input) => input.type !== "ack");
  }
}

function viewerFixture() {
  vi.useFakeTimers();
  FakeSocket.all = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  let observed: (() => void) | null = null;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        observed = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  let bitmap = { width: 0, height: 0 };
  vi.stubGlobal("createImageBitmap", async () => ({ ...bitmap, close() {} }));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage() {},
  } as unknown as CanvasRenderingContext2D);
  Object.defineProperties(window.screen, {
    width: { value: 430, configurable: true },
    height: { value: 932, configurable: true },
  });
  // The phone's view of the stream: the WebView's box, less the keyboard and the control row.
  const box = { width: 390, height: 700 };
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    const px = (value: string) => Number.parseFloat(value) || 0;
    const [left, top, width, height] =
      this instanceof HTMLCanvasElement
        ? [px(this.style.left), px(this.style.top), px(this.style.width), px(this.style.height)]
        : [0, 0, box.width, box.height];
    return { left, top, width, height, right: left + width, bottom: top + height } as DOMRect;
  });
  const posted: Array<{ type: string }> = [];
  window.ReactNativeWebView = { postMessage: (message) => posted.push(JSON.parse(message)) };

  start({
    access: { httpBase: "http://t.test/p", wsBase: "ws://t.test/p", query: {}, credentials: true },
    threadId: "thread",
    tabId: "tab",
    interactive: true,
    background: "#000",
    labels: {
      page: "Page",
      pageInput: "Page input",
      pictureInPictureNotReady: "Not ready",
      pictureInPictureUnavailable: "Unavailable",
    },
  });
  const canvas = document.querySelector("canvas")!;
  const resize = async (width: number, height: number) => {
    box.width = width;
    box.height = height;
    observed?.();
    await vi.advanceTimersByTimeAsync(150);
  };
  const socket = () => FakeSocket.all.at(-1)!;
  const control = (controller: string) =>
    socket().message(
      JSON.stringify({
        type: "control",
        canOperate: true,
        controller,
        generation: 1,
        dialog: null,
      }),
    );
  const paint = async (width: number, height: number) => {
    bitmap = { width, height };
    socket().message(new ArrayBuffer(1));
    await vi.advanceTimersByTimeAsync(0);
  };
  const frameBox = () => ({
    top: canvas.style.top,
    width: canvas.style.width,
    height: canvas.style.height,
  });
  return { canvas, resize, socket, control, paint, frameBox, posted };
}

describe("preview stream viewer", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    stop();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("keeps its connection, and so control, when taking control grows the view", async () => {
    const viewer = viewerFixture();
    await viewer.resize(390, 700);
    expect(FakeSocket.all).toHaveLength(1);
    // The cap is as tall as the screen, so height changes never reconnect.
    expect(viewer.socket().url.searchParams.get("maxHeight")).toBe("932");

    viewer.control("agent");
    command({ type: "takeControl" });
    viewer.control("you");
    // The control row hides once control is yours.
    await viewer.resize(390, 750);
    // The bar shrinks as the page scrolls down.
    await viewer.resize(390, 766);

    expect(FakeSocket.all).toHaveLength(1);
    expect(viewer.socket().inputs()).toEqual([
      { type: "takeControl" },
      { type: "resize", width: 390, height: 700 },
      { type: "resize", width: 390, height: 750 },
      { type: "resize", width: 390, height: 766 },
    ]);
  });

  it("reconnects for a wider view, such as turning the phone", async () => {
    const viewer = viewerFixture();
    await viewer.resize(390, 700);
    await viewer.resize(844, 390);
    expect(FakeSocket.all).toHaveLength(2);
    expect(viewer.socket().url.searchParams.get("maxWidth")).toBe("844");
  });

  it("keeps the page's scale and top while the keyboard opens and closes", async () => {
    const viewer = viewerFixture();
    await viewer.resize(390, 700);
    viewer.control("you");
    await viewer.paint(780, 1400);
    expect(viewer.frameBox()).toEqual({ top: "0px", width: "390px", height: "700px" });

    // The keyboard takes the bottom half; the old frame keeps its scale until the page reflows.
    await viewer.resize(390, 350);
    expect(viewer.frameBox()).toEqual({ top: "0px", width: "390px", height: "700px" });
    expect(viewer.socket().inputs().at(-1)).toEqual({ type: "resize", width: 390, height: 350 });
    await viewer.paint(780, 700);
    expect(viewer.frameBox()).toEqual({ top: "0px", width: "390px", height: "350px" });

    await viewer.resize(390, 700);
    expect(viewer.frameBox()).toEqual({ top: "0px", width: "390px", height: "350px" });
    await viewer.paint(780, 1400);
    expect(viewer.frameBox()).toEqual({ top: "0px", width: "390px", height: "700px" });
  });

  it("keeps a fixed viewport's scale while the height changes, and rescales for a new width", async () => {
    const viewer = viewerFixture();
    await viewer.resize(390, 700);
    viewer.control("you");
    // A phone preset taller than the view.
    await viewer.paint(780, 1600);
    expect(viewer.frameBox()).toEqual({ top: "0px", width: "341.25px", height: "700px" });
    await viewer.resize(390, 350);
    expect(viewer.frameBox()).toEqual({ top: "0px", width: "341.25px", height: "700px" });
    // The bar shrinks; a fixed viewport doesn't reflow, so the same frame keeps its scale.
    await viewer.resize(390, 766);
    expect(viewer.frameBox()).toEqual({ top: "0px", width: "341.25px", height: "700px" });

    await viewer.resize(844, 390);
    await viewer.paint(780, 1600);
    expect(viewer.frameBox()).toEqual({ top: "0px", width: "190.125px", height: "390px" });
  });

  it("maps a tap through the frame's box to page coordinates", async () => {
    const viewer = viewerFixture();
    await viewer.resize(390, 700);
    viewer.control("you");
    viewer.socket().message(JSON.stringify({ type: "viewport", width: 390, height: 700 }));
    await viewer.paint(780, 1400);
    await viewer.resize(390, 350);
    const touch = (type: string, clientY: number) =>
      viewer.canvas.dispatchEvent(
        Object.assign(new Event(type, { cancelable: true }), {
          pointerId: 1,
          pointerType: "touch",
          isPrimary: true,
          clientX: 100,
          clientY,
        }),
      );
    touch("pointerdown", 200);
    touch("pointerup", 200);
    expect(viewer.socket().inputs()).toContainEqual(
      expect.objectContaining({ type: "mouse", action: "down", x: 100, y: 200 }),
    );
  });

  it("types a paste into the page whole", async () => {
    const viewer = viewerFixture();
    await viewer.resize(390, 700);
    viewer.control("you");
    const paste = Object.assign(new Event("paste", { cancelable: true }), {
      clipboardData: { getData: (type: string) => (type === "text/plain" ? "p4ss​w0rd" : "") },
    });
    document.querySelector("textarea")!.dispatchEvent(paste);
    expect(paste.defaultPrevented).toBe(true);
    expect(viewer.socket().inputs().at(-1)).toEqual({ type: "text", text: "p4ss​w0rd" });
  });

  describe("sign-in", () => {
    const fill = {
      type: "login",
      requestId: "r1",
      origin: "https://login.example.test",
      password: "made-up",
    } as const;
    const answers = (posted: Array<{ type: string }>) =>
      posted.filter((message) => message.type === "login");

    it("sends a sign-in on the stream and passes on the server's answer", async () => {
      const viewer = viewerFixture();
      await viewer.resize(390, 700);
      viewer.control("you");
      login(fill);
      expect(viewer.socket().inputs().at(-1)).toEqual(fill);
      viewer.socket().message(
        JSON.stringify({
          type: "login",
          requestId: "r1",
          result: { outcome: "filled", filled: ["password"] },
        }),
      );
      expect(answers(viewer.posted)).toEqual([
        {
          type: "login",
          requestId: "r1",
          result: { outcome: "filled", filled: ["password"] },
        },
      ]);
    });

    it("says at once when it could not send, and why", async () => {
      const viewer = viewerFixture();
      await viewer.resize(390, 700);
      login(fill);
      viewer.control("agent");
      login({ ...fill, requestId: "r2" });
      stop();
      login({ ...fill, requestId: "r3" });
      expect(viewer.socket().inputs()).not.toContainEqual(expect.objectContaining(fill));
      expect(answers(viewer.posted)).toEqual([
        { type: "login", requestId: "r1", result: { outcome: "notSent" } },
        { type: "login", requestId: "r2", result: { outcome: "notInControl" } },
        { type: "login", requestId: "r3", result: { outcome: "notSent" } },
      ]);
    });

    it("reports a sign-in the connection dropped under, once", async () => {
      const viewer = viewerFixture();
      await viewer.resize(390, 700);
      viewer.socket().dispatchEvent(new Event("open"));
      viewer.control("you");
      login(fill);
      viewer.socket().dispatchEvent(new CloseEvent("close", { code: 1006 }));
      // A late answer from the old connection changes nothing.
      viewer
        .socket()
        .message(
          JSON.stringify({ type: "login", requestId: "r1", result: { outcome: "noField" } }),
        );
      expect(answers(viewer.posted)).toEqual([
        { type: "login", requestId: "r1", result: { outcome: "connectionLost" } },
      ]);
    });

    const pointer = (
      viewer: ReturnType<typeof viewerFixture>,
      type: string,
      clientX: number,
      clientY: number,
      pointerType = "touch",
    ) =>
      viewer.canvas.dispatchEvent(
        Object.assign(new Event(type, { cancelable: true }), {
          pointerId: 1,
          pointerType,
          isPrimary: true,
          button: 0,
          buttons: type === "pointerdown" ? 1 : 0,
          clientX,
          clientY,
        }),
      );
    const placeTaps = (posted: Array<{ type: string }>) =>
      posted.filter((message) => message.type === "placeTap");
    const pageInput = (viewer: ReturnType<typeof viewerFixture>) =>
      viewer
        .socket()
        .inputs()
        .filter((input) => input.type === "mouse" || input.type === "probe");
    const shown = async () => {
      const viewer = viewerFixture();
      await viewer.resize(390, 700);
      viewer.socket().message(JSON.stringify({ type: "viewport", width: 390, height: 700 }));
      await viewer.paint(780, 1400);
      return viewer;
    };

    it("in place mode sends a tap to the sheet with the frame it was on, never to the page", async () => {
      const viewer = await shown();
      viewer.control("you");
      placeMode(true);
      pointer(viewer, "pointerdown", 100, 200);
      pointer(viewer, "pointerup", 100, 200);
      await viewer.paint(780, 1400);
      pointer(viewer, "pointerdown", 50, 60);
      pointer(viewer, "pointerup", 50, 60);
      // A mouse click places too.
      pointer(viewer, "pointerdown", 20, 30, "mouse");
      pointer(viewer, "pointerup", 20, 30, "mouse");
      expect(placeTaps(viewer.posted)).toEqual([
        { type: "placeTap", x: 100, y: 200, frame: 1 },
        { type: "placeTap", x: 50, y: 60, frame: 2 },
        { type: "placeTap", x: 20, y: 30, frame: 2 },
      ]);
      expect(pageInput(viewer), "no click and no probe reached the page").toEqual([]);

      placeMode(false);
      pointer(viewer, "pointerdown", 100, 200);
      pointer(viewer, "pointerup", 100, 200);
      expect(placeTaps(viewer.posted)).toHaveLength(3);
      expect(pageInput(viewer)).toContainEqual(
        expect.objectContaining({ type: "mouse", action: "down", x: 100, y: 200 }),
      );
    });

    it("in place mode takes a drag for no tap, with control or without it", async () => {
      const viewer = await shown();
      placeMode(true);
      pointer(viewer, "pointerdown", 100, 200);
      pointer(viewer, "pointermove", 100, 260);
      pointer(viewer, "pointerup", 100, 260);
      expect(placeTaps(viewer.posted)).toEqual([]);
      // Without control a tap still goes to the sheet, which hears the server refuse it.
      pointer(viewer, "pointerdown", 100, 200);
      pointer(viewer, "pointerup", 100, 200);
      expect(placeTaps(viewer.posted)).toEqual([{ type: "placeTap", x: 100, y: 200, frame: 1 }]);
      expect(pageInput(viewer)).toEqual([]);
    });

    it("names no frame for a tap on a picture drawn for another size than the page now is", async () => {
      const viewer = await shown();
      // The phone turned: the server's new viewport arrives before a frame of it.
      viewer.socket().message(JSON.stringify({ type: "viewport", width: 700, height: 390 }));
      placeMode(true);
      pointer(viewer, "pointerdown", 100, 200);
      pointer(viewer, "pointerup", 100, 200);
      expect(placeTaps(viewer.posted)).toEqual([
        expect.objectContaining({ type: "placeTap", frame: 0 }),
      ]);
      await viewer.paint(1400, 780);
      pointer(viewer, "pointerdown", 100, 200);
      pointer(viewer, "pointerup", 100, 200);
      expect(placeTaps(viewer.posted)[1]).toEqual(expect.objectContaining({ frame: 2 }));

      // A zoom keeps the shape but not the size the old picture maps by.
      viewer.socket().message(JSON.stringify({ type: "viewport", width: 350, height: 195 }));
      pointer(viewer, "pointerdown", 100, 200);
      pointer(viewer, "pointerup", 100, 200);
      expect(placeTaps(viewer.posted)[2]).toEqual(expect.objectContaining({ frame: 0 }));
      await viewer.paint(1400, 780);
      pointer(viewer, "pointerdown", 100, 200);
      pointer(viewer, "pointerup", 100, 200);
      expect(placeTaps(viewer.posted)[3]).toEqual(expect.objectContaining({ frame: 3 }));

      // A frame still decoding as the size changes was drawn for the old one.
      viewer.socket().message(new ArrayBuffer(1));
      viewer.socket().message(JSON.stringify({ type: "viewport", width: 700, height: 390 }));
      await vi.advanceTimersByTimeAsync(0);
      pointer(viewer, "pointerdown", 100, 200);
      pointer(viewer, "pointerup", 100, 200);
      expect(placeTaps(viewer.posted)[4]).toEqual(expect.objectContaining({ frame: 0 }));
      await viewer.paint(1400, 780);
      pointer(viewer, "pointerdown", 100, 200);
      pointer(viewer, "pointerup", 100, 200);
      expect(placeTaps(viewer.posted)[5]).toEqual(expect.objectContaining({ frame: 5 }));
    });

    it("names no frame for a tap on one shown before the connection changed", async () => {
      const viewer = await shown();
      viewer.socket().dispatchEvent(new Event("open"));
      viewer.socket().dispatchEvent(new CloseEvent("close", { code: 1006 }));
      placeMode(true);
      pointer(viewer, "pointerdown", 100, 200);
      pointer(viewer, "pointerup", 100, 200);
      expect(placeTaps(viewer.posted)).toEqual([{ type: "placeTap", x: 100, y: 200, frame: 0 }]);
    });
  });
});
