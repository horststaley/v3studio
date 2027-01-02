import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as WorkflowPictures from "../../../workflows/WorkflowPictures.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as PictureHandlers from "./handlers.ts";
import { PictureSlotsToolkit, PicturesViewToolkit } from "./tools.ts";

const HERE = EnvironmentId.make("environment:here");

/** What a step's agent gets from both tools, its run being on `machine`, and what the pictures were asked. */
const toolsFor = Effect.fn("test.toolsFor")(function* (machine: EnvironmentId) {
  const asked: Array<string> = [];
  const pictures = {
    slots: () =>
      Effect.sync(() => {
        asked.push("slots");
        return { ok: true, tokens: ["token"], expiresAt: "later" } as const;
      }),
    toView: () =>
      Effect.sync(() => {
        asked.push("toView");
        // One too large to be shown, and two that are.
        const one = {
          caption: "Home",
          view: "wide",
          role: "builder",
          commit: null,
          takenAt: "now",
        };
        const pictures = [
          { ...one, step: "fix/1", width: 9000, height: 10, png: new Uint8Array(1) },
          { ...one, step: "build", width: 10, height: 10, png: new Uint8Array(1) },
          { ...one, step: "build", width: 10, height: 10, png: new Uint8Array(1) },
        ];
        return { total: 3, pictures };
      }),
    viewed: (runId: string, step: string, of: ReadonlyArray<string>) =>
      Effect.sync(() => {
        asked.push(`${step} of ${runId} saw ${of.join()}`);
      }),
  };
  const layer = Layer.merge(
    McpToolAccess.HandlersLayer.layer(PictureHandlers.layerSlots),
    McpToolAccess.HandlersLayer.layer(PictureHandlers.layerView),
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        McpToolAccessTestkit.liveThreadsLayer,
        Layer.succeed(WorkflowPictures.WorkflowPictures, pictures as never),
        // The test's threads have no checkout, so git is never asked.
        Layer.succeed(GitVcsDriver.GitVcsDriver, {} as never),
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: HERE,
          requestNamespace: "thread:pictures",
          thread: {
            threadId: ThreadId.make("thread-reviewer"),
            providerSessionId: "session-reviewer",
            providerInstanceId: ProviderInstanceId.make("codex"),
            subagent: false,
            workflowRole: "reviewer",
            workflowRun: {
              environmentId: machine,
              runId: "run-1",
              workflow: "loop-ticket",
              step: "review/1/kimi",
              role: "reviewer",
            },
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
      ),
    ),
  );
  const [slots, view] = yield* Effect.gen(function* () {
    const given = yield* (yield* PictureSlotsToolkit)
      .handle("t3_picture_slots", { pictures: [{ caption: "Home", view: "wide" }] })
      .pipe(Stream.unwrap, Stream.runCollect);
    const shown = yield* (yield* PicturesViewToolkit)
      .handle("t3_pictures_view", {})
      .pipe(Stream.unwrap, Stream.runCollect, Effect.exit);
    return [given.at(-1)?.result, shown] as const;
  }).pipe(Effect.provide(layer));
  return { slots, view, asked };
});

it.effect("a step of a run on this machine takes and views its pictures", () =>
  Effect.gen(function* () {
    const { slots, view, asked } = yield* toolsFor(HERE);
    expect(slots).toMatchObject({ uploads: [{ url: "/mcp/pictures/token", caption: "Home" }] });
    expect(view._tag).toBe("Success");
    expect(asked).toEqual(["slots", "toView", "review/1/kimi of run-1 saw build"]);
  }),
);

it.effect("a step of another machine's run gets neither, whatever run it names", () =>
  Effect.gen(function* () {
    const { slots, view, asked } = yield* toolsFor(EnvironmentId.make("environment:elsewhere"));
    expect(slots).toMatchObject({ message: WorkflowPictures.RUN_ELSEWHERE });
    expect(JSON.stringify(view)).toContain(WorkflowPictures.RUN_ELSEWHERE);
    expect(asked).toEqual([]);
  }),
);
