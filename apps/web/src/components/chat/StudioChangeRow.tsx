import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { StudioChange } from "@t3tools/contracts/studio";
import { T, useGT, Var } from "gt-react";
import { ArrowRightIcon, SlidersHorizontalIcon } from "lucide-react";
import { use, useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { TimelineRowCtx } from "./timelineRowContext";

/** One setting the Studio chat changed: what it was, what it is, and the way back. */
export function StudioChangeRow({
  change,
  canUndo,
  onUndo,
}: {
  readonly change: StudioChange;
  readonly canUndo: boolean;
  /** Undoes it; resolves to why it wasn't undone, or to null. */
  readonly onUndo: () => Promise<string | null>;
}) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const { undone } = change;
  return (
    <div className="mx-1 flex items-start gap-3 rounded-xl border border-border bg-card px-3 py-2.5 text-sm">
      <SlidersHorizontalIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <p className="font-medium break-words">
          {change.project === undefined ? change.title : `${change.title} · ${change.project}`}
        </p>
        <p className="flex flex-wrap items-center gap-x-1.5 text-muted-foreground text-xs">
          <span className="sr-only">
            <T>Before:</T>
          </span>
          <span className="min-w-0 break-words">{change.before}</span>
          <ArrowRightIcon aria-hidden className="size-3 shrink-0" />
          <span className="sr-only">
            <T>After:</T>
          </span>
          <span
            className={
              undone === null
                ? "min-w-0 break-words text-foreground"
                : "min-w-0 break-words line-through"
            }
          >
            {change.after}
          </span>
        </p>
        {undone === null ? null : (
          <p className="text-muted-foreground text-xs">
            <T>
              Undone from <Var>{undone.by}</Var>
            </T>
          </p>
        )}
        {problem === null || undone !== null ? null : (
          <p role="alert" className="mt-1 text-destructive-foreground text-xs">
            {problem}
          </p>
        )}
      </div>
      {undone === null ? (
        <Button
          size="xs"
          variant="outline"
          aria-label={gt`Undo the change of ${{ setting: change.title }}`}
          disabled={busy || !canUndo}
          onClick={() => {
            setBusy(true);
            void onUndo().then((why) => {
              setProblem(why);
              setBusy(false);
            });
          }}
        >
          <T>Undo</T>
        </Button>
      ) : null}
    </div>
  );
}

/** The change a tool call of the Studio chat made, as it stands now on every device. */
export function StudioChangeTimelineRow({ changeId }: { readonly changeId: string }) {
  const environmentId = use(TimelineRowCtx).activeThreadEnvironmentId;
  const { data } = useEnvironmentQuery(
    serverEnvironment.studioChanges({ environmentId, input: {} }),
  );
  const canUndo = useAtomValue(serverEnvironment.undoStudioChange.permissionAtom(environmentId));
  const undo = useAtomCommand(serverEnvironment.undoStudioChange, {
    label: "studio change undo",
    reportFailure: false,
  });
  const gt = useGT();
  const change = data?.changes.find(({ id }) => id === changeId);
  if (change === undefined) {
    // Not read yet, or so old that the server lists it no more.
    return (
      <p className="mx-1 rounded-xl border border-border bg-card px-3 py-2.5 text-muted-foreground text-sm">
        <T>A setting was changed</T>
      </p>
    );
  }
  return (
    <StudioChangeRow
      change={change}
      canUndo={canUndo}
      onUndo={async () => {
        const result = await undo({ environmentId, input: { id: change.id } });
        if (result._tag === "Success" || isAtomCommandInterrupted(result)) return null;
        const failure = squashAtomCommandFailure(result);
        return failure instanceof Error ? failure.message : gt`It couldn't be undone just now.`;
      }}
    />
  );
}
