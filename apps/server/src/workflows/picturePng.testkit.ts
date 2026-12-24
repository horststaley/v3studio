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

/**
 * An RGBA PNG of `width` by `height`, its rows all zero, with `before` chunks after its header
 * and `idat` in place of its own image data when given.
 */
export const makePng = (
  width: number,
  height: number,
  options: {
    readonly before?: ReadonlyArray<Buffer>;
    readonly idat?: Uint8Array;
    readonly colourType?: number;
  } = {},
) => {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = options.colourType ?? 6;
  const raw = Buffer.alloc(height * (1 + width * 4));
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
