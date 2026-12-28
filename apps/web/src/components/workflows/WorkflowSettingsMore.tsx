import type { ReactNode } from "react";
import { T, useGT, useMessages, Var } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import {
  type FoldedNote,
  saidValue,
  type SettingsNames,
} from "@t3tools/client-runtime/workflow-settings";

import { cn } from "~/lib/utils";
import { SettingsGroup } from "../settings/SettingsGroup";
import { Badge } from "../ui/badge";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";

/** One folded setting a person must still hear of: its value, and what is wrong or unsaved. */
function NoteLine({
  note,
  shared,
  zone,
  names,
}: {
  readonly note: FoldedNote;
  /** The heading of the settings that every entry shares, for one of those. */
  readonly shared: string | null;
  readonly zone: string | null;
  readonly names: SettingsNames;
}) {
  const m = useMessages();
  const value = saidValue(note.field, note.value, names, m);
  return (
    <li className="space-y-0.5">
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span>
          {shared === null ? null : `${shared}: `}
          {note.field.title}:{" "}
          {note.missing ? (
            <span className="text-warning-foreground">
              <T context="a setting that needs a value and has none">not set yet</T>
            </span>
          ) : (
            <span className="font-medium">{zone === null ? value : `${value}, ${zone}`}</span>
          )}
        </span>
        {note.unsaved ? (
          <Badge variant="warning">
            <T context="a setting edited and not saved yet">Not saved yet</T>
          </Badge>
        ) : null}
      </p>
      {note.problems.map((problem) => (
        <p key={problem} className="text-xs text-destructive-foreground" role="alert">
          {problem}
        </p>
      ))}
    </li>
  );
}

/**
 * The settings people seldom change, folded. While it is, what a person must still hear of stands
 * under it: a setting with no value, one with a problem, an edit not saved, and changed values.
 */
export function WorkflowSettingsMore({
  open,
  onOpenChange,
  groups,
  notes,
  others,
  sharedTitle,
  zoneOf,
  names,
  children,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** The headings inside, which say what is there while it is folded. */
  readonly groups: ReadonlyArray<string>;
  readonly notes: ReadonlyArray<FoldedNote>;
  readonly others: number;
  /** What stands before a setting that every entry shares and that has no heading of its own. */
  readonly sharedTitle: string;
  readonly zoneOf: (note: FoldedNote) => string | null;
  readonly names: SettingsNames;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const urgent = notes.filter((note) => note.missing || note.unsaved || note.problems.length > 0);
  const changed = notes.filter((note) => !urgent.includes(note));
  const lines = (listed: ReadonlyArray<FoldedNote>) =>
    listed.map((note) => (
      <NoteLine
        key={`${note.entry ?? ""}/${note.field.key}`}
        note={note}
        shared={note.entry === null ? (note.field.group ?? sharedTitle) : null}
        zone={zoneOf(note)}
        names={names}
      />
    ));
  return (
    <Collapsible open={open} onOpenChange={onOpenChange}>
      <SettingsGroup divided={false}>
        <CollapsibleTrigger
          aria-label={gt`More settings`}
          className="flex min-h-11 w-full items-center gap-2 rounded-xl px-3 py-2 text-left outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-4"
        >
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "size-4 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
              open && "rotate-90",
            )}
          />
          <span className="shrink-0 text-base font-semibold">
            <T context="the settings people seldom change, folded">More</T>
          </span>
          {open ? null : (
            <span className="min-w-0 truncate text-xs text-muted-foreground">
              {groups.join(", ")}
            </span>
          )}
        </CollapsibleTrigger>
        {open || notes.length === 0 ? null : (
          <div className="space-y-2.5 border-t border-border/50 px-3 py-3 text-sm sm:px-4">
            {urgent.length === 0 ? null : <ul className="space-y-1.5">{lines(urgent)}</ul>}
            {changed.length === 0 ? null : (
              <div className="space-y-1">
                <p className="text-xs text-muted-foreground">
                  <T context="settings whose value isn't the standard one">Changed</T>
                </p>
                <ul className="space-y-1">
                  {lines(changed)}
                  {others === 0 ? null : (
                    <li className="text-muted-foreground">
                      <T context="more changed settings than the ones listed">
                        and <Var>{others}</Var> more
                      </T>
                    </li>
                  )}
                </ul>
              </div>
            )}
          </div>
        )}
      </SettingsGroup>
      <CollapsiblePanel animate={false} className="overflow-visible">
        <div className="mt-5 space-y-5">{children}</div>
      </CollapsiblePanel>
    </Collapsible>
  );
}
