import type { WorkflowStep } from "@t3tools/contracts/workflow";

// How the loop's gate steps read in runs made before its workflow worded them itself: the step
// kept the words "The gate refused" or "The gate passed", and the warden's reply as its result.
// The loop's `loop/workflows/lib/words.ts` words the steps made since, the same way.
const OLD_WORDS = new Set(["The gate refused", "The gate passed"]);

const CONDITIONS = {
  head: "the pull request moved past this commit or closed",
  checks: "its checks, a hold or the branch's rules stop it",
  reviews: "not every reviewer approved this commit",
  merge: "no rule lets it merge",
} as const;
type Condition = keyof typeof CONDITIONS;

const conditionsOf = (reasons: ReadonlyArray<unknown>) => {
  const read = new Map<Condition, string | null>();
  for (const reason of reasons) {
    if (typeof reason !== "string") return null;
    const line = /^(head|checks|reviews|merge): (holds|refused), ([\s\S]*)$/.exec(reason);
    if (line === null) return null;
    read.set(line[1] as Condition, line[2] === "holds" ? null : line[3]!);
  }
  return read.size === Object.keys(CONDITIONS).length ? read : null;
};

const ruleReasons = (why: string) => [
  ...new Set(
    why.split("; ").flatMap((part) => {
      const reason = /^forbid \S+: ([\s\S]+)$/.exec(part)?.[1]?.trim();
      return reason === undefined || reason === "" ? [] : [`The rule says: ${reason}`];
    }),
  ),
];

const checkWords = (part: string) => {
  const unrun = /^(.+) hasn't run(?: from app \d+)?$/.exec(part);
  if (unrun !== null) return `the check “${unrun[1]}” hasn't run`;
  // A check run's `<status>/<conclusion>`, or a commit status's state: "no check is required,
  // so none can say the head is green" names no check.
  const state = /^(.+) is ([a-z_]+\/[a-z_]+|pending|failure|error|success)$/.exec(part);
  if (state === null) return null;
  const [status, conclusion] = state[2]!.split("/");
  const how =
    conclusion === undefined
      ? status === "pending"
        ? "is still running"
        : "failed"
      : status !== "completed"
        ? "is still running"
        : conclusion === "cancelled"
          ? "was cancelled"
          : conclusion === "skipped" || conclusion === "neutral" || conclusion === "stale"
            ? "didn't pass"
            : "failed";
  return `the check “${state[1]}” ${how}`;
};

const checksOf = (why: string) => {
  const each = why.split("; ").map(checkWords);
  return each.every((words) => words !== null) ? (each as ReadonlyArray<string>) : null;
};

const capitalized = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

/** What a gate reply's lines come to, `asked` being whether the owner was asked about its commit. */
function gateWords(
  reasons: ReadonlyArray<unknown>,
  asked: (head: string | undefined) => boolean,
): { readonly outcome: string; readonly points: ReadonlyArray<string> } {
  const read = conditionsOf(reasons);
  if (read === null) return { outcome: "Not merged: the server couldn't check it", points: [] };
  const merge = read.get("merge") ?? null;
  const rules = merge === null ? [] : ruleReasons(merge);
  const refused = [...read].flatMap(([name, why]) => (why === null ? [] : [{ name, why }]));
  const head = reasons
    .map((reason) => /^head: holds, ([0-9a-f]{40}) /.exec(String(reason))?.[1])
    .find((found) => found !== undefined);
  if (refused.length === 1 && refused[0]!.name === "merge" && !asked(head)) {
    return {
      outcome: "Needs your yes to merge",
      points: [...rules, "Checks passed and every reviewer approved this commit"],
    };
  }
  const reads = refused.flatMap(({ name, why }) => {
    if (name === "checks") return checksOf(why) ?? [CONDITIONS.checks];
    if (name === "merge" && rules.length > 0) return ["a rule refuses the merge"];
    return [CONDITIONS[name]];
  });
  return reads.length === 1
    ? { outcome: `Not merged: ${reads[0]}`, points: rules }
    : {
        outcome: `Not merged: ${reads.length} things stop it`,
        points: [...reads.map(capitalized), ...rules],
      };
}

/**
 * What an old gate step of the loop's reads as, from the warden's reply it kept, or null for any
 * other step. Its merge question, `merge/<commit>`, answered before it means the owner was asked.
 */
export function oldGateWords(
  step: Pick<WorkflowStep, "outcome" | "result" | "startedAt">,
  steps: ReadonlyArray<Pick<WorkflowStep, "name" | "kind" | "endedAt">>,
): { readonly outcome: string; readonly points: ReadonlyArray<string> } | null {
  if (step.outcome === undefined || !OLD_WORDS.has(step.outcome)) return null;
  const result = step.result;
  if (result === null || typeof result !== "object" || Array.isArray(result)) return null;
  const { allow, reasons } = result as { readonly allow?: unknown; readonly reasons?: unknown };
  if (typeof allow !== "boolean" || !Array.isArray(reasons)) return null;
  if (allow) return { outcome: "Cleared to merge", points: [] };
  return gateWords(reasons, (head) =>
    steps.some(
      (other) =>
        other.kind === "ask" &&
        other.name === `merge/${head}` &&
        other.endedAt !== null &&
        other.endedAt <= step.startedAt,
    ),
  );
}

// Where one of the warden's lines ends and the next begins, in its lines joined by "; ".
const NEXT_LINE = /; (?=(?:head|checks|reviews|merge): (?:holds|refused), )/;

/**
 * An old run's words that carry the warden's lines joined, as the loop said why it wasn't merged
 * before it worded that itself: "not merged: head: holds, …; checks: refused, …". The lines read
 * as a refusal after the owner was asked; any other text comes back as it is.
 */
export function oldGateRefusal(text: string): string {
  const joined = /^(not merged: )?(head: (?:holds|refused), [\s\S]*)$/.exec(text);
  if (joined === null) return text;
  const reasons = joined[2]!.split(NEXT_LINE);
  if (conditionsOf(reasons) === null) return text;
  const { outcome, points } = gateWords(reasons, () => true);
  const why = [outcome.replace(/^Not merged: /, ""), ...points].join(". ");
  return joined[1] === undefined ? why : `${joined[1]}${why}`;
}
