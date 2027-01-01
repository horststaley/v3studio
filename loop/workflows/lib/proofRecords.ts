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

/** When a proof was sent; for one sent before runs kept that, when its record changed last. */
export const sentAt = (record: ProofRecord) => record.sent?.at ?? record.at;

/**
 * When proofs went into which Aristotle project, of every V3 Studio project: several can share one,
 * which then shows what the later proof made of it. Nothing else of another project's is read out.
 */
export const allSends = Effect.map(store.entries(keys.PROOF_RECORDS, Records), (entries) =>
  entries.flatMap(({ value }) =>
    Object.values(value).flatMap((record) => {
      const into = record.state === "never" ? undefined : (record.on?.project ?? record.sent?.into);
      return [
        ...(record.lost === undefined ? [] : [record.lost]),
        ...(into === undefined ? [] : [{ into, at: sentAt(record) }]),
      ];
    }),
  ),
);
