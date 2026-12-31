import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { IssueTrackerKind } from "@t3tools/contracts/issue";
import { WorkflowReferenceKind } from "@t3tools/contracts/workflow";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

/**
 * Since when a run's trackers hold: a run about a ticket, and every run it invoked, finishes with
 * the trackers projects had when the first of them about a ticket began. Null for a run about no
 * ticket, such as a sweep, which reads the trackers projects have now.
 */
export const runTrackersSince = (sql: SqlClient.SqlClient, runId: string) =>
  sql<{ readonly started_at: string }>`
    WITH RECURSIVE above (run_id, parent_run_id, started_at, subject_kind, depth) AS (
      SELECT run_id, parent_run_id, started_at, subject_kind, 0 FROM workflow_runs
      WHERE run_id = ${runId}
      UNION
      SELECT r.run_id, r.parent_run_id, r.started_at, r.subject_kind, a.depth + 1
      FROM above a JOIN workflow_runs r ON r.run_id = a.parent_run_id
    )
    SELECT a.started_at FROM above a
    WHERE a.subject_kind = ${WorkflowReferenceKind.issue} OR EXISTS (
      SELECT 1 FROM workflow_run_references ref
      WHERE ref.run_id = a.run_id AND ref.origin = 'trigger' AND ref.kind = ${WorkflowReferenceKind.issue}
    )
    ORDER BY a.depth DESC LIMIT 1
  `.pipe(
    Effect.map((rows) => rows[0]?.started_at ?? null),
    Effect.orDie,
  );

/**
 * How many runs going finish with `tracker` for a project: about one of its tickets there, or
 * invoked by a run that was, ended or not. What a counted run invoked is part of it.
 */
export const ticketRunsGoing = Effect.fn("runTrackers.ticketRunsGoing")(function* (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
  tracker: IssueTrackerKind,
) {
  const [row] = yield* sql<{ readonly going: number }>`
    WITH RECURSIVE above (going, run_id, parent_run_id) AS (
      SELECT run_id, run_id, parent_run_id FROM workflow_runs WHERE ended_at IS NULL
      UNION
      SELECT a.going, r.run_id, r.parent_run_id
      FROM above a JOIN workflow_runs r ON r.run_id = a.parent_run_id
    ), held AS (
      SELECT DISTINCT a.going FROM above a
      JOIN workflow_runs r ON r.run_id = a.run_id
      LEFT JOIN workflow_run_references ref ON ref.run_id = r.run_id
        AND ref.origin = 'trigger' AND ref.kind = ${WorkflowReferenceKind.issue}
      WHERE (r.subject_kind = ${WorkflowReferenceKind.issue}
          AND json_extract(r.subject_json, '$.address.projectId') = ${projectId}
          AND json_extract(r.subject_json, '$.address.tracker') = ${tracker})
        OR (json_extract(ref.address_json, '$.projectId') = ${projectId}
          AND json_extract(ref.address_json, '$.tracker') = ${tracker})
    )
    SELECT COUNT(*) AS going FROM held h JOIN workflow_runs r ON r.run_id = h.going
    WHERE r.parent_run_id IS NULL OR r.parent_run_id NOT IN (SELECT going FROM held)
  `;
  return row?.going ?? 0;
});
