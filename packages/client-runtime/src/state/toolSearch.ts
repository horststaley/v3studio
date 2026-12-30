import {
  PACKAGE_SEARCH_STEP,
  PACKAGE_SEARCH_WORKFLOW,
  PackageSearchResult,
} from "@t3tools/contracts/projectSetup";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { MarkedText, translatableMessage } from "../errors/translatable.ts";
import { request } from "../rpc/client.ts";
import type * as EnvironmentSessions from "./environmentSessions.ts";
import { createEnvironmentQueryAtomFamily, runEnvironmentRpcCommand } from "./runtime.ts";

export class ToolSearchError extends Schema.TaggedError<ToolSearchError>()("ToolSearchError", {
  message: Schema.String,
  i18nMessage: Schema.optionalKey(MarkedText),
}) {}

const decodeFound = Schema.decodeUnknownOption(PackageSearchResult);

/** Has the server look for tools, and waits for what it finds. */
const searchTools = Effect.fn("searchTools")(function* (query: string) {
  const { target } = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const random = yield* SecureRandom.SecureRandom;
  const { runId } = yield* runEnvironmentRpcCommand(
    target.environmentId,
    WS_METHODS.workflowsStart,
    {
      workflow: PACKAGE_SEARCH_WORKFLOW,
      payload: { query },
      idempotencyKey: yield* random.uuidV4(),
    },
  );
  const { steps } = yield* request(WS_METHODS.workflowsGet, { runId }).pipe(
    Effect.repeat({
      schedule: Schedule.spaced("500 millis"),
      until: ({ run }) => run.endedAt !== null || run.status === "paused",
    }),
  );
  const found = decodeFound(steps.find(({ name }) => name === PACKAGE_SEARCH_STEP)?.result);
  if (Option.isSome(found)) return found.value;
  return yield* new ToolSearchError(
    translatableMessage(msg("The list of tools can't be read now.")),
  );
});

/**
 * What a search for a project's tools finds. Each is a run on the server, so an answer is kept
 * and never asked for again by itself; `refresh` after a failure searches again.
 */
export const createToolSearchAtoms = <R, E>(
  runtime: Atom.AtomRuntime<
    | EnvironmentRegistry.EnvironmentRegistry
    | EnvironmentSessions.EnvironmentSessions
    | SecureRandom.SecureRandom
    | R,
    E
  >,
) =>
  createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:tool-search",
    staleTimeMs: Number.POSITIVE_INFINITY,
    execute: (
      { query }: { readonly query: string },
      _emit: (value: PackageSearchResult) => Effect.Effect<void>,
      previous: Option.Option<PackageSearchResult>,
    ) => (Option.isSome(previous) ? Effect.succeed(previous.value) : searchTools(query)),
  });
