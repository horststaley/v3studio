import * as NodeV8 from "node:v8";
import * as NodeVM from "node:vm";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  ProviderSessionId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  SIGN_IN_CHANGING_ERROR_CODE,
  SIGN_IN_CHANGING_ERROR_MESSAGE,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { agentMessageId } from "../src/workflows/WorkflowAgents.ts";
import type { StoryOptions } from "../testkit/story/Runner.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

/** As the owner writes in a dispatcher's chat: any other message waits there for its next wake. */
const OWNERS = { fromSignedInApp: true } as const;
const ownerSends = (
  thread: ThreadId,
  text: string,
  options: Parameters<typeof Thread.send>[2] = {},
) => Thread.send(thread, text, { ...options, ...OWNERS });

describe("Spec: Provider turn startup", () => {
  const story = Story.make({
    name: "provider-turn-start",
    providers: { codex: { supportsResumeTurn: true } },
  });

  it.effect.each([true, false])(
    "continues the original request with native acceptance = %s",
    (accepted) => {
      const thread = Thread.ref("manual-continuation");
      return story(
        Story.when(Thread.create(thread)),
        Story.when(Thread.send(thread, "Original request")),
        Story.call(Provider.startTurn, { threadId: thread, text: "Original request" }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(thread)),
        Story.emit(Provider.turnInterrupted(thread, accepted ? {} : { promptDropped: true })),
        Story.runs(thread, ["interrupted"]),

        Story.when(Thread.continue(thread)),
        accepted
          ? [
              Story.call(Provider.resumeTurn, { threadId: thread }),
              Story.succeed(Provider.resumeTurn),
              Story.emit(Provider.turnRunning(thread)),
            ]
          : Story.turnStarts(thread, /Original request$/),
        Story.runs(thread, ["interrupted", "running"]),
      );
    },
  );

  it.effect("resends a message that failed on a missing workspace once the thread moves", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-turn-start-moved-" });
      const thread = Thread.ref("missing-workspace");
      yield* story(
        Story.when(Thread.create(thread, { worktreePath: `${cwd}/removed` })),
        Story.when(Thread.send(thread, "Original request")),
        Story.runs(thread, ["failed"]),

        Story.when(Thread.updateMetadata(thread, { worktreePath: cwd })),
        Story.when(Thread.continue(thread)),
        Story.call(Provider.startTurn, { threadId: thread, text: /Original request$/, cwd }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(thread)),
        Story.runs(thread, ["failed", "running"]),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("doesn't resume a dispatcher's wake that its workflow sends again", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-turn-start-wake-moved-" });
      const thread = Thread.ref("missing-workspace-wake");
      yield* story(
        Story.when(
          Thread.create(thread, {
            worktreePath: `${cwd}/removed`,
            workflowRun: {
              environmentId: EnvironmentId.make("story"),
              runId: "run",
              workflow: "loop-dispatcher",
              step: "wake/1",
              role: "dispatcher",
            },
          }),
        ),
        Story.when(
          Thread.send(thread, "2 runs ended", {
            messageId: MessageId.make(agentMessageId("wake/1")),
            createdBy: "system",
            creationSource: "server",
          }),
        ),
        Story.runs(thread, ["failed"]),

        Story.when(Thread.updateMetadata(thread, { worktreePath: cwd })),
        Story.when(Thread.continue(thread, OWNERS)),
        Story.rejected("OrchestratorDispatchError", /can no longer be resumed/),
        Story.when(ownerSends(thread, "How is it going?")),
        Story.turnStarts(thread, /^(?![\s\S]*2 runs ended)[\s\S]*How is it going\?$/),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("gives actionable guidance when native resume needs a new message", () => {
    const thread = Thread.ref("resume-unsupported");
    return Story.make({ name: "resume-unsupported" })(
      Story.runningTurn(thread, "Original request"),
      Story.emit(Provider.turnInterrupted(thread)),
      Story.when(Thread.continue(thread)),
      Story.runs(thread, ["interrupted", "failed"]),
      Story.projection(thread, ({ turnItems }) => {
        const error = turnItems.findLast((item) => item.type === "error");
        assert.equal(
          error?.failure?.message,
          "This provider cannot resume without a new message. Send a message to continue.",
        );
      }),
    );
  });

  it.effect("uses the new steering instruction when a manual continuation is restarted", () => {
    const thread = Thread.ref("steered-continuation");
    return story(
      Story.runningTurn(thread, "Original request"),
      Story.emit(Provider.turnInterrupted(thread)),
      Story.when(Thread.continue(thread)),
      Story.call(Provider.resumeTurn, { threadId: thread }),
      Story.succeed(Provider.resumeTurn),
      Story.emit(Provider.turnRunning(thread)),

      Story.when(Thread.restart(thread, "New steering instruction")),
      Story.turnInterrupts(thread),
      Story.turnStarts(thread, "New steering instruction"),
      Story.projection(thread, ({ attempts }) => {
        assert.equal(attempts.at(-1)?.reason, "steering_restart");
      }),
    );
  });

  it.effect("carries side-chat context past a rejected prompt and delivers it once", () => {
    const parent = Thread.ref("parent");
    const side = Thread.ref("side");
    return story(
      Story.runningTurn(parent, "Investigate the workspace"),
      Story.emit(Provider.assistantMessage(parent, "SIDE_CHAT_FINDING")),
      Story.when(Thread.fork(parent, side, { sideChat: true })),

      Story.when(Thread.send(side, "First question")),
      Story.call(Provider.startTurn, {
        threadId: side,
        text: /SIDE_CHAT_FINDING[\s\S]*First question/,
      }),
      Story.fail(
        Provider.startTurn,
        Provider.startError("Prompt refused", { refusedBeforePrompt: true }),
      ),
      Story.runs(side, ["failed"]),
      Story.projection(side, ({ contextHandoffs }) => {
        assert.lengthOf(contextHandoffs, 1);
        assert.isUndefined(contextHandoffs[0]?.delivery);
      }),

      Story.when(Thread.send(side, "Second question")),
      Story.turnStarts(side, /SIDE_CHAT_FINDING[\s\S]*Second question/),
      Story.emit(Provider.turnCompleted(side)),
      Story.projection(side, ({ contextHandoffs, runs }) => {
        assert.equal(contextHandoffs[0]?.delivery?.status, "inline");
        assert.equal(contextHandoffs[0]?.delivery?.runId, runs[1]?.id);
      }),

      Story.when(Thread.send(side, "Follow-up without copied context")),
      Story.turnStarts(side, "Follow-up without copied context"),
    );
  });

  it.effect.each([true, false])(
    "uses the last kept fork boundary while the parent is busy (native capability = %s)",
    (canForkWhileSourceRunning) => {
      const forkStory = Story.make({
        name: "busy-parent-fork",
        providers: {
          codex: { capabilities: { threads: { canForkWhileSourceRunning } } },
        },
      });
      const parent = Thread.ref("fork-parent");
      const child = Thread.ref("fork-child");
      return forkStory(
        Story.runningTurn(parent, "KEPT_PROMPT"),
        Story.emit(Provider.assistantMessage(parent, "KEPT_HISTORY")),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.send(parent, "DISCARDED_PROMPT")),
        Story.turnStarts(parent, "DISCARDED_PROMPT"),
        Story.emit(Provider.assistantMessage(parent, "DISCARDED_HISTORY")),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.rollback(parent, 1, { restoreFiles: false })),
        Story.call(Provider.rollbackThread, { threadId: parent }),
        Story.succeed(Provider.rollbackThread),

        Story.when(Thread.fork(parent, child)),
        Story.when(
          Thread.send(child, "Continue from the fork"),
          Thread.send(parent, "CURRENT_PARENT_WORK"),
        ),
        canForkWhileSourceRunning
          ? [
              Story.call(Provider.forkThread, {
                threadId: child,
                sourceTurnOrdinal: 1,
                sourceTurnOrdinals: [1],
              }),
              Story.succeed(Provider.forkThread),
              ...Story.turnStarts(child, "Continue from the fork"),
            ]
          : Story.turnStarts(
              child,
              /^(?![\s\S]*(?:DISCARDED_HISTORY|CURRENT_PARENT_WORK))[\s\S]*KEPT_HISTORY[\s\S]*Continue from the fork$/,
            ),
        Story.turnStarts(parent, "CURRENT_PARENT_WORK"),
        Story.projection(child, ({ contextTransfers, contextHandoffs }) => {
          assert.deepEqual(
            contextHandoffs[0]?.coveredRunOrdinals,
            canForkWhileSourceRunning ? undefined : { from: 1, to: 1 },
          );
          assert.equal(
            contextTransfers[0]?.resolution?.strategy,
            canForkWhileSourceRunning ? "native_fork" : "portable_context",
          );
        }),
      );
    },
  );

  it.effect.each([
    { role: "dispatcher", gone: false },
    { role: "dispatcher", gone: true },
    { role: "builder", gone: false },
    { role: undefined, gone: false },
  ] as const)(
    "starts the next turn of a thread with role $role in its session, once it is unloaded; gone: $gone",
    ({ role, gone }) => {
      const thread = Thread.ref("lasting-session");
      return Story.make({
        name: "lasting-session",
        providers: { codex: { scriptResumeThread: true } },
      })(
        Story.when(
          Thread.create(
            thread,
            role === undefined
              ? {}
              : {
                  workflowRun: {
                    environmentId: EnvironmentId.make("story"),
                    runId: "run",
                    workflow: "dispatcher",
                    step: "wake",
                    role,
                  },
                },
          ),
        ),
        Story.when(Thread.send(thread, "The owner asked for a parser")),
        Story.turnStarts(thread, "The owner asked for a parser"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.emit(Provider.streamEnded(thread)),
        Story.when(Thread.send(thread, "2 runs ended")),
        Story.call(Provider.resumeThread, {
          threadId: thread,
          deliveredDispatcherSession: role === "dispatcher",
        }),
        Story.succeed(Provider.resumeThread),
        ...(gone
          ? [
              Story.call(Provider.startTurn, {
                threadId: thread,
                text: "2 runs ended",
                nativeThreadId: /^(?!.*:fresh-)/u,
                nativeThreadHasTurns: true,
              }),
              Story.fail(
                Provider.startTurn,
                Provider.startError("No conversation", { nativeSessionMissing: true }),
              ),
              Story.call(Provider.startTurn, {
                threadId: thread,
                text: /The owner asked for a parser[\s\S]*2 runs ended$/,
                nativeThreadId: /:fresh-/u,
                nativeThreadHasTurns: false,
              }),
              Story.succeed(Provider.startTurn),
              Story.emit(Provider.turnRunning(thread)),
            ]
          : Story.turnStarts(thread, "2 runs ended")),
        Story.emit(Provider.turnCompleted(thread)),
        Story.runs(thread, ["completed", "completed"]),
        Story.projection(thread, ({ turnItems }) => {
          assert.lengthOf(
            turnItems.filter((item) => item.title === "Recovered context"),
            gone ? 1 : 0,
          );
        }),
      );
    },
  );

  describe("while the provider's sign-in changes", () => {
    /** Every provider instance's sign-in changes from the minute `from` until `until`. */
    const changing = (from: number, until: number) =>
      ({
        providerInstances: {
          getInstance: () =>
            Effect.succeed({
              auth: {
                isChangingCredentials: Effect.map(
                  Clock.currentTimeMillis,
                  (now) =>
                    now >= Duration.toMillis(Duration.minutes(from)) &&
                    now < Duration.toMillis(Duration.minutes(until)),
                ),
              },
            } as never),
        },
      }) satisfies StoryOptions;
    const signIn = (
      minutes: number,
      { from = 0, ...options }: Pick<StoryOptions, "wrapProjectionStore"> & { from?: number } = {},
    ) => Story.make({ name: "sign-in-changing", ...options, ...changing(from, minutes) });
    const stepThread = (
      thread: ThreadId,
      role: "builder" | "reviewer" | "dispatcher",
      workflow = role === "dispatcher" ? "loop-dispatcher" : "loop",
    ) =>
      Thread.create(thread, {
        workflowRun: {
          environmentId: EnvironmentId.make("story"),
          runId: "run",
          workflow,
          step: "step",
          role,
        },
      });
    const sentByStep = (key: string) => ({
      messageId: MessageId.make(agentMessageId(key)),
      createdBy: "system" as const,
      creationSource: "server" as const,
    });

    it.effect.each(["builder", "reviewer", "dispatcher"] as const)(
      "a %s's turn waits for it to end, then starts once",
      (role) => {
        const thread = Thread.ref("waits");
        return signIn(14)(
          Story.when(stepThread(thread, role)),
          Story.when(Thread.send(thread, "Go on", sentByStep("step"))),
          Story.runs(thread, ["starting"]),
          Story.advance("13 minutes"),
          Story.runs(thread, ["starting"]),
          Story.advance("1 minute"),
          Story.turnStarts(thread, "Go on"),
          Story.emit(Provider.turnCompleted(thread)),
          Story.runs(thread, ["completed"]),
        );
      },
    );

    it.effect("fails a wake in plain words after 15 minutes, and tells its news once after", () => {
      const thread = Thread.ref("gives-up");
      return signIn(20)(
        Story.when(stepThread(thread, "dispatcher")),
        Story.when(Thread.send(thread, "2 runs ended", sentByStep("wake/1"))),
        Story.advance("14 minutes"),
        Story.runs(thread, ["starting"]),
        Story.advance("1 minute"),
        Story.runs(thread, ["failed"]),
        Story.projection(thread, ({ runs, turnItems }) => {
          assert.isNull(runs[0]?.startedAt);
          const error = turnItems.findLast((item) => item.type === "error");
          assert.equal(error?.failure.code, SIGN_IN_CHANGING_ERROR_CODE);
          assert.equal(error?.failure.message, SIGN_IN_CHANGING_ERROR_MESSAGE);
        }),

        // The owner writes first: the wake they see unread is not told here, as it is sent again.
        Story.advance("5 minutes"),
        Story.when(ownerSends(thread, "How is it going?")),
        Story.turnStarts(thread, /^(?![\s\S]*2 runs ended)[\s\S]*How is it going\?$/),
        Story.emit(Provider.turnCompleted(thread)),
        Story.when(Thread.send(thread, "2 runs ended", sentByStep("wake/2"))),
        Story.turnStarts(thread, "2 runs ended"),
      );
    });

    describe("with a second provider", () => {
      const codexModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
      const claudeModel = {
        instanceId: ProviderInstanceId.make("claude"),
        model: "claude-sonnet-4-6",
      };
      const twoProviders = (until: number) =>
        Story.make({
          name: "sign-in-changing-switch",
          defaultModel: codexModel,
          providers: { codex: { driver: "codex" }, claude: { driver: "claudeAgent" } },
          ...changing(1, until),
        });
      const untold = (text: string) => new RegExp(`^(?![\\s\\S]*2 runs ended)[\\s\\S]*${text}$`);

      it.effect("doesn't carry a wake that gave up to the provider the owner switches to", () => {
        const thread = Thread.ref("gives-up-then-switch");
        const switchStory = twoProviders(20);
        const { codex, claude } = switchStory.providers;
        return switchStory(
          Story.when(stepThread(thread, "dispatcher")),
          Story.when(ownerSends(thread, "Ship the parser first")),
          Story.turnStarts(thread, "Ship the parser first", { provider: codex }),
          Story.emit(Provider.turnCompleted(thread)),
          Story.advance("1 minute"),
          Story.when(Thread.send(thread, "2 runs ended", sentByStep("wake/1"))),
          Story.advance("15 minutes"),
          Story.runs(thread, ["completed", "failed"]),
          Story.advance("4 minutes"),
          Story.when(Thread.switchProvider(thread, claudeModel)),
          Story.when(ownerSends(thread, "How is it going?")),
          Story.turnStarts(thread, untold("Ship the parser first[\\s\\S]*How is it going\\?"), {
            provider: claude,
            model: claudeModel.model,
          }),
        );
      });

      it.effect("doesn't carry it to a message that waited behind it for another provider", () => {
        const thread = Thread.ref("gives-up-before-queued");
        const switchStory = twoProviders(17);
        const { codex, claude } = switchStory.providers;
        return switchStory(
          Story.when(stepThread(thread, "dispatcher")),
          Story.when(ownerSends(thread, "Ship the parser first")),
          Story.turnStarts(thread, "Ship the parser first", { provider: codex }),
          Story.emit(Provider.turnCompleted(thread)),
          Story.advance("1 minute"),
          Story.when(Thread.send(thread, "2 runs ended", sentByStep("wake/1"))),
          Story.advance("1 minute"),
          Story.when(ownerSends(thread, "How is it going?", { modelSelection: claudeModel })),
          Story.runs(thread, ["completed", "starting", "queued"]),
          Story.advance("15 minutes"),
          Story.turnStarts(thread, untold("Ship the parser first[\\s\\S]*How is it going\\?"), {
            provider: claude,
            model: claudeModel.model,
          }),
        );
      });

      it.effect("doesn't carry it when the owner restarts a later turn on another provider", () => {
        const thread = Thread.ref("gives-up-then-restart");
        const switchStory = twoProviders(17);
        const { codex, claude } = switchStory.providers;
        return switchStory(
          Story.when(stepThread(thread, "dispatcher")),
          Story.when(ownerSends(thread, "Ship the parser first")),
          Story.turnStarts(thread, "Ship the parser first", { provider: codex }),
          Story.emit(Provider.turnCompleted(thread)),
          Story.advance("1 minute"),
          Story.when(Thread.send(thread, "2 runs ended", sentByStep("wake/1"))),
          Story.advance("15 minutes"),
          Story.runs(thread, ["completed", "failed"]),
          Story.advance("1 minute"),
          Story.when(ownerSends(thread, "How is it going?")),
          Story.turnStarts(thread, untold("How is it going\\?"), { provider: codex }),
          Story.when(
            Thread.restart(thread, "Go on here", { modelSelection: claudeModel, ...OWNERS }),
          ),
          Story.turnInterrupts(thread),
          Story.call(codex.unloadThread, { threadId: thread }),
          Story.succeed(codex.unloadThread),
          Story.turnStarts(thread, untold("Ship the parser first[\\s\\S]*Go on here"), {
            provider: claude,
            model: claudeModel.model,
          }),
        );
      });

      it.effect(
        "still carries the earlier talk when the wake that gave up was the first after a switch",
        () => {
          const thread = Thread.ref("switch-then-gives-up");
          const switchStory = twoProviders(20);
          const { codex, claude } = switchStory.providers;
          return switchStory(
            Story.when(stepThread(thread, "dispatcher")),
            Story.when(ownerSends(thread, "Ship the parser first")),
            Story.turnStarts(thread, "Ship the parser first", { provider: codex }),
            Story.emit(Provider.turnCompleted(thread)),
            Story.advance("1 minute"),
            Story.when(Thread.switchProvider(thread, claudeModel)),
            Story.when(Thread.send(thread, "2 runs ended", sentByStep("wake/1"))),
            // After a switch the start, and so its wait, begins only once the clock moves.
            Story.advance("1 minute"),
            Story.runs(thread, ["completed", "starting"]),
            Story.advance("15 minutes"),
            Story.runs(thread, ["completed", "failed"]),
            Story.advance("3 minutes"),
            Story.when(ownerSends(thread, "How is it going?")),
            Story.turnStarts(thread, untold("Ship the parser first[\\s\\S]*How is it going\\?"), {
              provider: claude,
              model: claudeModel.model,
            }),
          );
        },
      );
    });

    it.effect("still carries a wake that failed before runs said it is sent again", () => {
      const thread = Thread.ref("failed-before");
      return signIn(20, {
        wrapProjectionStore: (store) => ({
          ...store,
          getTurnStartContext: (...input) =>
            Effect.map(store.getTurnStartContext(...input), (context) => ({
              ...context,
              runs: context.runs.map(({ promptNeverSent: _, ...run }) => run),
            })),
        }),
      })(
        Story.when(stepThread(thread, "dispatcher")),
        Story.when(Thread.send(thread, "2 runs ended", sentByStep("wake/1"))),
        Story.advance("20 minutes"),
        Story.runs(thread, ["failed"]),
        Story.when(ownerSends(thread, "How is it going?")),
        Story.turnStarts(thread, /2 runs ended[\s\S]*How is it going\?$/),
      );
    });

    it.effect(
      "still carries a message of another workflow's step with the dispatcher's role",
      () => {
        const thread = Thread.ref("other-workflow");
        return signIn(20)(
          Story.when(stepThread(thread, "dispatcher", "weekly-notes")),
          Story.when(Thread.send(thread, "Sum up the week", sentByStep("sum-up"))),
          Story.advance("15 minutes"),
          Story.runs(thread, ["failed"]),
          Story.advance("5 minutes"),
          Story.when(Thread.send(thread, "How is it going?")),
          Story.turnStarts(thread, /Sum up the week[\s\S]*How is it going\?$/),
        );
      },
    );

    it.effect("marks a wake a server restart cut while it waited, and doesn't carry it", () => {
      const thread = Thread.ref("restart-waiting");
      return signIn(5)(
        Story.when(stepThread(thread, "dispatcher")),
        Story.when(Thread.send(thread, "2 runs ended", sentByStep("wake/1"))),
        Story.advance("1 minute"),
        Story.reconcile("startup", { abortInFlightCalls: true }),
        Story.runs(thread, ["cancelled"]),
        Story.projection(thread, ({ runs }) => assert.isTrue(runs[0]?.promptNeverSent)),
        Story.advance("5 minutes"),
        Story.when(ownerSends(thread, "How is it going?")),
        Story.turnStarts(thread, /^(?![\s\S]*2 runs ended)[\s\S]*How is it going\?$/),
      );
    });

    it.effect("gives up once on a turn that a server restart continues into the wait", () => {
      const thread = Thread.ref("continued-into-wait");
      return Story.make({
        name: "sign-in-changing-continued",
        continueThreadsAfterServerUpdate: true,
        ...changing(1, 120),
      })(
        Story.when(stepThread(thread, "builder")),
        Story.when(Thread.send(thread, "Build it", sentByStep("build"))),
        Story.turnStarts(thread, "Build it"),
        Story.advance("1 minute"),
        Story.reconcile("startup"),
        Story.runs(thread, ["cancelled", "starting"]),
        Story.advance("15 minutes"),
        Story.runs(thread, ["cancelled", "failed"]),
        // A continuation that failed to start is otherwise tried again after a minute.
        Story.advance("2 minutes"),
        Story.runs(thread, ["cancelled", "failed"]),
      );
    });

    it.effect("still carries an owner's message whose own turn gave up into their next", () => {
      const thread = Thread.ref("owner-gives-up");
      return signIn(20)(
        Story.when(stepThread(thread, "dispatcher")),
        Story.when(ownerSends(thread, "Ship the parser first")),
        Story.advance("15 minutes"),
        Story.runs(thread, ["failed"]),
        Story.advance("5 minutes"),
        Story.when(ownerSends(thread, "Did you see that?")),
        Story.turnStarts(thread, /Ship the parser first[\s\S]*Did you see that\?$/),
      );
    });

    it.effect("keeps the owner's message behind a wake that waits, and starts both", () => {
      const thread = Thread.ref("owner-writes-meanwhile");
      return signIn(5)(
        Story.when(stepThread(thread, "dispatcher")),
        Story.when(Thread.send(thread, "2 runs ended", sentByStep("wake/1"))),
        Story.advance("1 minute"),
        Story.when(ownerSends(thread, "How is it going?")),
        Story.runs(thread, ["starting", "queued"]),
        Story.advance("4 minutes"),
        Story.turnStarts(thread, "2 runs ended"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.turnStarts(thread, "How is it going?"),
      );
    });

    it.effect("doesn't call a wake unsent whose turn the owner restarted into the wait", () => {
      const thread = Thread.ref("restarted-into-wait");
      return signIn(30, { from: 1 })(
        Story.when(stepThread(thread, "dispatcher")),
        Story.when(Thread.send(thread, "2 runs ended", sentByStep("wake/1"))),
        Story.turnStarts(thread, "2 runs ended"),
        Story.advance("1 minute"),
        Story.when(Thread.restart(thread, "Look at the parser first", OWNERS)),
        Story.turnInterrupts(thread),
        Story.advance("15 minutes"),
        Story.runs(thread, ["failed"]),
        Story.projection(thread, ({ runs }) => {
          assert.isNotNull(runs[0]?.startedAt);
          assert.isUndefined(runs[0]?.promptNeverSent);
        }),
      );
    });

    it.effect("a turn stopped while it waits never starts", () => {
      const thread = Thread.ref("stopped-waiting");
      return signIn(40)(
        Story.when(stepThread(thread, "reviewer")),
        Story.when(Thread.send(thread, "Review it", sentByStep("review"))),
        Story.advance("10 minutes"),
        Story.when(Thread.interrupt(thread)),
        Story.runs(thread, ["interrupted"]),
        Story.projection(thread, ({ runs }) => assert.isUndefined(runs[0]?.promptNeverSent)),
        // The stop ended the wait too: a turn sent now waits its own 15 minutes at once, not after
        // the 5 the stopped one had left. A call to the provider would fail the story.
        Story.when(Thread.send(thread, "Review it again", sentByStep("review/again"))),
        Story.advance("5 minutes"),
        Story.advance("10 minutes"),
        Story.runs(thread, ["interrupted", "failed"]),
      );
    });
  });

  it.effect("retries session-open failures across backoff delays before failing the run", () => {
    const scripted = Story.make({
      name: "provider-turn-start-open-retry",
      providers: { codex: { scriptOpenSession: true } },
    });
    const retryDelays = [100, 200, 400, 800].map(Duration.millis);
    const openError = Story.fail(
      Provider.openSession,
      ({ driver, providerSessionId }) =>
        new ProviderAdapter.ProviderAdapterOpenSessionError({
          driver,
          providerSessionId,
          cause: new Error("Session initialization failed"),
        }),
    );
    const thread = Thread.ref("session-open-retry");
    return scripted(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "Start my work")),
      Story.call(Provider.openSession, { threadId: thread }),
      openError,
      ...retryDelays.flatMap((delay) => [
        Story.runs(thread, ["starting"]),
        Story.advance(delay),
        Story.call(Provider.openSession, { threadId: thread }),
        openError,
      ]),
      Story.projection(thread, ({ attempts, nodes, runs, turnItems }) => {
        assert.equal(runs.at(-1)?.status, "failed");
        assert.isNull(runs.at(-1)?.startedAt);
        assert.equal(attempts.at(-1)?.status, "failed");
        assert.isNull(attempts.at(-1)?.startedAt);
        assert.equal(nodes.find((node) => node.id === runs.at(-1)?.rootNodeId)?.status, "failed");
        assert.equal(
          turnItems.findLast((item) => item.type === "error")?.title,
          "Provider session failed to open",
        );
      }),
    );
  });

  it.effect(
    "allows an independent provider to start while a turn in the same checkout is running",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-turn-start-shared-" });
        const concurrent = Story.make({
          name: "shared-checkout-start",
          providers: { codex: { driver: "codex" }, claude: { driver: "claudeAgent" } },
        });
        const first = Thread.ref("first");
        const second = Thread.ref("second");
        const { codex, claude } = concurrent.providers;
        yield* concurrent(
          Story.when(Thread.create(first, { worktreePath: cwd })),
          Story.when(Thread.send(first, "First provider")),
          Story.call(codex.startTurn, { threadId: first, text: "First provider" }),
          Story.runs(first, ["running"]),

          Story.when(
            Thread.create(second, {
              worktreePath: cwd,
              modelSelection: {
                instanceId: ProviderInstanceId.make("claude"),
                model: "claude-test",
              },
            }),
          ),
          Story.when(Thread.send(second, "Second provider")),
          Story.turnStarts(second, "Second provider", { provider: claude }),
          Story.succeed(codex.startTurn),
          Story.runs(second, ["running"]),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

const scripted = Story.make({
  name: "provider-turn-start-errors",
  providers: { codex: { scriptOpenSession: true, scriptResumeThread: true } },
});
const retryDelays = [100, 200, 400, 800].map(Duration.millis);

const openError = (requiresSignIn = false) =>
  Story.fail(
    Provider.openSession,
    ({ driver, providerSessionId }) =>
      new ProviderAdapter.ProviderAdapterOpenSessionError({
        driver,
        providerSessionId,
        ...(requiresSignIn ? { requiresSignIn: true } : {}),
        cause: new Error("Session initialization failed"),
      }),
  );

const assertStartupFailure = (thread: ThreadId, title: string) =>
  Story.projection(thread, ({ attempts, nodes, runs, turnItems }) => {
    assert.equal(runs.at(-1)?.status, "failed");
    assert.isNull(runs.at(-1)?.startedAt);
    assert.equal(attempts.at(-1)?.status, "failed");
    assert.isNull(attempts.at(-1)?.startedAt);
    assert.equal(nodes.find((node) => node.id === runs.at(-1)?.rootNodeId)?.status, "failed");
    assert.equal(turnItems.findLast((item) => item.type === "error")?.title, title);
  });

NodeV8.setFlagsFromString("--expose-gc");
const collectGarbage = NodeVM.runInNewContext("gc") as () => void;

describe("Regressions: Provider turn startup", () => {
  it.effect("a turn started after a provider switch lets go of earlier handoffs", () => {
    const thread = Thread.ref("switch-back-release");
    const codexModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
    const claudeModel = {
      instanceId: ProviderInstanceId.make("claude"),
      model: "claude-sonnet-4-6",
    };
    let loaded: ReadonlyArray<WeakRef<object>> = [];
    let loadedEveryRun = false;
    const switchStory = Story.make({
      name: "switch-back-release",
      defaultModel: codexModel,
      providers: { codex: { driver: "codex" }, claude: { driver: "claudeAgent" } },
      wrapProjectionStore: (store) => ({
        ...store,
        getTurnStartContext: (threadId, runId) =>
          store.getTurnStartContext(threadId, runId).pipe(
            Effect.tap((context) =>
              Effect.sync(() => {
                loadedEveryRun = !context.omittedCompletedRuns;
                loaded = context.contextHandoffs
                  .filter((handoff) => handoff.delivery !== undefined)
                  .map((handoff) => new WeakRef(handoff));
              }),
            ),
          ),
      }),
    });
    const { codex, claude } = switchStory.providers;
    return switchStory(
      Story.runningTurn(thread, "First request"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(Thread.switchProvider(thread, claudeModel)),
      Story.when(Thread.send(thread, "Second request")),
      Story.call(codex.unloadThread, { threadId: thread }),
      Story.succeed(codex.unloadThread),
      Story.turnStarts(thread, /Second request/, { provider: claude, model: claudeModel.model }),
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(Thread.switchProvider(thread, codexModel)),
      Story.when(Thread.send(thread, "Third request")),
      Story.call(claude.unloadThread, { threadId: thread }),
      Story.succeed(claude.unloadThread),
      Story.turnStarts(thread, /Third request/, { provider: codex, model: codexModel.model }),
      Story.projection(thread, ({ runs }) => {
        assert.equal(runs.at(-1)?.status, "running");
        // Only a start that loads every run can reuse the loaded context for its run records.
        assert.isTrue(loadedEveryRun);
        assert.lengthOf(loaded, 1);
        collectGarbage();
        assert.isUndefined(loaded[0]?.deref());
      }),
    );
  });

  it.effect.each([
    { carriesOver: "nothing", recovers: false },
    { carriesOver: "a turn run here", recovers: true },
  ] as const)(
    "[#64835] an import with $carriesOver to carry over, whose load fails, moves to a fresh session: $recovers",
    ({ recovers }) => {
      const thread = Thread.ref("imported-session");
      const ref = {
        driver: ProviderDriverKind.make("codex"),
        nativeId: "original",
        strength: "strong",
      } as const;
      const resume = [
        Story.call(Provider.resumeThread, { threadId: thread, nativeThreadId: ref.nativeId }),
        Story.fail(
          Provider.resumeThread,
          ({ driver, providerThreadId }) =>
            new ProviderAdapter.ProviderAdapterResumeThreadError({
              driver,
              providerThreadId,
              providerSessionId: ProviderSessionId.make("import"),
            }),
        ),
      ];
      return Story.make({
        name: "imported-session",
        providers: { codex: { scriptResumeThread: true } },
      })(
        Story.when(Thread.create(thread, { importedNativeThread: { ref } })),
        ...(recovers
          ? [
              Story.when(Thread.send(thread, "Earlier constraints")),
              Story.call(Provider.resumeThread, { threadId: thread }),
              Story.succeed(Provider.resumeThread),
              Story.turnStarts(thread, "Earlier constraints"),
              Story.emit(Provider.turnCompleted(thread)),
              Story.emit(Provider.streamEnded(thread)),
            ]
          : []),
        Story.when(Thread.send(thread, "Continue here")),
        resume,
        recovers
          ? Story.turnStarts(thread, /Earlier constraints[\s\S]*Continue here/)
          : [
              ...retryDelays.flatMap((delay) => [Story.advance(delay), ...resume]),
              Story.runs(thread, ["failed"]),
              Story.projection(thread, ({ providerThreads }) => {
                assert.deepEqual(
                  providerThreads.map((item) => [item.status, item.nativeThreadRef]),
                  [["not_loaded", ref]],
                );
              }),
            ],
      );
    },
  );

  it.effect(
    "[#59997] a failed native resume restores prompts before the latest completed run",
    () => {
      const parent = Thread.ref("resume-source");
      const thread = Thread.ref("resume-older-prompts");
      return Story.make({
        name: "resume-older-prompts",
        providers: { codex: { scriptResumeThread: true } },
      })(
        Story.runningTurn(parent, "Original constraints"),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.fork(parent, thread)),
        Story.when(Thread.send(thread, "Keep the first decision")),
        Story.call(Provider.forkThread, { threadId: thread }),
        Story.succeed(Provider.forkThread),
        Story.turnStarts(thread, "Keep the first decision"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.when(Thread.send(thread, "Keep the second decision")),
        Story.turnStarts(thread, "Keep the second decision"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.emit(Provider.streamEnded(thread)),
        Story.when(Thread.send(thread, "Continue here")),
        Story.call(Provider.resumeThread, { threadId: thread }),
        Story.fail(
          Provider.resumeThread,
          ({ driver, providerThreadId }) =>
            new ProviderAdapter.ProviderAdapterResumeThreadError({
              driver,
              providerThreadId,
              providerSessionId: ProviderSessionId.make("missing"),
            }),
        ),
        Story.turnStarts(
          thread,
          /Keep the first decision[\s\S]*Keep the second decision[\s\S]*Continue here/,
        ),
        Story.projection(thread, ({ contextHandoffs }) => {
          assert.equal(contextHandoffs.at(-1)?.strategy, "full_thread_summary");
          assert.deepEqual(contextHandoffs.at(-1)?.coveredRunOrdinals, { from: 1, to: 2 });
        }),
      );
    },
  );

  it.effect(
    "[#16367] fails immediately without retrying when opening a session requires sign-in",
    () => {
      const thread = Thread.ref("session-open-sign-in");
      return scripted(
        Story.when(Thread.create(thread)),
        Story.when(Thread.send(thread, "Start my work")),
        Story.call(Provider.openSession, { threadId: thread }),
        openError(true),
        Story.advance("2 seconds"),
        assertStartupFailure(thread, "Provider session failed to open"),
      );
    },
  );

  it.effect("[PR #21045] does not replace a native conversation held by another client", () => {
    const thread = Thread.ref("native-in-use");
    const detail = "This conversation is open in another Codex client.";
    const held = [
      Story.call(Provider.resumeThread, {
        threadId: thread,
        nativeThreadId: `native:codex:${thread}`,
      }),
      Story.fail(
        Provider.resumeThread,
        ({ driver, providerThreadId }) =>
          new ProviderAdapter.ProviderAdapterThreadInUseError({
            driver,
            providerThreadId,
            detail,
            cause: new Error("Native conversation already has a writer"),
          }),
      ),
    ];
    return scripted(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "Establish conversation")),
      Story.call(Provider.openSession, { threadId: thread }),
      Story.succeed(Provider.openSession),
      Story.turnStarts(thread, "Establish conversation"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.emit(Provider.streamEnded(thread)),

      Story.when(Thread.send(thread, "Continue here")),
      Story.call(Provider.openSession, { threadId: thread }),
      Story.succeed(Provider.openSession),
      held,
      ...retryDelays.map((delay) => [Story.advance(delay), ...held]),
      Story.runs(thread, ["completed", "failed"]),
      Story.projection(thread, ({ contextHandoffs, providerThreads, turnItems }) => {
        assert.deepEqual(
          providerThreads.map((item) => item.nativeThreadRef?.nativeId),
          [`native:codex:${thread}`],
        );
        assert.isEmpty(contextHandoffs);
        assert.equal(turnItems.findLast((item) => item.type === "error")?.failure?.message, detail);
      }),
    );
  });

  it.effect("[PR #15784] drops stale startup work after stop", () => {
    const thread = Thread.ref("stale-start-stop");
    return scripted(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "Original")),
      Story.call(Provider.openSession, { threadId: thread }),
      Story.when(Thread.stop(thread)),
      Story.projection(thread, ({ runs, providerThreads, providerTurns }) => {
        assert.equal(runs[0]?.status, "interrupted");
        assert.isNull(providerThreads[0]?.nativeThreadRef);
        assert.isEmpty(providerTurns);
      }),
    );
  });

  it.effect("[#63941] two Stops during the start keep the native session", () => {
    const thread = Thread.ref("stopped-twice-during-start");
    const stoppedStart = (text: string) => [
      Story.when(Thread.send(thread, text)),
      Story.call(Provider.startTurn, { threadId: thread }),
      Story.when(Thread.stop(thread)),
    ];
    return Story.make({ name: "stopped-twice-during-start" })(
      Story.runningTurn(thread, "Baseline"),
      Story.emit(Provider.turnCompleted(thread)),
      ...stoppedStart("First stopped"),
      ...stoppedStart("Second stopped"),
      Story.when(Thread.send(thread, "Continue here")),
      Story.turnStarts(thread, /Continue here$/),
      Story.projection(thread, ({ providerThreads, turnItems }) => {
        assert.equal(providerThreads[0]?.nativeThreadRef?.nativeId, `native:codex:${thread}`);
        assert.isFalse(turnItems.some((item) => item.type === "handoff"));
      }),
    );
  });

  // Codex keeps a rejected input in its native thread, so every later turn on it fails too.
  it.effect.each([
    {
      name: "encrypted history",
      code: "invalid_encrypted_content",
      message: "Encrypted content could not be verified",
    },
    {
      name: "[#56619] audio input too long",
      code: "badRequest",
      message:
        "The audio input is too long. Please remove or replace the affected audio attachment and try again.",
    },
    {
      name: "[#61812] audio data URL too long",
      code: "other",
      message:
        '{"type":"error","status":400,"error":{"message":"Invalid \'input[6].content[2].audio_url\': string too long. Expected a string with maximum length 52428800, but got a string with length 52437814 instead.","type":"invalid_request_error","param":"input[6].content[2].audio_url","code":"string_above_max_length"}}',
    },
    {
      name: "audio input not supported by the model",
      code: "other",
      message:
        '{"error":{"code":"invalid_value","message":"Audio input is not supported by this model.","param":"input","type":"invalid_request_error"}}',
    },
  ])("leaves the native thread after Codex rejects its stored input ($name)", (row) => {
    const thread = Thread.ref("rejected-native-input");
    return Story.make({ name: "rejected-native-input" })(
      Story.runningTurn(thread, "Baseline"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(Thread.send(thread, "Summarize the attached recordings")),
      Story.turnStarts(thread, "Summarize the attached recordings"),
      Story.emit(Provider.turnFailed(thread, { code: row.code, message: row.message })),
      Story.runs(thread, ["completed", "failed"]),

      Story.when(Thread.send(thread, "Text only follow-up")),
      Story.turnStarts(thread, /Text only follow-up$/),
      Story.projection(thread, ({ providerThreads }) => {
        assert.match(
          providerThreads[0]?.nativeThreadRef?.nativeId ?? "",
          new RegExp(`^native:codex:${thread}:fresh-\\d+$`),
          "the follow-up must leave the native thread that holds the rejected input",
        );
      }),
    );
  });

  it.effect("[#59206] Codex does not get another thread's full message as user input", () => {
    const thread = Thread.ref("inter-thread-receiver");
    const body = `MARKER_UPDATE_BODY ${"recognizable update text ".repeat(80)}`;
    return Story.make({
      name: "inter-thread-receiver",
      providers: { codex: { prefersMessageReferences: true } },
    })(
      Story.runningTurn(thread, "Baseline"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(
        Thread.send(thread, body, {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: Thread.ref("inter-thread-sender"),
        }),
      ),
      // Codex keeps every user message verbatim across compactions, so the body must not be one.
      Story.turnStarts(
        thread,
        /^(?![\s\S]*MARKER_UPDATE_BODY)[\s\S]*t3_thread_read .*"itemId":"turn-item:message:/,
      ),
    );
  });
});
