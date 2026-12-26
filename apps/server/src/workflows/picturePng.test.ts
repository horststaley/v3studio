import * as NodeZlib from "node:zlib";

import { describe, expect, it } from "vite-plus/test";

import { checkPng } from "./picturePng.ts";
import { PNG_SIGNATURE, makePng, pngChunk } from "./picturePng.testkit.ts";

describe("checkPng", () => {
  it("keeps a whole PNG with only the image's own chunks", async () => {
    const text = pngChunk("tEXt", Buffer.from("Author\0someone@example.com"));
    const exif = pngChunk("eXIf", Buffer.from("MM\0*"));
    const checked = await checkPng(makePng(3, 2, { before: [text, exif] }));
    expect(checked).toMatchObject({ ok: true, width: 3, height: 2 });
    if (!checked.ok) return;
    const kept = Buffer.from(checked.png);
    expect(kept.includes("tEXt")).toBe(false);
    expect(kept.includes("someone")).toBe(false);
    expect(kept.includes("eXIf")).toBe(false);
    expect(kept.equals(Buffer.from(makePng(3, 2)))).toBe(true);
  });

  it("tells a file that isn't a PNG from a broken one", async () => {
    expect(await checkPng(Buffer.from("\xff\xd8\xff\xe0 a JPEG", "latin1"))).toEqual({
      ok: false,
      reason: "not-png",
    });
    const png = Buffer.from(makePng(2, 2));
    png[png.length - 20]! ^= 1; // A byte of the image data, so its chunk's CRC no longer matches.
    expect(await checkPng(png)).toEqual({ ok: false, reason: "broken" });
  });

  it("refuses what doesn't end where a PNG ends", async () => {
    const png = Buffer.from(makePng(2, 2));
    expect(await checkPng(png.subarray(0, png.length - 12))).toMatchObject({ reason: "broken" });
    expect(await checkPng(Buffer.concat([png, Buffer.from("more")]))).toMatchObject({
      reason: "broken",
    });
    expect(
      await checkPng(Buffer.concat([png, pngChunk("tEXt", Buffer.from("a\0b"))])),
    ).toMatchObject({ reason: "broken" });
  });

  it("refuses a critical chunk it doesn't know, and a palette image without its palette", async () => {
    expect(await checkPng(makePng(2, 2, { before: [pngChunk("ZZZZ")] }))).toMatchObject({
      reason: "broken",
    });
    expect(await checkPng(makePng(2, 2, { colourType: 3 }))).toMatchObject({ reason: "broken" });
  });

  it("holds the palette and transparency to the image's colour type and depth", async () => {
    const palette = (entries: number) => pngChunk("PLTE", new Uint8Array(entries * 3));
    const tRNS = (bytes: number) => pngChunk("tRNS", new Uint8Array(bytes));
    const check = (options: Parameters<typeof makePng>[2]) => checkPng(makePng(2, 2, options));
    // RGBA: a suggested palette of up to 256 colours, and no transparency chunk.
    expect(await check({ before: [palette(256)] })).toMatchObject({ ok: true });
    expect(await check({ before: [palette(257)] })).toMatchObject({ reason: "broken" });
    expect(await check({ before: [tRNS(6)] })).toMatchObject({ reason: "broken" });
    // RGB: one transparent colour, once, before the image data.
    expect(await check({ colourType: 2, before: [tRNS(6)] })).toMatchObject({ ok: true });
    expect(await check({ colourType: 2, before: [tRNS(4)] })).toMatchObject({ reason: "broken" });
    expect(await check({ colourType: 2, before: [tRNS(6), tRNS(6)] })).toMatchObject({
      reason: "broken",
    });
    const png = Buffer.from(makePng(2, 2, { colourType: 2 }));
    const late = Buffer.concat([png.subarray(0, png.length - 12), tRNS(6), png.subarray(-12)]);
    expect(await checkPng(late)).toMatchObject({ reason: "broken" });
    // Grey: one transparent level, and no palette.
    expect(await check({ colourType: 0, before: [tRNS(2)] })).toMatchObject({ ok: true });
    expect(await check({ colourType: 0, before: [palette(2)] })).toMatchObject({
      reason: "broken",
    });
    // Indexed at 1 bit: two entries at most, and alphas for no more than those, after them.
    const indexed = { colourType: 3, depth: 1 };
    expect(await check({ ...indexed, before: [palette(2), tRNS(2)] })).toMatchObject({ ok: true });
    expect(await check({ ...indexed, before: [palette(3)] })).toMatchObject({ reason: "broken" });
    expect(await check({ ...indexed, before: [palette(2), tRNS(3)] })).toMatchObject({
      reason: "broken",
    });
    expect(await check({ ...indexed, before: [tRNS(1), palette(2)] })).toMatchObject({
      reason: "broken",
    });
  });

  it("refuses a picture past 4,096 px wide or 16,384 px tall, before inflating it", async () => {
    expect(await checkPng(makePng(4097, 1, { idat: Buffer.from("x") }))).toEqual({
      ok: false,
      reason: "dimensions",
      width: 4097,
      height: 1,
    });
    expect(await checkPng(makePng(1, 16385, { idat: Buffer.from("x") }))).toMatchObject({
      reason: "dimensions",
    });
    expect(await checkPng(makePng(4096, 1))).toMatchObject({ ok: true });
  });

  it("refuses image data that inflates to more, or less, than its header says", async () => {
    // A small file that inflates to 64 MiB: a 1x1 image's data holds 5 bytes.
    const bomb = NodeZlib.deflateSync(Buffer.alloc(64 * 1024 * 1024), { level: 9 });
    expect(bomb.length).toBeLessThan(128 * 1024);
    expect(await checkPng(makePng(1, 1, { idat: bomb }))).toMatchObject({ reason: "broken" });
    expect(
      await checkPng(makePng(2, 2, { idat: NodeZlib.deflateSync(Buffer.alloc(17)) })),
    ).toMatchObject({ reason: "broken" });
    expect(await checkPng(makePng(2, 2, { idat: Buffer.from("not zlib") }))).toMatchObject({
      reason: "broken",
    });
  });

  it("counts an interlaced image's data by its passes", async () => {
    const header = Buffer.alloc(13);
    header.writeUInt32BE(5, 0);
    header.writeUInt32BE(3, 4);
    header[8] = 8;
    header[9] = 0; // Grey: a byte a pixel.
    header[12] = 1;
    // Adam7 over 5x3: passes of 1x1, 1x1, none, 1x1, 3x1, 2x2 and 5x1, each row a filter byte more.
    const raw = Buffer.alloc(2 + 2 + 2 + 4 + 6 + 6);
    const png = Buffer.concat([
      PNG_SIGNATURE,
      pngChunk("IHDR", header),
      pngChunk("IDAT", NodeZlib.deflateSync(raw)),
      pngChunk("IEND"),
    ]);
    expect(await checkPng(png)).toMatchObject({ ok: true, width: 5, height: 3 });
  });
});
