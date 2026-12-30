import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createFieldRevealScroll, fieldRevealDelta } from "./fieldReveal";

describe("fieldRevealDelta", () => {
  const room = { top: 116, bottom: 520 };

  it("leaves a field alone that shows", () => {
    expect(fieldRevealDelta({ top: 200, bottom: 280 }, room)).toBe(0);
    expect(fieldRevealDelta({ top: 128, bottom: 508 }, room)).toBe(0);
  });

  it("brings one back from behind the header or the keyboard, no further than it must", () => {
    expect(fieldRevealDelta({ top: 40, bottom: 120 }, room)).toBe(-88);
    expect(fieldRevealDelta({ top: 500, bottom: 580 }, room)).toBe(72);
  });

  it("shows the input, not its label, where both don't fit", () => {
    const low = { top: 100, bottom: 170 };
    for (const field of [
      { top: 60, bottom: 142 },
      { top: 200, bottom: 282 },
    ]) {
      expect(field.bottom - fieldRevealDelta(field, low)).toBe(158);
    }
  });
});

interface ListHandle {
  scrollToOffset(params: { offset: number; animated: boolean }): Promise<void>;
  anchorVisibleContent(): unknown;
}

interface ListInternals {
  createImperativeHandle(ctx: unknown): ListHandle;
  onScroll(ctx: unknown, event: unknown): void;
  prepareMVCP(ctx: unknown, dataChanged: boolean): (() => void) | undefined;
  ScheduledWork: new () => object;
  ScrollAdjustHandler: new (ctx: unknown) => object;
}

// How the list ends one scroll for the next is internal to the patched bundle, so this runs that code.
function loadList(): ListInternals {
  const require = NodeModule.createRequire(import.meta.url);
  const path = NodePath.join(
    NodePath.dirname(require.resolve("@legendapp/list/react-native")),
    "react-native.js",
  );
  const source = `${NodeFS.readFileSync(path, "utf8")}
module.exports.internals = { createImperativeHandle, onScroll, prepareMVCP, ScheduledWork, ScrollAdjustHandler };`;
  const inert: object = new Proxy(function () {}, {
    get: (_target, key) => (key === Symbol.toPrimitive ? () => "" : inert),
    apply: () => inert,
    construct: () => inert,
  });
  const reactNative = new Proxy(
    { Platform: { OS: "ios" }, AccessibilityInfo: {} },
    { get: (object, key) => (key in object ? Reflect.get(object, key) : inert) },
  );
  const module = { exports: {} as { internals?: ListInternals } };
  NodeVM.compileFunction(source, ["exports", "require", "module"], { filename: path })(
    module.exports,
    (id: string) => (id === "react-native" ? reactNative : inert),
    module,
  );
  if (!module.exports.internals) throw new Error(`list internals not found in ${path}`);
  return module.exports.internals;
}

const { createImperativeHandle, onScroll, prepareMVCP, ScheduledWork, ScrollAdjustHandler } =
  loadList();

/** The folded phone's feed, at its end with the keyboard up: a message, and the card below it. */
function createFeed() {
  const native = { offset: 378, target: undefined as number | undefined };
  const values = new Map<string, unknown>([
    ["readyToRender", true],
    ["totalSize", 710],
    ["isFollowingEnd", true],
  ]);
  const moveTo = (offset: number) => {
    native.offset = offset;
    onScroll(ctx, {
      nativeEvent: {
        contentOffset: { x: 0, y: offset },
        contentSize: { width: 400, height: 710 },
        layoutMeasurement: { width: 400, height: 678 },
      },
    });
  };
  let adjusted = 0;
  const onAdjust = (adjust: number) => {
    // The native scroll view moves its offset by as much, which ends a scroll that still runs.
    native.offset += adjust - adjusted;
    native.target = undefined;
    adjusted = adjust;
  };
  const state: Record<string, unknown> = {
    didFinishInitialScroll: true,
    didContainersLayout: true,
    hasScrolled: true,
    scroll: native.offset,
    scrollPending: native.offset,
    lastNativeScroll: native.offset,
    scrollLength: 678,
    scrollHistory: [],
    averageSizes: {},
    idCache: [],
    idsInView: ["message", "card"],
    indexByKey: new Map([
      ["message", 0],
      ["card", 1],
    ]),
    positions: [0, 90],
    sizes: new Map([
      ["message", 90],
      ["card", 620],
    ]),
    sizesKnown: new Map([
      ["message", 90],
      ["card", 620],
    ]),
    scheduledWork: new ScheduledWork(),
    refScroller: {
      current: {
        scrollTo: ({ y, animated }: { y: number; animated: boolean }) => {
          native.target = animated ? y : undefined;
          if (!animated) native.offset = y;
        },
      },
    },
    // Every scroll event makes the list work out its rows again, and its anchor with them.
    triggerCalculateItemsInView: (params?: { doMVCP?: boolean }) => {
      if (params?.doMVCP) prepareMVCP(ctx, false)?.();
    },
    props: {
      data: ["message", "card"],
      keyExtractor: (id: string) => id,
      contentInset: { top: 107, bottom: 346 },
      maintainVisibleContentPosition: { data: true, size: true },
      maintainScrollAtEndThreshold: 0,
      onEndReachedThreshold: 0.5,
      onStartReachedThreshold: 0.5,
    },
  };
  const ctx = {
    values,
    listeners: new Map([["scrollAdjust", new Set([onAdjust])]]),
    scrollAxisGap: 0,
    state,
  };
  state.scrollAdjustHandler = new ScrollAdjustHandler(ctx);
  return {
    native,
    list: createImperativeHandle(ctx),
    /** Lets the running scroll come `share` of the way, as one scroll event. */
    glide: async (share: number) => {
      if (native.target !== undefined) {
        moveTo(native.offset + (native.target - native.offset) * share);
      }
      await vi.advanceTimersByTimeAsync(16);
    },
  };
}

describe("createFieldRevealScroll", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("requestAnimationFrame", (run: () => void) => setTimeout(run, 16));
    vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("brings the field into sight when the keyboard reports itself while a reveal still runs", async () => {
    const feed = createFeed();
    const hold = vi.spyOn(feed.list, "anchorVisibleContent");
    const scroll = createFieldRevealScroll();
    const reveal = () => scroll(feed.list, { offset: 133, animated: true }, () => true);

    // The keyboard's news can overtake the field's focus, which then reveals at once ...
    void reveal();
    await feed.glide(0.3);
    await feed.glide(0.5);
    // ... and `keyboardDidShow` reveals again.
    const last = reveal();
    for (const share of [0.3, 0.5, 0.7, 1]) await feed.glide(share);
    await vi.advanceTimersByTimeAsync(2_000);
    await last;

    expect(feed.native.offset).toBe(133);
    expect(hold, "only the last reveal holds the feed").toHaveBeenCalledOnce();
  });
});
