/**
 * The checks on a picture an agent sends from a loop box: its bytes, never its name or a claimed
 * type, say what it is. Only a whole PNG within the limits passes, and only the image's own chunks
 * are kept, so text, EXIF and every other kind of metadata are dropped.
 */
import * as NodeZlib from "node:zlib";

export const PICTURE_MAX_BYTES = 4 * 1024 * 1024;
export const PICTURE_MAX_WIDTH = 4096;
export const PICTURE_MAX_HEIGHT = 16384;

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const KEPT: ReadonlySet<string> = new Set(["IHDR", "PLTE", "tRNS", "IDAT", "IEND"]);
/** Samples a pixel has, and the bit depths allowed, for each colour type. */
const COLOUR_TYPES: Readonly<
  Record<number, { readonly samples: number; readonly depths: ReadonlyArray<number> }>
> = {
  0: { samples: 1, depths: [1, 2, 4, 8, 16] },
  2: { samples: 3, depths: [8, 16] },
  3: { samples: 1, depths: [1, 2, 4, 8] },
  4: { samples: 2, depths: [8, 16] },
  6: { samples: 4, depths: [8, 16] },
};
/** Adam7's passes: where each starts, and its step, across and down. */
const ADAM7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const;

export type PngCheck =
  | {
      readonly ok: true;
      readonly png: Uint8Array;
      readonly width: number;
      readonly height: number;
    }
  | { readonly ok: false; readonly reason: "not-png" | "broken" }
  | {
      readonly ok: false;
      readonly reason: "dimensions";
      readonly width: number;
      readonly height: number;
    };

const scanlineBytes = (width: number, bitsPerPixel: number) =>
  1 + Math.ceil((width * bitsPerPixel) / 8);

/** How many bytes the image data inflates to, as its header describes it. */
const inflatedSize = (width: number, height: number, bitsPerPixel: number, interlaced: boolean) => {
  if (!interlaced) return height * scanlineBytes(width, bitsPerPixel);
  let total = 0;
  for (const [x, y, dx, dy] of ADAM7) {
    const passWidth = width > x ? Math.ceil((width - x) / dx) : 0;
    const passHeight = height > y ? Math.ceil((height - y) / dy) : 0;
    if (passWidth > 0 && passHeight > 0)
      total += passHeight * scanlineBytes(passWidth, bitsPerPixel);
  }
  return total;
};

/** Inflates all of `data`, keeping none of it, and stops past `cap` bytes. */
const inflatesTo = (data: Uint8Array, cap: number) =>
  new Promise<number | null>((resolve) => {
    const inflate = NodeZlib.createInflate();
    let total = 0;
    inflate.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > cap) {
        inflate.destroy();
        resolve(null);
      }
    });
    inflate.on("end", () => resolve(total));
    inflate.on("error", () => resolve(null));
    inflate.end(data);
  });

/** Whether `bytes` is a whole PNG within the limits, and the PNG with only its own chunks. */
export async function checkPng(bytes: Uint8Array): Promise<PngCheck> {
  if (bytes.length < SIGNATURE.length || SIGNATURE.some((b, i) => bytes[i] !== b)) {
    return { ok: false, reason: "not-png" };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const kept: Array<Uint8Array> = [bytes.subarray(0, SIGNATURE.length)];
  const idat: Array<Uint8Array> = [];
  const broken = { ok: false, reason: "broken" } as const;
  let header: { width: number; height: number; bitsPerPixel: number; interlaced: boolean } | null =
    null;
  let colourType = -1;
  let depth = 0;
  /** Its palette's entries, or 0 before its PLTE. */
  let palette = 0;
  let transparency = false;
  let afterData = false;
  let ended = false;
  let at = SIGNATURE.length;
  while (at < bytes.length) {
    if (ended || at + 12 > bytes.length) return broken;
    const length = view.getUint32(at);
    const end = at + 12 + length;
    if (length > 0x7fffffff || end > bytes.length) return broken;
    const typeBytes = bytes.subarray(at + 4, at + 8);
    if (!typeBytes.every((b) => (b >= 65 && b <= 90) || (b >= 97 && b <= 122))) return broken;
    const type = String.fromCharCode(...typeBytes);
    const data = bytes.subarray(at + 8, at + 8 + length);
    if (NodeZlib.crc32(bytes.subarray(at + 4, at + 8 + length)) !== view.getUint32(end - 4)) {
      return broken;
    }
    if ((header === null) !== (type === "IHDR")) return broken;
    switch (type) {
      case "IHDR": {
        if (length !== 13) return broken;
        const width = view.getUint32(at + 8);
        const height = view.getUint32(at + 12);
        depth = data[8]!;
        colourType = data[9]!;
        const colour = COLOUR_TYPES[colourType];
        if (
          width === 0 ||
          height === 0 ||
          colour === undefined ||
          !colour.depths.includes(depth) ||
          data[10] !== 0 ||
          data[11] !== 0 ||
          data[12]! > 1
        ) {
          return broken;
        }
        if (width > PICTURE_MAX_WIDTH || height > PICTURE_MAX_HEIGHT) {
          return { ok: false, reason: "dimensions", width, height };
        }
        header = {
          width,
          height,
          bitsPerPixel: colour.samples * depth,
          interlaced: data[12] === 1,
        };
        break;
      }
      case "PLTE":
        // Grey images have no palette, and an indexed one has no more entries than its depth names.
        if (
          palette > 0 ||
          transparency ||
          idat.length > 0 ||
          colourType === 0 ||
          colourType === 4 ||
          length === 0 ||
          length % 3 !== 0 ||
          length / 3 > (colourType === 3 ? 2 ** depth : 256)
        ) {
          return broken;
        }
        palette = length / 3;
        break;
      case "tRNS":
        // One grey or one RGB sample, or an alpha for up to each palette entry; none with alpha.
        if (
          transparency ||
          idat.length > 0 ||
          (colourType === 0
            ? length !== 2
            : colourType === 2
              ? length !== 6
              : colourType !== 3 || palette === 0 || length > palette)
        ) {
          return broken;
        }
        transparency = true;
        break;
      case "IDAT":
        if (afterData) return broken;
        idat.push(data);
        break;
      case "IEND":
        if (length !== 0) return broken;
        ended = true;
        break;
      default:
        // A critical chunk this check doesn't know can't be dropped without changing the image.
        if (typeBytes[0]! < 97) return broken;
    }
    if (idat.length > 0 && type !== "IDAT") afterData = true;
    if (KEPT.has(type)) kept.push(bytes.subarray(at, end));
    at = end;
  }
  if (header === null || !ended || idat.length === 0 || (colourType === 3 && palette === 0)) {
    return broken;
  }
  const expected = inflatedSize(
    header.width,
    header.height,
    header.bitsPerPixel,
    header.interlaced,
  );
  if ((await inflatesTo(Buffer.concat(idat), expected)) !== expected) return broken;
  return { ok: true, png: Buffer.concat(kept), width: header.width, height: header.height };
}
