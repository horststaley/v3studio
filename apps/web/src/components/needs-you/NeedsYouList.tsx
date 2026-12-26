import type { NeedsYouItem } from "@t3tools/client-runtime/state/needs-you";
import { T, part, plural, useGT } from "gt-react";
import type { ReactNode } from "react";

import { cn } from "../../lib/utils";
import { RelativeLabel } from "../workflows/WorkflowQuestionCard";

function KindLabel({ item }: { readonly item: NeedsYouItem }) {
  const tone =
    item.kind === "question"
      ? "bg-primary/10 text-primary"
      : item.request === "approval"
        ? "bg-warning/12 text-warning-foreground"
        : "bg-info/12 text-info-foreground";
  return (
    <span className={cn("shrink-0 rounded px-1.5 text-2xs leading-4.5 font-medium", tone)}>
      {item.kind === "question" ? (
        <T context="a workflow's question, in the Needs you list">Workflow</T>
      ) : item.request === "approval" ? (
        <T context="a thread waiting for approval, in the Needs you list">Approval</T>
      ) : (
        <T context="a thread waiting for the user's answer, in the Needs you list">Input</T>
      )}
    </span>
  );
}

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
  const where = item.kind === "question" ? (item.run?.title ?? null) : item.thread.title;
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
          <KindLabel item={item} />
          <span className="min-w-0 truncate font-medium text-foreground/80 empty:hidden">
            {project}
          </span>
          {item.kind === "question" && item.subject !== null ? (
            <span className="min-w-0 truncate">{item.subject.label}</span>
          ) : null}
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
        {where === null && serverLabel === null ? null : (
          <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            {where === null ? null : <span className="min-w-0 truncate">{where}</span>}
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
 * Everything waiting on the user, oldest first, or one line saying nothing is. The project names
 * and server labels come from the caller, so the list draws from what it is handed.
 */
export function NeedsYouList({
  items,
  unlisted,
  openKey,
  project,
  serverLabel,
  onSelect,
}: {
  readonly items: ReadonlyArray<NeedsYouItem>;
  /** Open workflow questions the servers leave out of their lists. */
  readonly unlisted: number;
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
        <T>Nothing needs you right now.</T>
      </p>
    );
  }
  return (
    <>
      <ul aria-label={gt`Waiting for you`}>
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
      {more}
    </>
  );
}
