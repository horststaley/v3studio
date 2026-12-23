import * as Effect from "effect/Effect";

import { checkOptions } from "./options.ts";
import type { StepRow } from "./WorkflowStore.ts";

/** What a step's outcome function may give: a line, or a line with points under it. */
export type StepOutcome =
  | string
  | { readonly text: string; readonly points?: ReadonlyArray<string> }
  | undefined;

/**
 * How a step reads to a person. None of it is journaled, so adding or changing it never disturbs
 * a replay; a step keeps the words it had when it ran.
 */
export interface StepLabel<A = unknown> {
  /** The step in words, as a row reads while it runs: "Kimi is reviewing". */
  readonly title?: string;
  /** The heading it sits under, such as "Round 1". */
  readonly group?: string;
  /** Bookkeeping a person need not follow, or what decides it from the step's value. */
  readonly bookkeeping?: boolean | ((value: A) => boolean);
  /** What it came to, from its value: "Kimi approved". */
  readonly outcome?: (value: A) => StepOutcome;
}

/** What the store keeps of a label as the step starts. */
export interface LabelStart {
  readonly title: string | null;
  readonly group: string | null;
  readonly bookkeeping: boolean;
}

/** What the store keeps of a label once the step completes. */
export interface LabelEnd {
  readonly outcome: string | null;
  readonly points: ReadonlyArray<string>;
  readonly bookkeeping: boolean;
}

const LABEL_OPTIONS = ["title", "group", "bookkeeping", "outcome"];

/** Refuses a label a workflow file got wrong, as `checkOptions` does: the file is not type-checked. */
export const checkLabel = (what: string, label: unknown) => {
  if (label === undefined) return;
  if (typeof label !== "object" || label === null) {
    throw new Error(`${what}'s \`label\` must be an object such as { title: "Reads the ticket" }.`);
  }
  checkOptions(`${what}'s label`, label, LABEL_OPTIONS);
  const { title, group, bookkeeping, outcome } = label as Record<string, unknown>;
  for (const [key, value] of [
    ["title", title],
    ["group", group],
  ] as const) {
    if (value !== undefined && typeof value !== "string") {
      throw new Error(`${what}'s label \`${key}\` must be a string.`);
    }
  }
  if (
    bookkeeping !== undefined &&
    typeof bookkeeping !== "boolean" &&
    typeof bookkeeping !== "function"
  ) {
    throw new Error(`${what}'s label \`bookkeeping\` must be true, false or a function.`);
  }
  if (outcome !== undefined && typeof outcome !== "function") {
    throw new Error(`${what}'s label \`outcome\` must be a function of the step's value.`);
  }
};

/** A label as its step starts: one decided by the step's value counts as bookkeeping till then. */
export const labelStart = (label: StepLabel<never> | undefined): LabelStart | undefined =>
  label === undefined
    ? undefined
    : {
        title: label.title ?? null,
        group: label.group ?? null,
        bookkeeping: label.bookkeeping !== undefined && label.bookkeeping !== false,
      };

const words = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value : null;

/**
 * A label once its step completed with `value`. The workflow's functions are its own code, so one
 * that throws or gives something else leaves the step with no outcome, never failing it.
 */
export const labelEnd = <A>(
  label: StepLabel<A> | undefined,
  value: A,
): Effect.Effect<LabelEnd | undefined> =>
  label === undefined || (label.outcome === undefined && typeof label.bookkeeping !== "function")
    ? Effect.undefined
    : Effect.sync(() => {
        const said = attempt(() => label.outcome?.(value));
        const text =
          typeof said === "object" && said !== null ? words(said.text) : words(said ?? null);
        const points =
          typeof said === "object" && said !== null && Array.isArray(said.points)
            ? said.points.flatMap((point) => (words(point) === null ? [] : [point]))
            : [];
        const decided =
          typeof label.bookkeeping === "function"
            ? attempt(() => (label.bookkeeping as (value: A) => boolean)(value))
            : label.bookkeeping;
        return {
          outcome: text,
          points: text === null ? [] : points,
          bookkeeping: decided === true,
        };
      });

function attempt<A>(run: () => A): A | undefined {
  try {
    return run();
  } catch {
    return undefined;
  }
}

/** The cleanup a run's end runs: bookkeeping, unless it fails. */
export const END_LABEL: StepLabel = { title: "Cleaning up", bookkeeping: true };

const readPoints = (json: string | null): ReadonlyArray<string> => {
  if (json === null) return [];
  try {
    const points: unknown = JSON.parse(json);
    return Array.isArray(points) ? points.filter((point) => typeof point === "string") : [];
  } catch {
    return [];
  }
};

/** A step row's label, as a run's detail lists it: only the parts it has. */
export const stepLabelFields = (row: StepRow) => {
  const points = readPoints(row.points_json);
  return {
    ...(row.title === null ? {} : { title: row.title }),
    ...(row.outcome === null ? {} : { outcome: row.outcome }),
    ...(points.length === 0 ? {} : { points }),
    ...(row.group_name === null ? {} : { group: row.group_name }),
    ...(row.bookkeeping === null || Number(row.bookkeeping) === 0 ? {} : { bookkeeping: true }),
  };
};
