#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- It runs in a container where no package is installed.
// Says which of a walk's pictures aren't as in main's last walk, and puts each beside main's. pictures.sh
// runs it in the container.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

export interface Picture {
  readonly width: number;
  readonly height: number;
  /** Three bytes a pixel. */
  readonly rgb: Uint8Array;
}

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_PIXELS = 50_000_000;
/** The longest side of a made picture: what V3 Studio still shows an agent. */
const MAX_EDGE = 2000;
const GAP = 24;
const GREY = 128;

/** Reads what x86Sim's screenshots are: PNGs of 8-bit RGB or RGBA, not interlaced. */
export const decodePng = (bytes: Buffer): Picture => {
  if (!bytes.subarray(0, 8).equals(SIGNATURE)) throw new Error("not a PNG");
  let width = 0;
  let height = 0;
  let channels = 0;
  const data: Buffer[] = [];
  for (let at = 8; at + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(at);
    const type = bytes.toString("latin1", at + 4, at + 8);
    const chunk = bytes.subarray(at + 8, at + 8 + length);
    if (type === "IHDR") {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      channels = chunk[9] === 2 ? 3 : chunk[9] === 6 ? 4 : 0;
      if (chunk[8] !== 8 || chunk[12] !== 0) channels = 0;
    }
    if (type === "IDAT") data.push(chunk);
    at += length + 12;
  }
  const pixels = width * height;
  if (channels === 0 || pixels === 0 || pixels > MAX_PIXELS) throw new Error("no such screenshot");
  const line = width * channels;
  const size = (line + 1) * height;
  const raw = NodeZlib.inflateSync(Buffer.concat(data), { maxOutputLength: size });
  if (raw.length !== size) throw new Error("its data is cut short");
  const all = new Uint8Array(line * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (line + 1)]!;
    const from = y * (line + 1) + 1;
    const to = y * line;
    for (let x = 0; x < line; x++) {
      const left = x >= channels ? all[to + x - channels]! : 0;
      const up = y > 0 ? all[to - line + x]! : 0;
      let add = 0;
      if (filter === 1) add = left;
      else if (filter === 2) add = up;
      else if (filter === 3) add = (left + up) >> 1;
      else if (filter === 4) {
        const corner = x >= channels && y > 0 ? all[to - line + x - channels]! : 0;
        const byLeft = Math.abs(up - corner);
        const byUp = Math.abs(left - corner);
        const byCorner = Math.abs(left + up - 2 * corner);
        add = byLeft <= byUp && byLeft <= byCorner ? left : byUp <= byCorner ? up : corner;
      }
      all[to + x] = raw[from + x]! + add;
    }
  }
  if (channels === 3) return { width, height, rgb: all };
  const rgb = new Uint8Array(pixels * 3);
  for (let i = 0; i < pixels; i++) rgb.set(all.subarray(i * 4, i * 4 + 3), i * 3);
  return { width, height, rgb };
};

const chunkOf = (type: string, data: Uint8Array) => {
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, "latin1");
  chunk.set(data, 8);
  chunk.writeUInt32BE(NodeZlib.crc32(chunk.subarray(4, data.length + 8)), data.length + 8);
  return chunk;
};

export const encodePng = ({ width, height, rgb }: Picture) => {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const line = width * 3;
  const raw = Buffer.alloc((line + 1) * height);
  for (let y = 0; y < height; y++) {
    // Each row as its difference from the one above: screens are mostly the same down a column.
    raw[y * (line + 1)] = 2;
    for (let x = 0; x < line; x++) {
      raw[y * (line + 1) + 1 + x] = rgb[y * line + x]! - (y > 0 ? rgb[(y - 1) * line + x]! : 0);
    }
  }
  return Buffer.concat([
    SIGNATURE,
    chunkOf("IHDR", header),
    chunkOf("IDAT", NodeZlib.deflateSync(raw)),
    chunkOf("IEND", new Uint8Array()),
  ]);
};

const shrink = (picture: Picture, by: number): Picture => {
  const width = Math.floor(picture.width / by);
  const height = Math.floor(picture.height / by);
  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      for (let c = 0; c < 3; c++) {
        let sum = 0;
        for (let dy = 0; dy < by; dy++) {
          for (let dx = 0; dx < by; dx++) {
            sum += picture.rgb[((y * by + dy) * picture.width + x * by + dx) * 3 + c]!;
          }
        }
        rgb[(y * width + x) * 3 + c] = Math.round(sum / (by * by));
      }
    }
  }
  return { width, height, rgb };
};

/** The pictures in one, upright ones side by side and wide ones one under the other, small enough to be shown. */
export const beside = (pictures: ReadonlyArray<Picture>): Picture => {
  const upright = pictures.every(({ width, height }) => height >= width);
  const extent = (of: ReadonlyArray<Picture>) => {
    const widths = of.map(({ width }) => width);
    const heights = of.map(({ height }) => height);
    const along = (sizes: ReadonlyArray<number>) =>
      sizes.reduce((sum, size) => sum + size, GAP * (sizes.length - 1));
    return upright
      ? { width: along(widths), height: Math.max(...heights) }
      : { width: Math.max(...widths), height: along(heights) };
  };
  let by = 1;
  let small = pictures;
  while (Math.max(extent(small).width, extent(small).height) > MAX_EDGE) {
    by++;
    small = pictures.map((picture) => ({
      width: Math.floor(picture.width / by),
      height: Math.floor(picture.height / by),
      rgb: picture.rgb,
    }));
  }
  const { width, height } = extent(small);
  const rgb = new Uint8Array(width * height * 3).fill(GREY);
  let at = 0;
  for (const picture of pictures) {
    const one = shrink(picture, by);
    for (let y = 0; y < one.height; y++) {
      const to = upright ? y * width + at : (at + y) * width;
      rgb.set(one.rgb.subarray(y * one.width * 3, (y + 1) * one.width * 3), to * 3);
    }
    at += (upright ? one.width : one.height) + GAP;
  }
  return { width, height, rgb };
};

// The limits below are from two walks of one commit, where only ages, times of day, a blinking cursor and
// a scroll bar differed: docs/operations/09_iphone-pictures.md says how to measure them again.
const CELL = 12;
const SHADE = 24;
/** A cursor or a scroll bar is thinner. */
const THIN = 24;
/** A line of small text, such as an age, is lower. */
const LINE = 60;
/** An age or a time of day is shorter. */
const WORD = 240;

/** How many pixels aren't the same, or null when all that differs could be an age, a cursor or a scroll bar. */
export const changed = (before: Picture, now: Picture): number | null => {
  if (before.width !== now.width || before.height !== now.height) return now.width * now.height;
  const columns = Math.ceil(now.width / CELL);
  const rows = Math.ceil(now.height / CELL);
  const cells = new Uint8Array(columns * rows);
  let pixels = 0;
  for (let y = 0; y < now.height; y++) {
    for (let x = 0; x < now.width; x++) {
      const i = (y * now.width + x) * 3;
      if (
        Math.abs(before.rgb[i]! - now.rgb[i]!) > SHADE ||
        Math.abs(before.rgb[i + 1]! - now.rgb[i + 1]!) > SHADE ||
        Math.abs(before.rgb[i + 2]! - now.rgb[i + 2]!) > SHADE
      ) {
        pixels++;
        cells[Math.floor(y / CELL) * columns + Math.floor(x / CELL)] = 1;
      }
    }
  }
  for (let start = 0; start < cells.length; start++) {
    if (cells[start] === 0) continue;
    cells[start] = 0;
    const patch = [start];
    let [left, right, top, bottom] = [columns, 0, rows, 0];
    for (let cell = patch.pop(); cell !== undefined; cell = patch.pop()) {
      const x = cell % columns;
      const y = Math.floor(cell / columns);
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
      for (let ny = Math.max(0, y - 1); ny <= Math.min(rows - 1, y + 1); ny++) {
        for (let nx = Math.max(0, x - 1); nx <= Math.min(columns - 1, x + 1); nx++) {
          if (cells[ny * columns + nx] === 0) continue;
          cells[ny * columns + nx] = 0;
          patch.push(ny * columns + nx);
        }
      }
    }
    const width = (right - left + 1) * CELL;
    const height = (bottom - top + 1) * CELL;
    if (width > THIN && height > THIN && (width > WORD || height > LINE)) return pixels;
  }
  return null;
};

/** How far above the keyboard's keys the words that it suggests are, at most: 53 to 59 on real phones. */
const SUGGESTED = 80;

/** What the app itself says in an x86Sim snapshot, without what is another in every walk. */
export const wordsOf = (snapshot: string) => {
  const keys = Math.min(
    ...[...snapshot.matchAll(/^@e\d+ key .*\(-?\d+,(-?\d+)\)$/gm)].map(([, y]) => Number(y)),
  );
  const suggested = (line: string) => {
    const [, y] = /^@e\d+ button(?: "[^" ]*")? \(-?\d+,(-?\d+)\)$/.exec(line) ?? [];
    return y !== undefined && Number(y) < keys && keys - Number(y) < SUGGESTED;
  };
  const words: string[] = [];
  let app = false;
  for (const line of snapshot.split("\n")) {
    // Any other line goes on with the words of the one before.
    if (/^(device|app|system|status bar|home screen|ocr)\b/.test(line)) {
      app = line.startsWith("app ") && !line.startsWith("app com.apple.");
    }
    // Read from the pixels, or a key, or a word the keyboard suggests.
    else if (app && !/ \[ocr\]|^@e\d+ key /.test(line) && !suggested(line)) {
      words.push(
        line
          .replace(/^@e\d+ /, "")
          .replace(/ \(-?\d+,-?\d+\)$/, "")
          .replaceAll(" [covered]", "")
          .replaceAll(/\b\d+[smhdw]\b|\b\d{1,2}:\d\d\s[AP]M\b|\bjust now\b/g, "(a time)"),
      );
    }
  }
  return words.toSorted().join("\n");
};

const read = (file: string) => {
  try {
    return NodeFS.readFileSync(file);
  } catch {
    return undefined;
  }
};

/** A walk's picture: `duo-open/3-needs-you-dark.png`, or `duo-open/FAILED-3-needs-you.png`. */
const NAME = /^(?:([a-z0-9-]+)\/)?(FAILED-)?(?:\d+-)?([a-z0-9-]+?)(-light|-dark)?\.png$/;

const picturesIn = (folder: string) =>
  NodeFS.readdirSync(folder, { recursive: true, encoding: "utf8" }).flatMap((file) => {
    const match = NAME.exec(file);
    if (match === null) return [];
    const [, holds = "", failed, page = "", shade = ""] = match;
    return [{ file, step: `${holds} ${page}`, shade, failed: failed !== undefined }];
  });

/** The steps a walk missed, or undefined when it doesn't say. */
const missedIn = (folder: string) => {
  try {
    const walked = JSON.parse(
      NodeFS.readFileSync(NodePath.join(folder, "walked.json"), "utf8"),
    ) as {
      readonly missed: ReadonlyArray<{ readonly step: string }>;
    };
    return new Set(walked.missed.map(({ step }) => step));
  } catch {
    return undefined;
  }
};

const KINDS = ["failed", "new", "changed"] as const;

/**
 * Writes `differs.txt`, a line for each picture of `walk` that isn't as in `main`, and in `differs` each of
 * them, right of main's or below it. When it can't tell, a picture counts as different.
 */
export const compare = (walk: string, main: string, out: string) => {
  const before = new Map(
    (NodeFS.existsSync(main) ? picturesIn(main) : [])
      .filter(({ failed }) => !failed)
      .map(({ file, step, shade }) => [`${step}${shade}`, NodePath.join(main, file)]),
  );
  const missed = missedIn(walk);
  const all = picturesIn(walk).filter(
    // The screen of a step that passed when it was tried again is no news.
    ({ step, failed }) =>
      !failed ||
      missed === undefined ||
      missed.has(step) ||
      (step.startsWith(" ") && missed.size > 0),
  );
  const found = all.flatMap(({ file, step, shade, failed }) => {
    const at = NodePath.join(walk, file);
    const mains = before.get(`${step}${shade === "" ? "-light" : shade}`);
    const bytes = [at, ...(mains === undefined ? [] : [mains])].map(read);
    let pictures: Picture[] = [];
    let pixels: number | null = Number.POSITIVE_INFINITY;
    const same = bytes[0] !== undefined && bytes[1] !== undefined && bytes[0].equals(bytes[1]);
    const kind =
      failed || missed?.has(step) === true ? "failed" : mains === undefined ? "new" : "changed";
    const [said, mainSaid] = [at, mains].map((png) => {
      const text = png === undefined ? undefined : read(png.replace(/\.png$/, ".txt"));
      return text === undefined ? undefined : wordsOf(text.toString());
    });
    const sameWords = said !== undefined && said === mainSaid;
    if (same && sameWords && kind === "changed") return [];
    try {
      pictures = bytes.map((each) => decodePng(each!));
      if (kind === "changed") {
        pixels = changed(pictures[1]!, pictures[0]!);
        if (!sameWords) pixels ??= 0;
      }
    } catch {
      // It can't be read, so it counts, and has no picture beside main's.
    }
    if (pixels === null) return [];
    if (pictures.length > 0) {
      const to = NodePath.join(out, "differs", file);
      NodeFS.mkdirSync(NodePath.dirname(to), { recursive: true });
      NodeFS.writeFileSync(to, encodePng(beside(pictures.toReversed())));
    }
    return [{ kind, file, pixels, dark: shade === "-dark" } as const];
  });
  // The most telling first, and every page in light before any in dark: a card shows only the first ones.
  const listed = found.toSorted(
    (a, b) =>
      KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) ||
      Number(a.dark) - Number(b.dark) ||
      (a.pixels === b.pixels ? 0 : b.pixels - a.pixels),
  );
  const line =
    before.size === 0
      ? `All ${all.length} pictures count as different: no walk of main is kept here yet`
      : `${listed.length} of ${all.length} pictures aren't as in main's last walk`;
  NodeFS.writeFileSync(
    NodePath.join(out, "differs.txt"),
    [line, ...listed.map(({ kind, file }) => `${kind} ${file}`), ""].join("\n"),
  );
};

if (import.meta.main) {
  const [walk, main, out] = process.argv.slice(2);
  compare(walk!, main!, out!);
}
