import * as Effect from "effect/Effect";

import { checkOptions } from "./options.ts";
import type { StepRow } from "./WorkflowStore.ts";

/** What a step's outcome function may give: a line, or a line with points under it. */
export type StepOutcome =
  | string
  | { readonly text: string; readonly points?: ReadonlyArray<string> }
  | undefined;

/** Something that waits for a step, as a row under it: "Reviewer 2", "Waits for reviewer 1". */
export interface StepWaiting {
  readonly title: string;
  readonly note: string;
}

type Bookkeeping<A> = boolean | ((value: A) => boolean);

/**
 * How a step reads to a person. None of it is journaled, so adding or changing it never disturbs
 * a replay; a step keeps the words it had when it ran.
 */
export interface StepLabel<A = unknown> {
  /** The step in words, as a row reads while it runs: "Kimi is reviewing". */
  readonly title?: string;
  /** The heading it sits under, such as "Round 1". */
  readonly group?: string;
  /**
   * What it was asked to do, as its sheet shows from the start: a line, or a line with points
   * under it, such as the findings a fix works on.
   */
  readonly task?: string | { readonly text: string; readonly points?: ReadonlyArray<string> };
  /** What steps under the same words that run at once are called together: "2 reviews". */
  readonly together?: string;
  /** What waits for it to complete, each a row under it until then: "Waits for reviewer 1". */
  readonly waiting?: ReadonlyArray<StepWaiting>;
  /**
   * The part of the run it belongs to, in words: "Checking the release". Steps in a row under the
   * same section are one row, folded until someone opens it. `stopped` is what that row says once
   * it failed, or the run stopped partway through it: "The check of the release stopped".
   */
  readonly section?: string | { readonly text: string; readonly stopped?: string };
  /**
   * Bookkeeping a person need not follow, or what decides it from the step's value. As
   * `{ onceDone }` the step shows while it runs, and is bookkeeping only from its end.
   */
  readonly bookkeeping?: Bookkeeping<A> | { readonly onceDone: Bookkeeping<A> };
  /** What it came to, from its value: "Kimi approved". */
  readonly outcome?: (value: A) => StepOutcome;
}

/** What the store keeps of a label as the step starts. */
export interface LabelStart {
  readonly title: string | null;
  readonly group: string | null;
  readonly task: string | null;
  readonly taskPoints: ReadonlyArray<string>;
  readonly together: string | null;
  readonly waiting: ReadonlyArray<StepWaiting>;
  readonly section: string | null;
  readonly sectionStopped: string | null;
  readonly bookkeeping: boolean;
}

/** What the store keeps of a label once the step completes. */
export interface LabelEnd {
  readonly outcome: string | null;
  readonly points: ReadonlyArray<string>;
  readonly bookkeeping: boolean;
}

const LABEL_OPTIONS = [
  "title",
  "group",
  "task",
  "together",
  "waiting",
  "section",
  "bookkeeping",
  "outcome",
];

/** Refuses a label a workflow file got wrong, as `checkOptions` does: the file is not type-checked. */
export const checkLabel = (what: string, label: unknown) => {
  if (label === undefined) return;
  if (typeof label !== "object" || label === null) {
    throw new Error(`${what}'s \`label\` must be an object such as { title: "Reads the ticket" }.`);
  }
  checkOptions(`${what}'s label`, label, LABEL_OPTIONS);
  const { title, group, task, together, waiting, section, bookkeeping, outcome } = label as Record<
    string,
    unknown
  >;
  for (const [key, value] of [
    ["title", title],
    ["group", group],
    ["together", together],
  ] as const) {
    if (value !== undefined && typeof value !== "string") {
      throw new Error(`${what}'s label \`${key}\` must be a string.`);
    }
  }
  if (waiting !== undefined && !(Array.isArray(waiting) && waiting.every(isWaiting))) {
    throw new Error(
      `${what}'s label \`waiting\` must be a list of { title, note } with both strings.`,
    );
  }
  if (section !== undefined && typeof section !== "string") {
    if (typeof section === "object" && section !== null) {
      checkOptions(`${what}'s label \`section\``, section, ["text", "stopped"]);
    }
    const { text, stopped } = (section ?? {}) as Record<string, unknown>;
    if (typeof text !== "string" || (stopped !== undefined && typeof stopped !== "string")) {
      throw new Error(
        `${what}'s label \`section\` must be a string, or { text, stopped } with both strings.`,
      );
    }
  }
  if (task !== undefined && typeof task !== "string") {
    if (typeof task === "object" && task !== null) {
      checkOptions(`${what}'s label \`task\``, task, ["text", "points"]);
    }
    const { text, points } = (typeof task === "object" && task !== null ? task : {}) as Record<
      string,
      unknown
    >;
    if (
      typeof text !== "string" ||
      (points !== undefined &&
        (!Array.isArray(points) || points.some((point) => typeof point !== "string")))
    ) {
      throw new Error(
        `${what}'s label \`task\` must be a string, or { text, points } with points a list of strings.`,
      );
    }
  }
  const shownFirst = typeof bookkeeping === "object" && bookkeeping !== null;
  if (shownFirst) checkOptions(`${what}'s label \`bookkeeping\``, bookkeeping, ["onceDone"]);
  const decides = shownFirst
    ? (bookkeeping as { readonly onceDone?: unknown }).onceDone
    : bookkeeping === undefined
      ? false
      : bookkeeping;
  if (typeof decides !== "boolean" && typeof decides !== "function") {
    throw new Error(
      `${what}'s label \`bookkeeping\` must be true, false or a function, or { onceDone } with one of them.`,
    );
  }
  if (outcome !== undefined && typeof outcome !== "function") {
    throw new Error(`${what}'s label \`outcome\` must be a function of the step's value.`);
  }
};

const isWaiting = (value: unknown): value is StepWaiting =>
  typeof value === "object" &&
  value !== null &&
  "title" in value &&
  typeof value.title === "string" &&
  "note" in value &&
  typeof value.note === "string";

const words = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value : null;

/** A line and the points under it, as a task or an outcome gives them: points need a line. */
const lineAndPoints = (given: StepOutcome) => {
  const text =
    typeof given === "object" && given !== null ? words(given.text) : words(given ?? null);
  const points =
    text !== null && typeof given === "object" && given !== null && Array.isArray(given.points)
      ? given.points.flatMap((point) => (words(point) === null ? [] : [point]))
      : [];
  return { text, points };
};

/**
 * A label as its step starts: one decided by the step's value counts as bookkeeping till then,
 * unless it's `onceDone`.
 */
export const labelStart = (label: StepLabel<never> | undefined): LabelStart | undefined => {
  if (label === undefined) return undefined;
  const task = lineAndPoints(label.task);
  const section = typeof label.section === "string" ? { text: label.section } : label.section;
  return {
    title: label.title ?? null,
    group: label.group ?? null,
    task: task.text,
    taskPoints: task.points,
    together: label.together ?? null,
    waiting: label.waiting ?? [],
    section: section?.text ?? null,
    sectionStopped: section?.stopped ?? null,
    bookkeeping: label.bookkeeping === true || typeof label.bookkeeping === "function",
  };
};

/**
 * A label once its step completed with `value`. The workflow's functions are its own code, so one
 * that throws or gives something else leaves the step with no outcome, never failing it.
 */
export const labelEnd = <A>(
  label: StepLabel<A> | undefined,
  value: A,
): Effect.Effect<LabelEnd | undefined> =>
  label === undefined ||
  (label.outcome === undefined && typeof (label.bookkeeping ?? false) === "boolean")
    ? Effect.undefined
    : Effect.sync(() => {
        const { text, points } = lineAndPoints(attempt(() => label.outcome?.(value)));
        const decides =
          typeof label.bookkeeping === "object" ? label.bookkeeping.onceDone : label.bookkeeping;
        const decided = typeof decides === "function" ? attempt(() => decides(value)) : decides;
        return { outcome: text, points, bookkeeping: decided === true };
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

const readList = <A>(json: string | null, is: (value: unknown) => value is A): ReadonlyArray<A> => {
  if (json === null) return [];
  try {
    const list: unknown = JSON.parse(json);
    return Array.isArray(list) ? list.filter(is) : [];
  } catch {
    return [];
  }
};
const isText = (value: unknown): value is string => typeof value === "string";

/** A step row's label, as a run's detail lists it: only the parts it has. */
export const stepLabelFields = (row: StepRow) => {
  const points = readList(row.points_json, isText);
  const taskPoints = readList(row.task_points_json, isText);
  const waiting = readList(row.waiting_json, isWaiting);
  return {
    ...(row.title === null ? {} : { title: row.title }),
    ...(row.task === null ? {} : { task: row.task }),
    ...(taskPoints.length === 0 ? {} : { taskPoints }),
    ...(row.outcome === null ? {} : { outcome: row.outcome }),
    ...(points.length === 0 ? {} : { points }),
    ...(row.group_name === null ? {} : { group: row.group_name }),
    ...(row.together === null ? {} : { together: row.together }),
    ...(waiting.length === 0 ? {} : { waiting }),
    ...(row.section === null ? {} : { section: row.section }),
    ...(row.section_stopped === null ? {} : { sectionStopped: row.section_stopped }),
    ...(row.bookkeeping === null || Number(row.bookkeeping) === 0 ? {} : { bookkeeping: true }),
  };
};
