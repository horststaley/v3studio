import type { UnreadAnswer } from "@t3tools/client-runtime/state/unread-answers";
import { T, useGT } from "gt-react";
import type { ReactNode } from "react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { RelativeLabel } from "../workflows/WorkflowQuestionCard";

function AnswerRow({
  item,
  selected,
  project,
  serverLabel,
  onSelect,
}: {
  readonly item: UnreadAnswer;
  readonly selected: boolean;
  readonly project: ReactNode;
  readonly serverLabel: string | null;
  readonly onSelect: () => void;
}) {
  const gt = useGT();
  const count = item.answer.earlier.length;
  return (
    <li>
      <button
        type="button"
        aria-current={selected ? "true" : undefined}
        onClick={onSelect}
        className={cn(
          "flex w-full cursor-pointer flex-col gap-0.5 border-b border-s-2 border-s-transparent px-4 py-2.5 text-left transition-colors hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none",
          selected && "border-s-primary bg-accent",
        )}
      >
        <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <span className="min-w-0 truncate font-medium text-foreground/80 empty:hidden">
            {project}
          </span>
          <span className="ms-auto shrink-0">
            <RelativeLabel value={item.answer.completedAt} />
          </span>
        </span>
        <span className="w-full truncate text-sm font-medium" dir="auto">
          {item.thread.title}
        </span>
        <span className="line-clamp-2 text-sm break-words text-muted-foreground" dir="auto">
          {item.answer.text}
        </span>
        {count === 0 && serverLabel === null ? null : (
          <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            {count === 0 ? null : (
              <span>
                {gt({
                  context: "under a chat's newest unread answer: how many more unread ones it has",
                })`and ${{ count }} more`}
              </span>
            )}
            {serverLabel === null ? null : (
              <span className="shrink-0 rounded border px-1">{serverLabel}</span>
            )}
          </span>
        )}
      </button>
    </li>
  );
}

/** Each chat's newest answer that the owner hasn't read, with their number and a way to clear them. */
export function ToReadList({
  answers,
  openKey,
  project,
  serverLabel,
  onSelect,
  onMarkAll,
}: {
  readonly answers: ReadonlyArray<UnreadAnswer>;
  readonly openKey: string | undefined;
  readonly project: (item: UnreadAnswer) => ReactNode;
  readonly serverLabel: (item: UnreadAnswer) => string | null;
  readonly onSelect: (key: string) => void;
  readonly onMarkAll: () => void;
}) {
  if (answers.length === 0) return null;
  return (
    <section aria-labelledby="needs-you-read">
      <div className="flex items-center gap-1.5 px-4 pt-3 pb-1 text-xs text-muted-foreground">
        <h2 id="needs-you-read" className="font-medium">
          <T context="heading over the agents' answers that the user hasn't read">To read</T>
        </h2>
        <span className="tabular-nums">{answers.length}</span>
        <div className="-me-2 ms-auto">
          <Button size="xs" variant="ghost" onClick={onMarkAll}>
            <T>Mark all as read</T>
          </Button>
        </div>
      </div>
      <ul aria-labelledby="needs-you-read">
        {answers.map((item) => (
          <AnswerRow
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
  );
}
