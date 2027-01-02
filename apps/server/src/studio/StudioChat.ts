// The one Studio chat of this server: found again from whichever device opens it, and made the
// first time. A workflow step starts its thread, as it does a dispatcher's, so the thread carries
// the role that holds its agent to the Studio tool (`studioAgent.ts`).
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isProviderAvailable } from "@t3tools/contracts/server";
import { STUDIO_WORKFLOW, StudioError, type StudioOpenResult } from "@t3tools/contracts/studio";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as Workflows from "../workflows/Workflows.ts";
import { runsInBox } from "./studioAgent.ts";

/** Where that workflow keeps the chat's thread (`STUDIO_THREAD` in `loop/workflows/lib/keys.ts`). */
const STUDIO_THREAD = "engine/studio/thread";
const CLAUDE = "claudeAgent";
/** How long a new chat's thread is waited for, and how often it is looked for. */
const OPENS_WITHIN = "45 seconds";
const LOOK_EVERY = "200 millis";

const fail = (message: string) => new StudioError({ message });
const NOT_NOW = "The Studio chat couldn't be opened just now.";

export class StudioChat extends Context.Service<
  StudioChat,
  {
    /** The chat's thread, made now if there is none, and taken out of the archive. */
    readonly open: Effect.Effect<StudioOpenResult, StudioError>;
  }
>()("t3/studio/StudioChat") {}

const make = Effect.gen(function* () {
  const workflows = yield* Workflows.Workflows;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const settings = yield* ServerSettingsService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  // Two devices that open it at once get one chat: the second finds what the first made.
  const inTurn = (yield* Semaphore.make(1)).withPermits(1);

  /** The thread as it is, unless it was deleted or has moved to another machine. */
  const here = Effect.fn("StudioChat.here")(function* (id: string) {
    const shell = yield* threads
      .getThreadShell(ThreadId.make(id))
      .pipe(Effect.mapError(() => fail(NOT_NOW)));
    return shell === null ||
      shell.deletedAt !== null ||
      shell.handoff?.state === "departing" ||
      shell.handoff?.state === "departed" ||
      shell.workflowRun?.role !== "studio"
      ? undefined
      : shell;
  });

  const known = workflows.stored(STUDIO_THREAD).pipe(
    Effect.mapError(() => fail(NOT_NOW)),
    Effect.flatMap((entries) => {
      const held = entries.find(({ key }) => key === STUDIO_THREAD)?.value;
      return typeof held === "string" ? here(held) : Effect.undefined;
    }),
  );

  /** A run, with the thread it made once its first message is in it: without one, it isn't kept. */
  const look = Effect.fn("StudioChat.look")(function* (runId: string) {
    const { run, steps } = yield* workflows.get(runId).pipe(Effect.mapError(() => fail(NOT_NOW)));
    const id = steps.find(({ threadId }) => threadId !== null)?.threadId;
    const shell = id == null ? undefined : yield* here(id);
    return { run, shell: shell?.latestRunId == null ? undefined : shell };
  });

  /** The thread a run is making. */
  const made = Effect.fn("StudioChat.made")(function* (runId: string) {
    for (;;) {
      const { run, shell } = yield* look(runId);
      if (shell !== undefined) return shell;
      if (run.endedAt !== null || run.status === "paused") {
        return yield* fail(`The Studio chat couldn't be opened: ${run.detail ?? "it was stopped"}`);
      }
      yield* Effect.sleep(LOOK_EVERY);
    }
  });

  /**
   * The server's default model where it is one of Claude's, else the first of Claude's that can
   * run. Only a Claude agent can be held to one tool, and a boxed account's box has no place for
   * this chat.
   */
  const model = Effect.gen(function* () {
    const current = yield* settings.getSettings.pipe(Effect.mapError(() => fail(NOT_NOW)));
    const usable = (yield* registry.getProviders).filter(
      (provider) =>
        provider.driver === CLAUDE &&
        provider.enabled &&
        isProviderAvailable(provider) &&
        provider.models.length > 0 &&
        !runsInBox(current, provider.instanceId),
    );
    const chosen = current.defaultModelSelection;
    if (
      chosen !== null &&
      usable.some(
        ({ instanceId, models }) =>
          instanceId === chosen.instanceId && models.some(({ slug }) => slug === chosen.model),
      )
    ) {
      return chosen;
    }
    const first = usable.find(({ status }) => status === "ready") ?? usable[0];
    return first === undefined
      ? yield* fail(
          "The Studio chat needs a Claude account that is on and doesn't run in a loop box. Add one or turn one on in Settings.",
        )
      : ({
          instanceId: first.instanceId,
          model: first.models[0]!.slug,
        } satisfies ModelSelection);
  });

  const start = Effect.gen(function* () {
    const { projectId } = yield* folders.ensureScratchProject.pipe(
      Effect.mapError((error) => fail(error.message)),
    );
    const { runId } = yield* workflows
      .start(
        STUDIO_WORKFLOW,
        { project: projectId, model: yield* model },
        { idempotencyKey: `studio/chat/${yield* Effect.sync(SecureRandom.uuidV4Unsafe)}/` },
      )
      .pipe(
        Effect.mapError((error) =>
          fail(
            error._tag === "WorkflowNotRegisteredError"
              ? "This server has no Studio chat: its workflows are off or older."
              : error.message,
          ),
        ),
      );
    return runId;
  });

  /** The chat as it is opened, taken out of the archive. */
  const shown = Effect.fn("StudioChat.shown")(function* (
    shell: Effect.Success<ReturnType<typeof made>>,
  ) {
    if (shell.archivedAt !== null) {
      const id = yield* Effect.sync(SecureRandom.uuidV4Unsafe);
      yield* threads
        .dispatch({
          type: "thread.unarchive",
          commandId: CommandId.make(`studio-open:${id}`),
          threadId: shell.id,
        })
        .pipe(Effect.mapError(() => fail(NOT_NOW)));
    }
    return { threadId: shell.id };
  });

  return StudioChat.of({
    open: Effect.gen(function* () {
      // Its workflow keeps the thread only once the first turn is over, and then ends: read in this
      // order, one that ends in between is found as the thread it kept.
      // One that has only just begun has no tag yet, so those at work or paused are read whatever their tag.
      const runs = (yield* Effect.forEach(
        [{ status: "running" as const }, { status: "paused" as const }, { tag: STUDIO_WORKFLOW }],
        (which) => workflows.list(which),
      ).pipe(Effect.mapError(() => fail(NOT_NOW))))
        .flat()
        .filter(({ workflow }) => workflow === STUDIO_WORKFLOW);
      const held = yield* known;
      if (held !== undefined) return yield* shown(held);
      const opening = runs.find(({ endedAt, status }) => endedAt === null && status !== "paused");
      if (opening === undefined) {
        // One that paused or was stopped before it kept the chat may have made it all the same.
        const before = new Map(runs.map((run) => [run.runId, run]));
        for (const runId of before.keys()) {
          const { shell } = yield* look(runId);
          if (shell !== undefined) return yield* shown(shell);
        }
        // A paused one without a chat would make a second if it was resumed after this.
        for (const [runId, { endedAt }] of before) {
          if (endedAt !== null) continue;
          yield* workflows
            .cancel(runId, "The Studio chat was opened again")
            .pipe(Effect.mapError(() => fail(NOT_NOW)));
        }
      }
      const shell = yield* made(opening?.runId ?? (yield* Effect.uninterruptible(start))).pipe(
        Effect.timeoutOrElse({ duration: OPENS_WITHIN, orElse: () => Effect.fail(fail(NOT_NOW)) }),
      );
      return yield* shown(shell);
    }).pipe(inTurn),
  });
});

export const layer = Layer.effect(StudioChat, make);
