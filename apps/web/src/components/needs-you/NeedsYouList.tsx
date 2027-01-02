import {
  needsYouAbout,
  needsYouGroups,
  type NeedsYouItem,
} from "@t3tools/client-runtime/state/needs-you";
import { T, part, plural, useGT } from "gt-react";
import type { ReactNode } from "react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { cn } from "../../lib/utils";
import { RelativeLabel } from "../workflows/WorkflowQuestionCard";

function ItemRow({
  item,
  selected,
  project,
  serverLabel,
  onSelect,
}: {
  readonly item: NeedsYouItem;
  readonly selected: boolean;
  readonly project: ReactNode;
  readonly serverLabel: string | null;
  readonly onSelect: () => void;
}) {
  const locale = useFormattingLocale();
  const where =
    item.kind === "question" ? needsYouAbout(item, locale).join(" · ") : item.thread.title;
  return (
    <li>
      <button
        type="button"
        aria-current={selected ? "true" : undefined}
        onClick={onSelect}
        className={cn(
          // Every row keeps the edge, so the picked one's text stays where it was.
          "flex w-full cursor-pointer flex-col gap-0.5 border-b border-s-2 border-s-transparent px-4 py-2.5 text-left transition-colors hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none",
          selected && "border-s-primary bg-accent",
        )}
      >
        <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <span className="min-w-0 truncate font-medium text-foreground/80 empty:hidden">
            {project}
          </span>
          <span className="ms-auto shrink-0">
            <RelativeLabel value={item.since} />
          </span>
        </span>
        <span className="line-clamp-2 text-sm font-medium break-words">
          {item.kind === "question" ? (
            item.title
          ) : item.request === "approval" ? (
            <T>Waiting for your approval</T>
          ) : (
            <T>Waiting for your answer</T>
          )}
        </span>
        {where === "" && serverLabel === null ? null : (
          <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            {where === "" ? null : <span className="min-w-0 truncate">{where}</span>}
            {serverLabel === null ? null : (
              <span className="shrink-0 rounded border px-1">{serverLabel}</span>
            )}
          </span>
        )}
      </button>
    </li>
  );
}

/**
 * Everything waiting on the user, in its groups, oldest first, or one line saying nothing is. The project names
 * and server labels come from the caller, so the list draws from what it is handed.
 */
export function NeedsYouList({
  items,
  unlisted,
  toRead = false,
  openKey,
  project,
  serverLabel,
  onSelect,
}: {
  readonly items: ReadonlyArray<NeedsYouItem>;
  /** Open workflow questions the servers leave out of their lists. */
  readonly unlisted: number;
  /** Whether there is something to read below: then it can't say that nothing needs the user. */
  readonly toRead?: boolean;
  readonly openKey: string | undefined;
  readonly project: (item: NeedsYouItem) => ReactNode;
  readonly serverLabel: (item: NeedsYouItem) => string | null;
  readonly onSelect: (key: string) => void;
}) {
  const gt = useGT();
  const count = unlisted;
  const more =
    count === 0 ? null : (
      <p className="px-4 py-3 text-xs text-muted-foreground">
        {gt`${plural(
          { count },
          {
            one: part`${{ count }} more workflow question waits that the server leaves out of this list.`,
            other: part`${{ count }} more workflow questions wait that the server leaves out of this list.`,
          },
        )}`}
      </p>
    );
  if (items.length === 0 && more !== null) return more;
  if (items.length === 0) {
    return (
      <p className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
        {toRead ? <T>Nothing waits for your answer.</T> : <T>Nothing needs you right now.</T>}
      </p>
    );
  }
  return (
    <>
      {needsYouGroups(items).map(({ group, items }) => (
        <section key={group} aria-labelledby={`needs-you-${group}`}>
          <h2
            id={`needs-you-${group}`}
            className="px-4 pt-3 pb-1 text-xs font-medium text-muted-foreground"
          >
            {group === "decide" ? (
              <T context="heading over the questions that wait for a decision">Decide</T>
            ) : (
              <T context="heading over what waits for the user to do it elsewhere">
                Only you can do
              </T>
            )}
          </h2>
          <ul aria-labelledby={`needs-you-${group}`}>
            {items.map((item) => (
              <ItemRow
                key={item.key}
                item={item}
                selected={item.key === openKey}
                project={project(item)}
                serverLabel={serverLabel(item)}
                onSelect={() => onSelect(item.key)}
              />
            ))}
          </ul>
        </section>
      ))}
      {more}
    </>
  );
}
