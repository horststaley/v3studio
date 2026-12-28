/**
 * The pictures and files V3 Studio's own tickets show. They are attachments no thread owns, so
 * nothing but this keeps or copies them, and ticket text names them by `ticketFileUrl`.
 */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as Mime from "effect/http/Mime";
import * as Option from "effect/Option";
import { ATOMIC_WRITE_TEMP_PREFIX } from "@t3tools/shared/atomicWrite";
import { TICKET_FILE_OWNER, ticketFilesIn } from "@t3tools/shared/ticketFiles";

import {
  attachmentFileExtension,
  createDeterministicAttachmentId,
  parseAttachmentFileExtension,
} from "../attachmentStore.ts";
import { inferImageExtension } from "../imageMime.ts";

/** The folder a backup keeps them in, beside its files. */
export const TICKET_FILES = "ticket-files";
export const MAX_TICKET_FILE_BYTES = 100 * 1024 * 1024;

export class TicketFileTooLarge extends Schema.TaggedError<TicketFileTooLarge>()(
  "TicketFileTooLarge",
  {},
) {}

/** The name a file is stored under, or null for an id that is not a ticket file's. */
const storedName = (attachmentId: string) => {
  const extension = parseAttachmentFileExtension(attachmentId);
  return extension === null ? null : `${attachmentId}.${extension}`;
};

/** `.png` for a picture whatever it is called, else the name's own ending, else its type's. */
function extensionFor(name: string, mimeType: string): string {
  if (mimeType.startsWith("image/")) {
    const image = inferImageExtension({ mimeType, fileName: name });
    if (image !== ".bin") return image;
  }
  const named = attachmentFileExtension(name);
  if (named !== ".bin") return named;
  return attachmentFileExtension(
    Option.match(Mime.getExtension(mimeType), { onNone: () => "", onSome: (ext) => `a.${ext}` }),
  );
}

/** Writes a file elsewhere first, so a half-written one is never taken for whole. */
const place = Effect.fn("ticketFiles.place")(function* <E, R>(
  target: string,
  write: (part: string) => Effect.Effect<void, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.dirname(target);
  yield* fs.makeDirectory(directory, { recursive: true });
  const part = yield* fs.makeTempFileScoped({ directory, prefix: ATOMIC_WRITE_TEMP_PREFIX });
  yield* write(part);
  yield* fs.rename(part, target);
}, Effect.scoped);

/**
 * Keeps one file that came from `address`, and answers what ticket text calls it. The same address
 * is always the same attachment, so keeping it twice is keeping it once.
 */
export const storeTicketFile = Effect.fn("ticketFiles.storeTicketFile")(function* <E, R>(input: {
  readonly attachmentsDir: string;
  readonly address: string;
  /** What the ticket calls it; it may lack an ending. */
  readonly name: string;
  readonly mimeType: string;
  readonly bytes: Stream.Stream<Uint8Array, E, R>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const extension = extensionFor(input.name, input.mimeType);
  const id = createDeterministicAttachmentId(TICKET_FILE_OWNER, input.address);
  const attachmentId = `${id}-${extension.slice(1)}`;
  const target = path.join(input.attachmentsDir, `${attachmentId}${extension}`);
  if (!(yield* fs.exists(target))) {
    let size = 0;
    yield* place(target, (part) =>
      input.bytes.pipe(
        Stream.tap((chunk) => {
          size += chunk.byteLength;
          return size > MAX_TICKET_FILE_BYTES ? new TicketFileTooLarge() : Effect.void;
        }),
        Stream.run(fs.sink(part)),
      ),
    );
  }
  return {
    attachmentId,
    fileName:
      attachmentFileExtension(input.name) === ".bin" ? `${input.name}${extension}` : input.name,
  };
});

/** Copies every file `texts` show from one folder to another, but for those already there. */
export const copyTicketFiles = Effect.fn("ticketFiles.copyTicketFiles")(function* (
  texts: ReadonlyArray<string>,
  from: string,
  to: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = new Map(
    texts.flatMap(ticketFilesIn).flatMap(({ attachmentId, fileName }) => {
      const name = storedName(attachmentId);
      return name === null ? [] : [[name, fileName] as const];
    }),
  );
  const missing: string[] = [];
  let copied = 0;
  for (const [name, fileName] of files) {
    const target = path.join(to, name);
    if (yield* fs.exists(target)) continue;
    const source = path.join(from, name);
    if (!(yield* fs.exists(source))) {
      missing.push(fileName);
      continue;
    }
    yield* place(target, (part) => fs.copyFile(source, part));
    copied += 1;
  }
  return { copied, missing };
});
