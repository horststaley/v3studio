import type { ReactNode } from "react";

/** Tickets and settings show only on the highlighted row; the pin keeps the far-right column. */
export function ProjectRowActions(props: {
  readonly tickets?: ReactNode;
  readonly settings?: ReactNode;
  readonly pin?: ReactNode;
}) {
  return (
    <span className="ml-auto flex shrink-0 items-center pointer-coarse:gap-1">
      {props.settings || props.tickets ? (
        <span className="flex pointer-fine:invisible pointer-fine:in-data-highlighted:visible">
          {props.tickets}
          {props.settings}
        </span>
      ) : null}
      {props.pin ?? <span className="size-7 sm:size-6" />}
    </span>
  );
}
