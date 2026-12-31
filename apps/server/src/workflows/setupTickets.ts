// What a run that sets a project up may bind: the list of tickets on the card its owner said Yes to.
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { PROJECT_SETUP_QUESTION, PROJECT_SETUP_WORKFLOW } from "@t3tools/contracts/projectSetup";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { TicketMove } from "./ticketLists.ts";
import { WorkflowProjectsError } from "./WorkflowProjects.ts";
import type { WorkflowStore } from "./WorkflowStore.ts";

const Place = Schema.Struct({ tracker: Schema.String, scope: Schema.String });
const asked = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      data: Schema.Struct({
        settings: Schema.Struct({
          project: ProjectId,
          tickets: Place,
          from: Schema.optional(Place),
          labels: Schema.Array(Schema.String),
        }),
      }),
    }),
  ),
);
/** A Yes from an app the owner is signed in to. */
const answered = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      choice: Schema.Literal("Set up"),
      answeredBySession: Schema.String.check(Schema.isNonEmpty()),
    }),
  ),
);

/** The move that the owner of `runId`'s setup said Yes to. */
export const approvedMove = Effect.fn("setupTickets.approvedMove")(function* (
  store: Pick<WorkflowStore["Service"], "run" | "steps">,
  runId: string,
) {
  const run = yield* store.run(runId);
  const question =
    run?.workflow === PROJECT_SETUP_WORKFLOW && run.ended_at === null
      ? (yield* store.steps(runId)).find(
          (one) => one.name === PROJECT_SETUP_QUESTION && one.status === "completed",
        )
      : undefined;
  const read = Option.all({
    asked: asked(question?.request_json),
    answered: answered(question?.result_json),
  });
  if (Option.isNone(read)) {
    return yield* new WorkflowProjectsError({
      reason: "Only a project's setup may change where its tickets live, after its owner's Yes.",
    });
  }
  const { project, tickets, from, labels } = read.value.asked.data.settings;
  return { project, tickets, from, labels } satisfies TicketMove;
});
