// oxlint-disable effecttsgo/node-builtin-import -- Tests a program that has only what Node has.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, assert, describe, it } from "vite-plus/test";

import {
  beside,
  changed,
  compare,
  decodePng,
  encodePng,
  type Picture,
  wordsOf,
} from "./compare.ts";

const WHITE = 255;
/** A screen, white but for the boxes `[x, y, width, height]`. */
const screen = (
  boxes: ReadonlyArray<readonly [number, number, number, number]> = [],
  width = 600,
  height = 900,
): Picture => {
  const rgb = new Uint8Array(width * height * 3).fill(WHITE);
  for (const [left, top, across, down] of boxes) {
    for (let y = top; y < top + down; y++)
      rgb.fill(0, (y * width + left) * 3, (y * width + left + across) * 3);
  }
  return { width, height, rgb };
};

const snapshot = (...lines: ReadonlyArray<string>) =>
  ["device run-duo · front io.github.example", "app io.github.example:", ...lines].join("\n");

describe("a picture", () => {
  it("is read as it was written", () => {
    const one = screen([[3, 5, 40, 60]], 61, 83);
    assert.deepEqual(decodePng(encodePng(one)), one);
  });

  it("is refused when it is cut short or no screenshot", () => {
    const png = encodePng(screen([], 20, 20));
    assert.throws(() => decodePng(png.subarray(0, 60)));
    assert.throws(() => decodePng(Buffer.from("GIF89a")));
    const huge = Buffer.from(png);
    huge.writeUInt32BE(10_000_000, 16);
    assert.throws(() => decodePng(huge), "no such screenshot");
  });

  it("stands beside main's, small enough to be shown to an agent", () => {
    const upright = beside([screen([], 1206, 2622), screen([], 1206, 2622)]);
    assert.deepEqual([upright.width, upright.height], [603 * 2 + 24, 1311]);
    const wide = beside([screen([], 2853, 2007), screen([], 2853, 2007)]);
    assert.deepEqual([wide.width, wide.height], [951, 669 * 2 + 24]);
  });
});

describe("changed", () => {
  const age = [400, 100, 130, 36] as const;
  it("passes over ages, times of day, a cursor and a scroll bar", () => {
    const cursor = [60, 300, 6, 80] as const;
    const bar = [590, 50, 8, 700] as const;
    assert.isNull(changed(screen([age]), screen([cursor, bar, [400, 200, 160, 40]])));
  });

  it("sees an icon, a longer line of text, and another size", () => {
    assert.isNumber(changed(screen(), screen([[48, 48, 72, 72]])));
    assert.isNumber(changed(screen(), screen([[48, 96, 300, 36]])));
    assert.isNumber(changed(screen(), screen([], 600, 901)));
  });
});

describe("wordsOf", () => {
  it("leaves out what is another in each walk, and keeps the app's words", () => {
    const before = snapshot(
      '@e80 element "Order the seeds, 9m" (201,189)',
      '@e81 text "12:11\u202fAM" (20,30)',
      '@e318 button "I" (78,396)',
      '@e292 key "Q" (28,453)',
      '@e9 text "9:4l" [ocr] (1,2)',
      "app com.apple.Posters:",
      '@e182 text "9:41" (197,113)',
    );
    const now = snapshot(
      '@e7 element "Order the seeds, 1h" [covered] (201,240)',
      '@e8 text "1:54\u202fAM" (20,90)',
      "@e318 button (78,396)",
      '@e292 key "q" (28,453)',
    );
    assert.equal(wordsOf(before), wordsOf(now));
    assert.notEqual(wordsOf(before), wordsOf(now.replace("seeds", "bulbs")));
    // A button of the app's own can have one word too, with a keyboard on the screen or without.
    for (const keyboard of [[], ['@e292 key "q" (28,453)']]) {
      const button = snapshot('@e703 button "Voice" (152,253)', ...keyboard);
      assert.notEqual(wordsOf(button), wordsOf(button.replace("Voice", "Speech")));
    }
    // A label with a line break goes on in the next line.
    const broken = snapshot('@e1 text "Rain', '  is near" (1,2)', '@e2 text "Dry" (3,4)');
    assert.notEqual(wordsOf(broken), wordsOf(broken.replace("near", "far")));
    assert.notEqual(wordsOf(broken), wordsOf(broken.replace("Dry", "Wet")));
  });
});

describe("compare", () => {
  const folders: string[] = [];
  afterEach(() => {
    for (const folder of folders.splice(0)) NodeFS.rmSync(folder, { recursive: true });
  });
  const folder = () => {
    const made = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "iphone-compare-test-"));
    folders.push(made);
    return made;
  };
  const walk = (
    pictures: Readonly<Record<string, Picture | string>>,
    missed: ReadonlyArray<string> = [],
    words = "the same",
  ) => {
    const at = folder();
    for (const [name, picture] of Object.entries(pictures)) {
      const file = NodePath.join(at, `${name}.png`);
      NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
      NodeFS.writeFileSync(file, typeof picture === "string" ? picture : encodePng(picture));
      NodeFS.writeFileSync(file.replace(".png", ".txt"), snapshot(`@e1 text "${words}" (1,2)`));
    }
    const walked = { missed: missed.map((step) => ({ step, why: "why" })) };
    NodeFS.writeFileSync(NodePath.join(at, "walked.json"), JSON.stringify(walked));
    return at;
  };
  const told = (now: string, main: string) => {
    const out = folder();
    compare(now, main, out);
    const picture = (name: string) =>
      decodePng(NodeFS.readFileSync(NodePath.join(out, "differs", name)));
    return {
      picture,
      lines: NodeFS.readFileSync(NodePath.join(out, "differs.txt"), "utf8").trim().split("\n"),
      size: (name: string) => {
        const { width, height } = picture(name);
        return [width, height];
      },
    };
  };
  const box = [[48, 48, 72, 72]] as const;

  it("names failed steps first, then new ones, then changed ones, and puts main's beside each", () => {
    const main = walk({
      "duo-open/1-chats-light": screen(),
      "duo-open/1-chats-dark": screen(),
      "duo-open/2-card-light": screen(),
      "pro-upright/3-settings-light": screen(),
    });
    const now = walk(
      {
        "duo-open/1-chats-light": screen(box),
        "duo-open/1-chats-dark": screen(),
        // Main's page has another number.
        "pro-upright/4-settings-light": screen(box),
        "duo-open/3-new-dark": screen(),
        "duo-open/3-new-light": screen(),
        "duo-open/FAILED-2-card": screen(),
      },
      ["duo-open card"],
    );
    const { lines, size, picture } = told(now, main);
    assert.deepEqual(lines, [
      "5 of 6 pictures aren't as in main's last walk",
      "failed duo-open/FAILED-2-card.png",
      "new duo-open/3-new-light.png",
      "new duo-open/3-new-dark.png",
      "changed duo-open/1-chats-light.png",
      "changed pro-upright/4-settings-light.png",
    ]);
    assert.deepEqual(size("duo-open/1-chats-light.png"), [1224, 900]);
    // Main's is the first of the two.
    const both = beside([screen(), screen(box)]);
    assert.isTrue(Buffer.from(picture("duo-open/1-chats-light.png").rgb).equals(both.rgb));
    assert.deepEqual(size("duo-open/FAILED-2-card.png"), [1224, 900]);
    assert.deepEqual(size("duo-open/3-new-light.png"), [600, 900]);
  });

  it("takes other words for a change, and no news of a step that passed when tried again", () => {
    const main = walk({ "pro-upright/1-chats-light": screen() });
    const now = walk({
      "pro-upright/1-chats-light": screen([[0, 0, 3, 3]]),
      "pro-upright/FAILED-1-chats": screen(),
    });
    assert.deepEqual(told(now, main).lines, ["0 of 1 pictures aren't as in main's last walk"]);
    const other = walk({ "pro-upright/1-chats-light": screen([[0, 0, 3, 3]]) }, [], "other words");
    assert.include(told(other, main).lines, "changed pro-upright/1-chats-light.png");
    // Words that only a screen reader reads leave the picture as it was, to the last byte.
    const unseen = walk({ "pro-upright/1-chats-light": screen() }, [], "other words");
    assert.include(told(unseen, main).lines, "changed pro-upright/1-chats-light.png");
  });

  it("counts a picture when it can't tell, and all of them without a walk of main", () => {
    const main = walk({ "pro-upright/1-chats-light": screen() });
    const broken = walk({ "pro-upright/1-chats-light": "no picture" });
    assert.include(told(broken, main).lines, "changed pro-upright/1-chats-light.png");
    assert.deepEqual(told(main, folder()).lines, [
      "All 1 pictures count as different: no walk of main is kept here yet",
      "new pro-upright/1-chats-light.png",
    ]);
  });

  it("runs as one file, where no package is", () => {
    const alone = folder();
    NodeFS.copyFileSync(
      NodePath.join(import.meta.dirname, "compare.ts"),
      NodePath.join(alone, "compare.ts"),
    );
    const main = walk({ "pro-upright/1-chats-light": screen() });
    const run = [NodePath.join(alone, "compare.ts"), main, main, alone];
    NodeChildProcess.execFileSync(process.execPath, run, { cwd: alone });
    assert.include(NodeFS.readFileSync(NodePath.join(alone, "differs.txt"), "utf8"), "0 of 1 ");
  });
});
