import { T, useGT, Var } from "gt-react";
import { FolderIcon, PlusIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "../ui/select";

const ADD = "\u0000add";

export interface FrameEntry {
  readonly name: string;
  readonly title: string;
  /** Said beside it, where it starts no runs. */
  readonly state: "waiting" | "off" | null;
}

/**
 * The settings of the picked entry, and the picker of it: beside them in a wide window, and above
 * everything in a narrow one, where it stays while the page scrolls.
 */
export function WorkflowSettingsFrame({
  title,
  description,
  entries,
  picked,
  noun,
  setsUp,
  canAdd,
  onPick,
  onAdd,
  children,
}: {
  readonly title: string;
  readonly description: string | undefined;
  readonly entries: ReadonlyArray<FrameEntry>;
  readonly picked: string | null;
  /** What an entry is called; none for settings without entries. */
  readonly noun: string | undefined;
  /** Whether a new one is set up on a page of its own. */
  readonly setsUp: boolean;
  readonly canAdd: boolean;
  readonly onPick: (name: string) => void;
  readonly onAdd: () => void;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const said = (entry: FrameEntry) =>
    entry.state === "waiting"
      ? gt`${{ name: entry.title }} (waiting)`
      : entry.state === "off"
        ? gt`${{ name: entry.title }} (off)`
        : entry.title;
  const shown = entries.find(({ name }) => name === picked);
  const label = shown === undefined ? gt`No ${{ noun: noun ?? "" }} yet` : said(shown);
  const add = setsUp ? (
    <T>Set up a project</T>
  ) : (
    <T>
      Add <Var>{noun}</Var>
    </T>
  );
  return (
    <div className="mx-auto w-full max-w-5xl px-3 py-4 sm:px-6 sm:py-6">
      {noun === undefined ? null : (
        <div className="sticky top-0 z-10 -mx-3 -mt-4 mb-4 border-b bg-background px-3 py-2 sm:-mx-6 sm:-mt-6 sm:px-6 md:hidden">
          <Select
            value={picked}
            onValueChange={(next) => {
              if (next === ADD) onAdd();
              else if (next !== null) onPick(next);
            }}
          >
            <SelectTrigger
              aria-label={shown === undefined ? label : gt`Settings for ${{ name: label }}`}
            >
              <FolderIcon />
              <SelectValue>{label}</SelectValue>
            </SelectTrigger>
            {/* Under the picker and as wide: over it, the list would leave a narrow window. */}
            <SelectPopup alignItemWithTrigger={false}>
              {entries.map((entry) => (
                <SelectItem key={entry.name} value={entry.name}>
                  {said(entry)}
                </SelectItem>
              ))}
              {entries.length === 0 ? null : <SelectSeparator />}
              <SelectItem value={ADD} disabled={!canAdd}>
                {add}
              </SelectItem>
            </SelectPopup>
          </Select>
        </div>
      )}
      <div className="mb-4 space-y-1 px-1">
        <h2 className="text-lg font-semibold">{title}</h2>
        {description ? <p className="text-sm text-muted-foreground">{description}</p> : null}
      </div>
      {/* Isolated, so a layer of its own in a setting, such as an icon's badge, stays under the bar. */}
      <div className="isolate flex flex-col gap-4 md:grid md:grid-cols-[13rem_minmax(0,1fr)] md:items-start md:gap-6">
        <nav aria-label={gt`Settings to show`} className="hidden md:sticky md:top-4 md:block">
          <ul className="space-y-0.5">
            {entries.map((entry) => (
              <li key={entry.name}>
                <button
                  type="button"
                  aria-current={picked === entry.name ? "page" : undefined}
                  onClick={() => onPick(entry.name)}
                  className="flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-sm hover:bg-accent aria-[current=page]:bg-accent aria-[current=page]:font-medium"
                >
                  <span className="truncate">{entry.title}</span>
                  {entry.state === "waiting" ? (
                    <Badge variant="outline">
                      <T context="a workflow project that waits for the server's files">Waiting</T>
                    </Badge>
                  ) : entry.state === "off" ? (
                    <Badge variant="outline">
                      <T context="a workflow project turned off">Off</T>
                    </Badge>
                  ) : null}
                </button>
              </li>
            ))}
            {noun === undefined ? null : (
              <li>
                <Button
                  size="sm"
                  variant="ghost"
                  className="w-full justify-start"
                  disabled={!canAdd}
                  onClick={onAdd}
                >
                  <PlusIcon />
                  {add}
                </Button>
              </li>
            )}
          </ul>
        </nav>
        <div className="min-w-0 space-y-5">{children}</div>
      </div>
    </div>
  );
}
