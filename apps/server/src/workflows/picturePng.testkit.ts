import * as NodeZlib from "node:zlib";

/** One PNG chunk with its length and CRC. */
export const pngChunk = (type: string, data: Uint8Array = new Uint8Array()) => {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(NodeZlib.crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
};

export const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const SAMPLES: Readonly<Record<number, number>> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/**
 * A PNG of `width` by `height`, RGBA at 8 bits unless told otherwise, its rows all zero, with
 * `before` chunks after its header and `idat` in place of its own image data when given.
 */
export const makePng = (
  width: number,
  height: number,
  options: {
    readonly before?: ReadonlyArray<Buffer>;
    readonly idat?: Uint8Array;
    readonly colourType?: number;
    readonly depth?: number;
  } = {},
) => {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  const colourType = options.colourType ?? 6;
  const depth = options.depth ?? 8;
  header[8] = depth;
  header[9] = colourType;
  const raw = Buffer.alloc(
    height * (1 + Math.ceil((width * (SAMPLES[colourType] ?? 4) * depth) / 8)),
  );
  return new Uint8Array(
    Buffer.concat([
      PNG_SIGNATURE,
      pngChunk("IHDR", header),
      ...(options.before ?? []),
      pngChunk("IDAT", options.idat ?? NodeZlib.deflateSync(raw)),
      pngChunk("IEND"),
    ]),
  );
};
