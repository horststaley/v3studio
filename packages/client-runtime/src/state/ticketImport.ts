import type {
  TicketImport,
  TicketImportAction,
  TicketImportFileReason,
  TicketImportLeftReason,
  TicketImportSource,
} from "@t3tools/contracts/ticketImport";
import { mSource, msg, part, plural, type M, type Msg } from "gt-i18n";

/** One row: a count beside what it counts, or a ticket or file above what became of it. */
export interface TicketImportLine {
  readonly key: string;
  readonly label: string;
  readonly value?: string;
  readonly detail?: string;
}

export interface TicketImportSection {
  readonly key: string;
  readonly title: string;
  readonly note?: string;
  readonly lines: ReadonlyArray<TicketImportLine>;
}

export interface TicketImportButton {
  readonly label: string;
  readonly action: TicketImportAction;
  readonly primary: boolean;
  /** Asked first, for the steps that change which tracker the project uses. */
  readonly ask?: { readonly title: string; readonly message: string };
}

/** Everything the page of a bringing-over shows, in the order it shows it. */
export interface TicketImportPage {
  readonly title: string;
  readonly notes: ReadonlyArray<string>;
  readonly problem: string | null;
  readonly progress: { readonly done: number; readonly total: number } | null;
  readonly sections: ReadonlyArray<TicketImportSection>;
  readonly buttons: ReadonlyArray<TicketImportButton>;
}

const LEFT: Record<TicketImportLeftReason, Msg | string> = {
  "changed-here": msg("Changed here since it came over"),
  "changed-in-both": msg("Changed here and in Linear since it came over"),
  "number-taken": msg("Another ticket here has this number"),
  "unusable-key": msg("V3 Studio can't use its number"),
  "in-another-project": msg("In another project here already"),
};

const UNREAD: Record<TicketImportFileReason, Msg | string> = {
  "not-found": msg("Linear no longer has it"),
  refused: msg("Linear didn't let V3 Studio read it"),
  unreachable: msg("It couldn't be reached"),
  "too-large": msg("It is larger than 100 MB"),
  "not-saved": msg("The server couldn't save it"),
};

const counted = (
  rows: ReadonlyArray<readonly [key: string, label: Msg | string, count: number]>,
  resolve: M,
): ReadonlyArray<TicketImportLine> =>
  rows
    .filter(([, , count]) => count > 0)
    .map(([key, label, count]) => ({ key, label: resolve(label), value: String(count) }));

function titleOf(job: TicketImport, resolve: M): string {
  const { read, handled } = job;
  if (job.step === "looking") {
    return resolve(
      job.running
        ? msg`${plural(
            { count: read },
            {
              one: part`Reading Linear: ${{ count: read }} ticket so far`,
              other: part`Reading Linear: ${{ count: read }} tickets so far`,
            },
          )}`
        : msg`${plural(
            { count: read },
            {
              one: part`Stopped after reading ${{ count: read }} ticket`,
              other: part`Stopped after reading ${{ count: read }} tickets`,
            },
          )}`,
    );
  }
  if (job.step === "bringing") {
    return resolve(
      job.running
        ? msg`Bringing tickets over: ${{ done: handled }} of ${{ total: read }}`
        : msg`Stopped after ${{ done: handled }} of ${{ total: read }}`,
    );
  }
  const { fresh, changed } = job.preview ?? job.result ?? { fresh: 0, changed: 0 };
  const looked = job.step === "looked";
  const parts: Array<Msg | string> = [];
  if (fresh > 0) {
    parts.push(
      looked
        ? msg`${plural(
            { count: fresh },
            {
              one: part`${{ count: fresh }} ticket will come over`,
              other: part`${{ count: fresh }} tickets will come over`,
            },
          )}`
        : msg`${plural(
            { count: fresh },
            {
              one: part`${{ count: fresh }} ticket came over`,
              other: part`${{ count: fresh }} tickets came over`,
            },
          )}`,
    );
  }
  if (changed > 0) {
    parts.push(
      looked
        ? msg`${plural(
            { count: changed },
            {
              one: part`${{ count: changed }} ticket will be brought up to date`,
              other: part`${{ count: changed }} tickets will be brought up to date`,
            },
          )}`
        : msg`${plural(
            { count: changed },
            {
              one: part`${{ count: changed }} ticket was brought up to date`,
              other: part`${{ count: changed }} tickets were brought up to date`,
            },
          )}`,
    );
  }
  if (parts.length === 0) {
    parts.push(looked ? msg("Nothing new to bring over") : msg("Nothing new came over"));
  }
  return parts.map((text) => resolve(text)).join(" · ");
}

/** What the confirm of a preview does, in as few words as fit a button. */
function bringLabel(fresh: number, changed: number): Msg | string {
  if (fresh > 0 && changed > 0) return msg`Bring ${{ fresh }} over, update ${{ changed }}`;
  if (changed > 0) {
    return msg`${plural(
      { count: changed },
      {
        one: part`Bring ${{ count: changed }} ticket up to date`,
        other: part`Bring ${{ count: changed }} tickets up to date`,
      },
    )}`;
  }
  if (fresh === 0) return msg("Go on");
  return msg`${plural(
    { count: fresh },
    {
      one: part`Bring ${{ count: fresh }} ticket over`,
      other: part`Bring ${{ count: fresh }} tickets over`,
    },
  )}`;
}

function notesOf(job: TicketImport, resolve: M, time: (iso: string) => string): string[] {
  const notes: string[] = [];
  if (job.running) {
    if (job.restsUntil !== null) {
      notes.push(
        resolve(
          msg`Linear lets apps read only so much each hour. This goes on by itself at ${{ time: time(job.restsUntil) }}.`,
        ),
      );
    }
    notes.push(resolve(msg("You can close this page. The server carries on.")));
  }
  if (job.step === "looking" || job.step === "looked") {
    notes.push(resolve(msg("Nothing here has changed yet.")));
  }
  if (job.moved) notes.push(resolve(msg("This project uses V3 Studio's tickets now.")));
  if (job.runsGoing > 0 && (job.step === "brought" || job.moved)) {
    notes.push(
      resolve(
        msg`${plural(
          { count: job.runsGoing },
          {
            one: part`${{ count: job.runsGoing }} workflow run about one of its tickets is still going, and finishes with Linear.`,
            other: part`${{ count: job.runsGoing }} workflow runs about its tickets are still going, and finish with Linear.`,
          },
        )}`,
      ),
    );
  }
  return notes;
}

function previewSections(job: TicketImport, resolve: M): TicketImportSection[] {
  const { preview } = job;
  if (preview === null || job.step !== "looked") return [];
  const { lost } = preview;
  return [
    {
      key: "states",
      title: resolve(msg("By state")),
      lines: preview.states.map(({ name, count }) => ({
        key: name,
        label: name,
        value: String(count),
      })),
    },
    {
      key: "tickets",
      title: resolve(msg("What comes over")),
      ...(preview.nextKeys.length === 0
        ? {}
        : {
            note: resolve(
              msg`Tickets keep their numbers. New ones start at ${{ keys: preview.nextKeys.join(", ") }}.`,
            ),
          }),
      lines: counted(
        [
          ["fresh", msg("New tickets"), preview.fresh],
          ["changed", msg("Tickets here to bring up to date"), preview.changed],
          ["comments", msg("Comments"), preview.comments],
          ["files", msg("Pictures and files"), preview.files],
        ],
        resolve,
      ),
    },
    {
      key: "staying",
      title: resolve(msg("Left as they are")),
      lines: counted(
        [
          ["unchanged", msg("Here already, with nothing new"), preview.unchanged],
          ["changed-here", msg("Changed here since they came over"), preview.changedHere],
          ["blocked", msg("Their number can't be used here"), preview.blocked],
          ["elsewhere", msg("In another project here already"), preview.elsewhere],
        ],
        resolve,
      ),
    },
    {
      key: "lost",
      title: resolve(msg("What can't come along")),
      note: resolve(msg("Tickets in no Linear project stay out too.")),
      lines: counted(
        [
          ["trash", msg("Tickets in Linear's trash"), lost.trash],
          ["assignees", msg("Who tickets are assigned to"), lost.assignees],
          ["due-dates", msg("Due dates"), lost.dueDates],
          ["priorities", msg("Priorities"), lost.priorities],
          ["estimates", msg("Estimates"), lost.estimates],
          ["cycles", msg("Cycles"), lost.cycles],
          ["reactions", msg("Emoji reactions"), lost.reactions],
        ],
        resolve,
      ),
    },
  ];
}

function resultSections(job: TicketImport, resolve: M): TicketImportSection[] {
  const { result } = job;
  if (result === null) return [];
  return [
    {
      key: "tickets",
      title: resolve(msg("Tickets")),
      lines: counted(
        [
          ["fresh", msg("New tickets"), result.fresh],
          ["changed", msg("Tickets here brought up to date"), result.changed],
          ["unchanged", msg("Here already, with nothing new"), result.unchanged],
          ["trash", msg("Tickets in Linear's trash, left out"), result.trash],
        ],
        resolve,
      ),
    },
    {
      key: "left",
      title: resolve(msg("Tickets that didn't come over")),
      lines: result.left.map(({ key, title, reason }) => ({
        key,
        label: `${key} ${title}`,
        detail: resolve(LEFT[reason]),
      })),
    },
    {
      key: "files",
      title: resolve(msg("Files that couldn't be copied")),
      note: resolve(
        msg(
          "Their tickets still point at Linear for them. Bring over again to try once more. Tickets changed here or in Linear's trash aren't tried again.",
        ),
      ),
      lines: result.files.map(({ key, name, reason }, at) => ({
        key: `${key}:${at}`,
        label: `${key} ${name}`,
        detail: resolve(UNREAD[reason]),
      })),
    },
    {
      key: "cut-short",
      title: resolve(msg("Tickets to check in Linear")),
      note: resolve(
        msg("They have more labels, links or related tickets than Linear gives at once."),
      ),
      lines: result.cutShort.map(({ key, title }) => ({ key, label: `${key} ${title}` })),
    },
  ].filter((section) => section.lines.length > 0);
}

function buttonsOf(
  job: TicketImport,
  look: TicketImportAction | null,
  project: string,
  resolve: M,
) {
  const button = (
    label: Msg | string,
    action: TicketImportAction | null,
    primary = false,
    ask?: TicketImportButton["ask"],
  ): TicketImportButton[] =>
    action === null
      ? []
      : [{ label: resolve(label), action, primary, ...(ask === undefined ? {} : { ask }) }];
  if (job.running)
    return button(msg({ context: "verb, stops a job on the server" })`Stop`, { _tag: "stop" });
  const back =
    job.goBackTo === null
      ? []
      : button(
          job.goBackTo === ""
            ? msg("Stop using V3 Studio's tickets")
            : msg`Go back to ${{ tracker: job.goBackTo }}`,
          { _tag: "go-back" },
          false,
          job.goBackTo === ""
            ? {
                title: resolve(msg`Stop using V3 Studio's tickets for ${{ project }}?`),
                message: resolve(
                  msg(
                    "Its tickets stay on this server, but the app and its workflows stop reading them.",
                  ),
                ),
              }
            : {
                title: resolve(
                  msg`Go back to ${{ tracker: job.goBackTo }} for ${{ project }}'s tickets?`,
                ),
                message: resolve(
                  msg`What was made or changed here since is not in ${{ tracker: job.goBackTo }}. It stays on this server, but the app and its workflows stop reading it.`,
                ),
              },
        );
  switch (job.step) {
    case "looking":
    case "bringing":
      return [
        ...button(msg("Go on"), { _tag: "go-on" }, true),
        ...button(msg("Start again"), look),
        ...back,
      ];
    case "looked":
      return [
        ...button(
          bringLabel(job.preview?.fresh ?? 0, job.preview?.changed ?? 0),
          { _tag: "bring" },
          true,
        ),
        ...button(msg("Look again"), look),
        ...back,
      ];
    case "brought":
      return [
        ...(job.moved
          ? []
          : button(msg("Use V3 Studio for this project"), { _tag: "move" }, true, {
              title: resolve(msg`Use V3 Studio for ${{ project }}'s tickets?`),
              message: resolve(
                msg(
                  "The app, its agents and its workflows read and write this project's tickets here from now on. Workflow runs already going about a ticket finish with Linear. Nothing in Linear changes, and you can go back.",
                ),
              ),
            })),
        ...button(msg("Bring over again"), look),
        ...back,
      ];
  }
}

export function ticketImportPage(input: {
  readonly job: TicketImport;
  /** The V3 Studio project's name. */
  readonly project: string;
  /** The Linear project it reads; undefined once no connected account has it. */
  readonly source: TicketImportSource | undefined;
  readonly resolve?: M;
  readonly time: (iso: string) => string;
}): TicketImportPage {
  const { job, source, project, resolve = mSource } = input;
  return {
    title: titleOf(job, resolve),
    notes: notesOf(job, resolve, input.time),
    problem: job.problem,
    progress: job.step === "bringing" ? { done: job.handled, total: job.read } : null,
    sections: [...previewSections(job, resolve), ...resultSections(job, resolve)].filter(
      (section) => section.lines.length > 0 || section.key === "lost",
    ),
    buttons: buttonsOf(
      job,
      source === undefined ? null : ticketImportLook(source),
      project,
      resolve,
    ),
  };
}

export const ticketImportLook = (source: TicketImportSource): TicketImportAction => ({
  _tag: "look",
  sourceId: source.id,
  ...(source.accountId === undefined ? {} : { accountId: source.accountId }),
});

/** One Linear project in the list: "Garden (GEN, MOB)", its workspace named when there are several. */
export function ticketImportSourceLabel(
  source: TicketImportSource,
  sources: ReadonlyArray<TicketImportSource>,
  resolve: M = mSource,
): string {
  const several = sources.some((other) => other.workspace !== source.workspace);
  const name = `${source.name}${source.prefixes.length === 0 ? "" : ` (${source.prefixes.join(", ")})`}${several ? ` · ${source.workspace}` : ""}`;
  return source.archived ? resolve(msg`${{ name }}, archived in Linear`) : name;
}
