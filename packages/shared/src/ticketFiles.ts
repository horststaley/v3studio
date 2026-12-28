export const TICKET_FILE_SCHEME = "v3studio";

/**
 * The address of a file V3 Studio keeps for its own tickets, as ticket text writes it:
 * `v3studio://files/<attachment id>/<file name>`. The apps show it through the server's
 * attachments; anywhere else it is only text.
 */
const PREFIX = `${TICKET_FILE_SCHEME}://files/`;
const LINK = /v3studio:\/\/files\/(ticket-files-[a-z0-9-]+)\/([^\s<>()"'`[\]\\]+)/gi;

/** Whose attachments they are, in the ids of the files. */
export const TICKET_FILE_OWNER = "ticket-files";

export interface TicketFile {
  readonly attachmentId: string;
  readonly fileName: string;
}

export function ticketFileUrl({ attachmentId, fileName }: TicketFile): string {
  // Brackets and quotes would end a link in ticket text.
  const name = encodeURIComponent(fileName).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${PREFIX}${attachmentId}/${name}`;
}

function toTicketFile([, attachmentId, name]: RegExpMatchArray): TicketFile | null {
  try {
    return { attachmentId: attachmentId!.toLowerCase(), fileName: decodeURIComponent(name!) };
  } catch {
    return null;
  }
}

/** Every file `text` shows or links to, in order. */
export function ticketFilesIn(text: string): ReadonlyArray<TicketFile> {
  return [...text.matchAll(LINK)].flatMap((match) => toTicketFile(match) ?? []);
}

/** The file `url` is the address of, or null for any other address. */
export function parseTicketFileUrl(url: string | null | undefined): TicketFile | null {
  if (!url?.toLowerCase().startsWith(PREFIX)) return null;
  const [match] = url.matchAll(LINK);
  return match === undefined || match[0].length !== url.length ? null : toTicketFile(match);
}
