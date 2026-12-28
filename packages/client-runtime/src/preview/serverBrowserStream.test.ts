import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { PREVIEW_STREAM_UNAVAILABLE_CLOSE_CODE } from "@t3tools/contracts/preview";

import {
  createPreviewStreamClient,
  PREVIEW_STREAM_CONTROL_GRACE_MS,
  retainPreviewStreamControl,
  type PreviewStreamControl,
} from "./serverBrowserStream.ts";

class FakeSocket extends EventTarget {
  static readonly OPEN = 1;
  static current: FakeSocket;
  readyState = 1;
  binaryType = "";
  readonly sent: string[] = [];
  readonly url: string;
  constructor(url: string) {
    super();
    this.url = url;
    FakeSocket.current = this;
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
  control(value: PreviewStreamControl) {
    this.message(JSON.stringify({ type: "control", ...value }));
  }
}

const target = {
  access: {
    httpBase: "http://preview.test/api/preview-stream",
    wsBase: "ws://preview.test/api/preview-stream",
    query: {},
    credentials: true,
  },
  threadId: "thread",
  tabId: "tab",
  maxWidth: 800,
  maxHeight: 600,
};

describe("preview stream control", () => {
  beforeEach(() => vi.stubGlobal("WebSocket", FakeSocket));
  afterEach(() => vi.unstubAllGlobals());
  const connect = () => {
    const onFrame = vi.fn();
    const onControl = vi.fn();
    const client = createPreviewStreamClient(target, {
      onFrame,
      onControl,
      onViewport: vi.fn(),
      onConnectedChange: vi.fn(),
      onUnauthorized: vi.fn(),
    });
    return { client, socket: FakeSocket.current, onFrame, onControl };
  };
  const agent: PreviewStreamControl = {
    canOperate: true,
    controller: "agent",
    generation: 1,
    dialog: null,
  };

  it("pauses and resumes frame streaming regardless of control and syncs pause across open/reconnect", () => {
    vi.useFakeTimers();
    try {
      const onFrame = vi.fn();
      const client = createPreviewStreamClient(
        { ...target, paused: true },
        {
          onFrame,
          onControl: vi.fn(),
          onViewport: vi.fn(),
          onConnectedChange: vi.fn(),
          onUnauthorized: vi.fn(),
        },
      );
      const firstSocket = FakeSocket.current;
      expect(new URL(firstSocket.url).searchParams.get("paused")).toBe("true");
      firstSocket.readyState = 0; // CONNECTING
      client.setPaused(false);
      expect(firstSocket.sent).toEqual([]);
      firstSocket.readyState = FakeSocket.OPEN;
      firstSocket.dispatchEvent(new Event("open"));
      expect(firstSocket.sent).toEqual(['{"type":"resume"}']);

      // Read-only / non-controlling viewers can pause and resume their own stream.
      firstSocket.control({ ...agent, canOperate: false });
      client.setPaused(true);
      expect(firstSocket.sent).toEqual(['{"type":"resume"}', '{"type":"pause"}']);

      // In-flight binary frames arriving while paused are acked without painting.
      firstSocket.message(new ArrayBuffer(4));
      expect(onFrame).not.toHaveBeenCalled();
      expect(firstSocket.sent).toEqual(['{"type":"resume"}', '{"type":"pause"}', '{"type":"ack"}']);

      // Reconnecting while paused includes paused=true on the new WebSocket URL.
      firstSocket.dispatchEvent(Object.assign(new Event("close"), { code: 1012 }));
      vi.advanceTimersByTime(500);
      expect(FakeSocket.current).not.toBe(firstSocket);
      expect(new URL(FakeSocket.current.url).searchParams.get("paused")).toBe("true");
      client.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("changes the frame cap in place only on a server that supports it", () => {
    vi.useFakeTimers();
    try {
      const { client, socket } = connect();
      socket.control(agent);
      // An older server never says it supports the message, so the caller must reconnect.
      expect(client.setFrameCap(1200, 900)).toBe(false);
      expect(socket.sent).toEqual([]);

      socket.message(JSON.stringify({ type: "frameCapSupported" }));
      expect(client.setFrameCap(1600, 1200)).toBe(true);
      expect(socket.sent).toEqual(['{"type":"frameCap","maxWidth":1600,"maxHeight":1200}']);
      expect(client.setFrameCap(1600, 1200)).toBe(true);
      expect(socket.sent).toHaveLength(1);

      socket.dispatchEvent(Object.assign(new Event("close"), { code: 1012 }));
      vi.advanceTimersByTime(500);
      const params = new URL(FakeSocket.current.url).searchParams;
      expect([params.get("maxWidth"), params.get("maxHeight")]).toEqual(["1600", "1200"]);
      // Support is per connection.
      expect(client.setFrameCap(1800, 1300)).toBe(false);
      client.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("paints the latest frame an older server sent while paused on resume, never across reconnects", () => {
    vi.useFakeTimers();
    try {
      const { client, socket, onFrame } = connect();
      const frame = (value: number) => new Uint8Array([value]).buffer;
      const first = frame(1);
      socket.message(first);
      client.setPaused(true);
      // An older server ignores pause and keeps streaming; every frame is still acked.
      socket.message(frame(9));
      const second = frame(2);
      socket.message(second);
      expect(onFrame).toHaveBeenCalledTimes(1);
      expect(socket.sent.filter((sent) => sent === '{"type":"ack"}')).toHaveLength(3);
      client.setPaused(false);
      // Each image counts where it came on the connection, painted at once or on resume.
      expect(onFrame).toHaveBeenNthCalledWith(2, second, 3);
      client.setPaused(true);
      client.setPaused(false);
      expect(onFrame).toHaveBeenCalledTimes(2);

      client.setPaused(true);
      socket.message(frame(3));
      socket.dispatchEvent(Object.assign(new Event("close"), { code: 1012 }));
      vi.advanceTimersByTime(500);
      client.setPaused(false);
      expect(onFrame).toHaveBeenCalledTimes(2);

      client.setPaused(true);
      FakeSocket.current.message(frame(4));
      client.stop();
      client.setPaused(false);
      expect(onFrame).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps read-only frames flowing while refusing takeover and every mutation", () => {
    const { client, socket, onFrame } = connect();
    socket.control({ ...agent, canOperate: false });
    const frame = new ArrayBuffer(3);
    socket.message(frame);
    expect(onFrame).toHaveBeenCalledWith(frame, 1);
    expect(client.send({ type: "takeControl" })).toBe(false);
    expect(client.send({ type: "resize", width: 390, height: 844 })).toBe(false);
    expect(client.send({ type: "reload" })).toBe(false);
    expect(socket.sent).toEqual(['{"type":"ack"}']);
    client.stop();
  });

  it("revokes input immediately on release and exposes pending dialog state", () => {
    const { client, socket, onControl } = connect();
    const owned = {
      ...agent,
      controller: "you" as const,
      dialog: { type: "prompt", message: "Name?", defaultValue: "initial" },
    };
    socket.control(owned);
    expect(onControl).toHaveBeenLastCalledWith(owned);
    expect(client.send({ type: "dialog", accept: true, promptText: "answer" })).toBe(true);
    expect(client.send({ type: "releaseControl" })).toBe(true);
    socket.control({ ...agent, generation: 2 });
    expect(client.send({ type: "text", text: "late input" })).toBe(false);
    expect(client.send({ type: "dialog", accept: false })).toBe(false);
    client.stop();
  });
});

describe("preview stream downloads", () => {
  beforeEach(() => vi.stubGlobal("WebSocket", FakeSocket));
  afterEach(() => vi.unstubAllGlobals());

  it("reports why the server's browser cannot start and does not reconnect", () => {
    vi.useFakeTimers();
    try {
      const onUnavailable = vi.fn();
      const onUnauthorized = vi.fn();
      createPreviewStreamClient(target, {
        onFrame: vi.fn(),
        onControl: vi.fn(),
        onViewport: vi.fn(),
        onConnectedChange: vi.fn(),
        onUnauthorized,
        onUnavailable,
      });
      const socket = FakeSocket.current;
      const reason = "T3 is installing its headless browser (unpacking). Try again in a minute.";
      socket.message(JSON.stringify({ type: "unavailable", message: reason }));
      socket.dispatchEvent(
        Object.assign(new Event("close"), {
          code: PREVIEW_STREAM_UNAVAILABLE_CLOSE_CODE,
          reason: "truncated",
        }),
      );
      vi.advanceTimersByTime(10_000);
      expect(onUnavailable).toHaveBeenCalledWith(reason);
      expect(onUnauthorized).not.toHaveBeenCalled();
      expect(FakeSocket.current).toBe(socket);
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers a download at a URL carrying the stream's ticket", () => {
    const onDownload = vi.fn();
    createPreviewStreamClient(
      {
        ...target,
        access: { ...target.access, query: { wsTicket: "ticket" }, credentials: false },
      },
      {
        onFrame: vi.fn(),
        onDownload,
        onViewport: vi.fn(),
        onConnectedChange: vi.fn(),
        onUnauthorized: vi.fn(),
      },
    );
    FakeSocket.current.message(
      JSON.stringify({ type: "download", id: "d1", fileName: "a b.csv", sizeBytes: 3 }),
    );
    expect(onDownload).toHaveBeenCalledExactlyOnceWith({
      fileName: "a b.csv",
      sizeBytes: 3,
      url: "http://preview.test/api/preview-stream/download?threadId=thread&tabId=tab&id=d1&wsTicket=ticket",
    });
  });
  it("reads a missing browser and its download size from the close reason", () => {
    const onHostSetup = vi.fn();
    createPreviewStreamClient(target, {
      onFrame: vi.fn(),
      onHostSetup,
      onViewport: vi.fn(),
      onConnectedChange: vi.fn(),
      onUnauthorized: vi.fn(),
    });
    FakeSocket.current.dispatchEvent(
      Object.assign(new Event("close"), {
        code: 4503,
        reason: JSON.stringify({ need: "download", command: "", bytes: 132_000_000 }),
      }),
    );
    expect(onHostSetup).toHaveBeenCalledExactlyOnceWith({
      need: "download",
      command: "",
      bytes: 132_000_000,
    });
  });
});

describe("retainPreviewStreamControl", () => {
  const control = (controller: PreviewStreamControl["controller"]): PreviewStreamControl => ({
    canOperate: true,
    controller,
    generation: 1,
    dialog: null,
  });
  const follow = (
    steps: ReadonlyArray<readonly [PreviewStreamControl | null, number, string?]>,
  ): boolean[] => {
    let held: Parameters<typeof retainPreviewStreamControl>[0] = null;
    return steps.map(([next, now, tabId = "tab"]) => {
      const result = retainPreviewStreamControl(held, tabId, next, now);
      held = result.held;
      return result.retake;
    });
  };

  it("takes control back when the stream that held it returns", () => {
    // Holding control, the app leaves to copy a password; the new stream starts with the agent.
    expect(
      follow([
        [control("you"), 0],
        [null, 1_000],
        [null, 2_000],
        [control("agent"), 30_000],
      ]),
    ).toEqual([false, false, false, true]);
    expect(
      follow([
        [control("you"), 0],
        [null, 0],
        [control("unclaimed"), 5_000],
      ]),
    ).toEqual([false, false, true]);
  });

  it("measures the grace from when the stream dropped, not from when control was taken", () => {
    const dropped = 10 * PREVIEW_STREAM_CONTROL_GRACE_MS;
    expect(
      follow([
        [control("you"), 0],
        [null, dropped],
        [control("agent"), dropped + PREVIEW_STREAM_CONTROL_GRACE_MS],
      ]),
    ).toEqual([false, false, true]);
    expect(
      follow([
        [control("you"), 0],
        [null, dropped],
        [control("agent"), dropped + PREVIEW_STREAM_CONTROL_GRACE_MS + 1],
      ]),
    ).toEqual([false, false, false]);
  });

  it("leaves control alone after a release, to another viewer, on another tab, or read-only", () => {
    // Releasing control while connected hands it to the agent without the stream dropping.
    expect(
      follow([
        [control("you"), 0],
        [control("agent"), 1],
        [null, 2],
        [control("agent"), 3],
      ]),
    ).toEqual([false, false, false, false]);
    expect(
      follow([
        [control("you"), 0],
        [null, 1],
        [control("another-viewer"), 2],
      ]),
    ).toEqual([false, false, false]);
    expect(
      follow([
        [control("you"), 0],
        [null, 1],
        [control("agent"), 2, "other"],
      ]),
    ).toEqual([false, false, false]);
    expect(
      follow([
        [control("you"), 0],
        [null, 1],
        [{ ...control("agent"), canOperate: false }, 2],
      ]),
    ).toEqual([false, false, false]);
    // A stream that never held control has nothing to take back.
    expect(
      follow([
        [null, 0],
        [control("agent"), 1],
      ]),
    ).toEqual([false, false]);
  });

  it("waits out the old connection a reconnect still sees holding control", () => {
    expect(
      follow([
        [control("you"), 0],
        [null, 1],
        [control("another-viewer"), 2],
        [control("agent"), 3],
      ]),
    ).toEqual([false, false, false, true]);
  });

  it("keeps a release through late updates and a dropped stream", () => {
    let held: Parameters<typeof retainPreviewStreamControl>[0] = "released";
    const steps: Array<readonly [PreviewStreamControl | null, number]> = [
      [control("you"), 1],
      [null, 2],
      [control("agent"), 3],
    ];
    expect(
      steps.map(([next, now]) => {
        const result = retainPreviewStreamControl(held, "tab", next, now);
        held = result.held;
        return result.retake;
      }),
    ).toEqual([false, false, false]);
    expect(held).toBeNull();
  });

  it("takes control back only once", () => {
    expect(
      follow([
        [control("you"), 0],
        [null, 1],
        [control("agent"), 2],
        [control("agent"), 3],
      ]),
    ).toEqual([false, false, true, false]);
  });
});

describe("preview stream sign-in", () => {
  beforeEach(() => vi.stubGlobal("WebSocket", FakeSocket));
  afterEach(() => vi.unstubAllGlobals());
  const connect = () => {
    const onLogin = vi.fn();
    const client = createPreviewStreamClient(target, {
      onFrame: vi.fn(),
      onLogin,
      onViewport: vi.fn(),
      onConnectedChange: vi.fn(),
      onUnauthorized: vi.fn(),
    });
    return { client, socket: FakeSocket.current, onLogin };
  };
  const login = {
    type: "login",
    requestId: "r1",
    origin: "https://login.example.test",
    password: "made-up",
  } as const;

  it("sends a sign-in only while this viewer holds control", () => {
    const { client, socket } = connect();
    expect(client.send(login)).toBe(false);
    socket.control({ canOperate: true, controller: "agent", generation: 1, dialog: null });
    expect(client.send(login)).toBe(false);
    socket.control({ canOperate: true, controller: "you", generation: 2, dialog: null });
    expect(client.send(login)).toBe(true);
    expect(socket.sent.map((value) => JSON.parse(value))).toEqual([login]);
  });

  it("passes on the server's answers and drops malformed ones", () => {
    const { socket, onLogin } = connect();
    const answer = (requestId: unknown, result: unknown) =>
      socket.message(JSON.stringify({ type: "login", requestId, result }));
    answer("r1", { outcome: "site", origin: "https://login.example.test" });
    answer("r2", { outcome: "site", origin: null });
    answer("r3", { outcome: "filled", filled: ["password", "username", "other"] });
    answer("r4", { outcome: "siteChanged", origin: "https://other.test" });
    answer("r5", { outcome: "crossSiteFrame", origin: "" });
    answer("r6", { outcome: "noField" });
    answer("r7", { outcome: "notInControl" });
    answer("r8", { outcome: "failed" });
    answer("r9", { outcome: "placed", kind: "password", field: "password" });
    answer("r10", { outcome: "wrongField", field: "newPassword" });
    answer("r11", { outcome: "siteChanged", origin: "https://other.test", typed: true });
    answer("r12", { outcome: "siteChanged", origin: "", typed: "yes" });
    answer("r13", { outcome: "filled", filled: [], refused: ["oneTimeCode", "x"] });
    answer("r14", { outcome: "notField" });
    answer("r15", { outcome: "moved" });
    answer("r16", { outcome: "refused" });
    answer("bad", { outcome: "siteChanged" });
    answer("bad", { outcome: "unsure", unsure: ["username"] });
    answer("bad", { outcome: "filled" });
    answer("bad", { outcome: "placed", kind: "password", field: "textarea" });
    answer("bad", { outcome: "placed", kind: "pin", field: "text" });
    answer("bad", { outcome: "wrongField", field: "text" });
    answer("bad", { outcome: "unknown" });
    answer(7, { outcome: "noField" });
    expect(onLogin.mock.calls).toEqual([
      ["r1", { outcome: "site", origin: "https://login.example.test" }],
      ["r2", { outcome: "site", origin: null }],
      ["r3", { outcome: "filled", filled: ["username", "password"] }],
      ["r4", { outcome: "siteChanged", origin: "https://other.test" }],
      ["r5", { outcome: "crossSiteFrame", origin: "" }],
      ["r6", { outcome: "noField" }],
      ["r7", { outcome: "notInControl" }],
      ["r8", { outcome: "failed" }],
      ["r9", { outcome: "placed", kind: "password", field: "password" }],
      ["r10", { outcome: "wrongField", field: "newPassword" }],
      ["r11", { outcome: "siteChanged", origin: "https://other.test", typed: true }],
      ["r12", { outcome: "siteChanged", origin: "" }],
      ["r13", { outcome: "filled", filled: [], refused: ["oneTimeCode"] }],
      ["r14", { outcome: "notField" }],
      ["r15", { outcome: "moved" }],
      ["r16", { outcome: "refused" }],
    ]);
  });

  it("counts the images each connection gets, which a tap names, and sends a place in control", () => {
    vi.useFakeTimers();
    try {
      const onFrame = vi.fn();
      const client = createPreviewStreamClient(target, {
        onFrame,
        onViewport: vi.fn(),
        onConnectedChange: vi.fn(),
        onUnauthorized: vi.fn(),
      });
      const socket = FakeSocket.current;
      socket.message(new ArrayBuffer(0));
      socket.message(new ArrayBuffer(2));
      socket.message(new ArrayBuffer(0));
      socket.message(new ArrayBuffer(3));
      expect(onFrame.mock.calls.map(([, frame]) => frame)).toEqual([1, 2]);
      // A new connection's server counts afresh, and so does the viewer.
      socket.dispatchEvent(Object.assign(new Event("close"), { code: 1012 }));
      vi.advanceTimersByTime(500);
      FakeSocket.current.message(new ArrayBuffer(4));
      expect(onFrame.mock.calls.map(([, frame]) => frame)).toEqual([1, 2, 1]);

      const placeRequest = {
        type: "loginPlace",
        requestId: "p1",
        origin: "https://login.example.test",
        kind: "password",
        x: 12,
        y: 34,
        frame: 1,
        value: "made-up",
      } as const;
      expect(client.send(placeRequest)).toBe(false);
      FakeSocket.current.control({
        canOperate: true,
        controller: "you",
        generation: 1,
        dialog: null,
      });
      expect(client.send(placeRequest)).toBe(true);
      expect(JSON.parse(FakeSocket.current.sent.at(-1)!)).toEqual(placeRequest);
      client.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
