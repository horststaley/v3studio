import { workflowWakeDays } from "@t3tools/client-runtime/workflow-list";
import type { WorkflowStep } from "@t3tools/contracts/workflow";
import { T, useGT, useMessages } from "gt-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { cn } from "../../lib/utils";

/** A dispatcher's run as the times it was woken: when, why, and how its answer began. */
export function WorkflowWakeLog({ steps }: { readonly steps: ReadonlyArray<WorkflowStep> }) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const nowMs = Date.parse(`${useNowMinute()}:00.000Z`);
  const days = workflowWakeDays(steps, m, { locale, nowMs });
  if (days.length === 0) {
    return (
      <p className="mt-4 text-sm text-muted-foreground">
        <T>Nothing has woken it yet.</T>
      </p>
    );
  }
  return days.map(({ day, lines }) => (
    <section key={day} className="mt-5 max-w-3xl">
      <h3 className="text-xs font-semibold text-foreground">{day}</h3>
      <ul className="mt-1 divide-y">
        {lines.map(({ step, time, why, answer, status }) => (
          <li key={step} className="flex gap-3 py-2 text-sm">
            <span className="w-16 shrink-0 text-xs leading-5 text-muted-foreground tabular-nums">
              {time}
            </span>
            <span className="min-w-0 flex-1">
              <span dir="auto" className="block font-medium break-words">
                {why}
              </span>
              <span
                dir="auto"
                className={cn(
                  "line-clamp-3 break-words",
                  status === "failed" ? "text-destructive-foreground" : "text-muted-foreground",
                )}
              >
                {status === "running"
                  ? gt({ context: "a dispatcher that is answering now" })`Working on it`
                  : (answer ?? gt`It wrote nothing.`)}
              </span>
            </span>
          </li>
        ))}
      </ul>
    </section>
  ));
}
