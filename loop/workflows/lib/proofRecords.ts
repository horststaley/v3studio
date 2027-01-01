// What a run keeps of each of its proofs for the project's dispatcher, whose box has no way to ask
// Aristotle: where the proof went and how it stands, from just before its send. Written in the
// steps that learn it, so it says what the run knows.
import * as keys from "./keys.ts";
import { ProofRecord } from "./schemas.ts";

const { store } = T3;

const Records = Schema.Record(Schema.String, ProofRecord);

/** A run's proofs, by what their steps' names start with: `spec`, or `proof/<round>`. */
export const recordsOf = (projectId: string, runId: string) =>
  store.entry(keys.proofRecordsOf(projectId, runId), Records);

/** Every proof the runs of a V3 Studio project kept, the one that changed last first. */
export const allRecords = (projectId: string) =>
  Effect.map(store.entries(keys.proofRecords(projectId), Records), (entries) =>
    entries
      .flatMap(({ key, value }) =>
        Object.values(value).map((record) => ({
          ...record,
          runId: key.slice(keys.proofRecords(projectId).length, -1),
        })),
      )
      .toSorted((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)),
  );

/**
 * When proofs went into which Aristotle project, of every V3 Studio project: several can share one,
 * which then shows what the later proof made of it. `own` are those of `projectId`; of another's,
 * nothing else is read out. One sent before runs kept when isn't among them, and was sent before all
 * that are.
 */
export const allSends = (projectId: string) =>
  Effect.map(store.entries(keys.PROOF_RECORDS, Records), (entries) =>
    entries.flatMap(({ key, value }) => {
      const own = key.startsWith(keys.proofRecords(projectId));
      return Object.values(value).flatMap((record) => {
        const into =
          record.state === "never" ? undefined : (record.on?.project ?? record.sent?.into);
        return [
          ...(record.lost === undefined ? [] : [{ ...record.lost, own }]),
          ...(into === undefined || record.sent === undefined
            ? []
            : [{ into, at: record.sent.at, own }]),
        ];
      });
    }),
  );
