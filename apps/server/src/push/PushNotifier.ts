import {
  type AuthSessionId,
  type PushRegisterInput,
  type PushRegisterResult,
  type ThreadId,
  WorkflowIssueAddress,
  WorkflowPullRequestAddress,
  type WorkflowQuestion,
  WorkflowReferenceKind,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as Workflows from "../workflows/Workflows.ts";
import {
  type ApplePush,
  type ApplePushKey,
  type ApplePushOutcome,
  type ApplePushTarget,
  makeApplePush,
} from "./ApplePush.ts";
import { readKey } from "./ApplePushKeyStore.ts";

/** What a phone shows, and all Apple sees of the question besides its random asking ID. */
const NOTIFICATION_TITLE = "Needs your answer";

export class PushNotifier extends Context.Service<
  PushNotifier,
  {
    /** Keep a phone's token with its session; true when this server can send. */
    readonly register: (
      sessionId: AuthSessionId,
      input: PushRegisterInput,
    ) => Effect.Effect<PushRegisterResult>;
    readonly unregister: (sessionId: AuthSessionId, token: string) => Effect.Effect<void>;
  }
>()("t3/push/PushNotifier") {}

interface DeviceRow {
  readonly token: string;
  readonly topic: string;
  readonly environment: ApplePushTarget["environment"];
}

const decodeIssue = Schema.decodeUnknownOption(WorkflowIssueAddress);
const decodePullRequest = Schema.decodeUnknownOption(WorkflowPullRequestAddress);

/** The push tables, as the notifier uses them. Every read and write dies on a database fault. */
const makeStore = Effect.fn("PushNotifier.makeStore")(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The fork's own tables, kept outside upstream's numbered migrations so a sync never clashes.
  yield* sql`
      CREATE TABLE IF NOT EXISTS push_devices (
        token TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        topic TEXT NOT NULL,
        environment TEXT NOT NULL,
        registered_at TEXT NOT NULL
      )
    `;
  // Each asking a phone was told of, until it closes: so a restart doesn't tell it again.
  yield* sql`
      CREATE TABLE IF NOT EXISTS push_told (
        asking TEXT NOT NULL,
        token TEXT NOT NULL,
        PRIMARY KEY (asking, token)
      )
    `;
  const forgetUnknownTokens = sql`
      DELETE FROM push_told WHERE token NOT IN (SELECT token FROM push_devices)
    `;
  return {
    /** Only tokens whose session still holds: a revoked or expired one is dropped here. */
    devices: Effect.fn("PushNotifier.devices")(function* () {
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
          DELETE FROM push_devices WHERE session_id NOT IN (
            SELECT session_id FROM auth_sessions WHERE revoked_at IS NULL AND expires_at > ${now}
          )
        `;
      yield* forgetUnknownTokens;
      return yield* sql<DeviceRow>`SELECT token, topic, environment FROM push_devices`;
    }, Effect.orDie),
    told: sql<{ readonly asking: string; readonly token: string }>`
        SELECT asking, token FROM push_told
      `.pipe(Effect.orDie),
    markTold: (asking: string, token: string) =>
      sql`INSERT OR IGNORE INTO push_told (asking, token) VALUES (${asking}, ${token})`.pipe(
        Effect.asVoid,
        Effect.orDie,
      ),
    forgetAsking: (asking: string) =>
      sql`DELETE FROM push_told WHERE asking = ${asking}`.pipe(Effect.asVoid, Effect.orDie),
    drop: Effect.fn("PushNotifier.drop")(function* (token: string) {
      yield* sql`DELETE FROM push_devices WHERE token = ${token}`;
      yield* forgetUnknownTokens;
    }, Effect.orDie),
    register: Effect.fn("PushNotifier.storeRegister")(function* (
      sessionId: AuthSessionId,
      input: PushRegisterInput,
      openAskings: ReadonlyArray<string>,
    ) {
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
          INSERT INTO push_devices (token, session_id, topic, environment, registered_at)
          VALUES (${input.token}, ${sessionId}, ${input.topic}, ${input.environment}, ${now})
          ON CONFLICT (token) DO UPDATE SET
            session_id = excluded.session_id,
            topic = excluded.topic,
            environment = excluded.environment,
            registered_at = excluded.registered_at
        `;
      // Questions already open are in the phone's list; it hears only of new ones.
      for (const asking of openAskings) {
        yield* sql`
            INSERT OR IGNORE INTO push_told (asking, token) VALUES (${asking}, ${input.token})
          `;
      }
    }, Effect.orDie),
    unregister: Effect.fn("PushNotifier.storeUnregister")(function* (
      sessionId: AuthSessionId,
      token: string,
    ) {
      yield* sql`DELETE FROM push_devices WHERE token = ${token} AND session_id = ${sessionId}`;
      yield* forgetUnknownTokens;
    }, Effect.orDie),
  };
}, Effect.orDie);

const askingsOf = (questions: ReadonlyArray<WorkflowQuestion>) =>
  questions.flatMap((question) => (question.asking === undefined ? [] : [question.asking]));

/**
 * Tells each registered phone, once, of every asking that opens, and sets its badge when one
 * closes. `deliver` takes the open questions now; the layer feeds it from the workflows.
 */
export const makeNotifier = Effect.fn("PushNotifier.makeNotifier")(function* (input: {
  readonly apple: ApplePush;
  readonly currentKey: Effect.Effect<Option.Option<ApplePushKey>>;
  readonly bodyOf: (question: WorkflowQuestion) => Effect.Effect<string>;
}) {
  const { apple, currentKey, bodyOf } = input;
  const store = yield* makeStore();
  let open: ReadonlyArray<WorkflowQuestion> = [];

  const deliver = Effect.fn("PushNotifier.deliver")(function* (
    next: ReadonlyArray<WorkflowQuestion>,
  ) {
    open = next;
    const key = yield* currentKey;
    // Without a key the server sends nothing, as before there was push.
    if (Option.isNone(key)) return;
    const targets = yield* store.devices();
    if (targets.length === 0) return;
    const told = yield* store.told;
    const toldPairs = new Set(told.map((row) => `${row.asking} ${row.token}`));
    const openAskings = new Set(askingsOf(next));
    const badge = openAskings.size;
    const gone = new Set<string>();
    const settle = Effect.fn("PushNotifier.settle")(function* (
      token: string,
      result: ApplePushOutcome,
      asking?: string,
    ) {
      if (result === "gone") {
        gone.add(token);
        yield* store.drop(token);
      } else if (result === "sent" && asking !== undefined) {
        yield* store.markTold(asking, token);
      }
    });

    for (const question of next) {
      const asking = question.asking;
      if (asking === undefined) continue;
      const untold = targets.filter(
        (device) => !gone.has(device.token) && !toldPairs.has(`${asking} ${device.token}`),
      );
      if (untold.length === 0) continue;
      const body = yield* bodyOf(question);
      for (const device of untold) {
        const result = yield* apple.send(key.value, device, {
          payload: {
            aps: { alert: { title: NOTIFICATION_TITLE, body }, sound: "default", badge },
            // The app reads its own data from `body`, as Expo's notifications module does.
            body: { asking },
          },
          collapseId: asking,
          priority: 10,
        });
        yield* settle(device.token, result, asking);
      }
    }

    // A closed asking: each phone told of it gets the new count, silently, and forgets it.
    const closed = told.filter((row) => !openAskings.has(row.asking));
    for (const token of new Set(closed.map((row) => row.token))) {
      const device = targets.find((candidate) => candidate.token === token);
      if (device === undefined || gone.has(token)) continue;
      const result = yield* apple.send(key.value, device, {
        payload: { aps: { badge } },
        priority: 5,
      });
      yield* settle(token, result);
    }
    for (const asking of new Set(closed.map((row) => row.asking))) {
      yield* store.forgetAsking(asking);
    }
  });

  const service = PushNotifier.of({
    register: Effect.fn("PushNotifier.register")(function* (sessionId, input) {
      yield* store.register(sessionId, input, askingsOf(open));
      return { ready: Option.isSome(yield* currentKey) };
    }),
    unregister: store.unregister,
  });
  return { service, deliver };
});

const make = Effect.fn("PushNotifier.make")(function* (apple: ApplePush) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const workflows = yield* Workflows.Workflows;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  yield* Effect.addFinalizer(() => apple.close);

  const projectIdOf = Effect.fn("PushNotifier.projectIdOf")(function* (question: WorkflowQuestion) {
    const detail = yield* workflows.get(question.runId).pipe(Effect.option);
    const subject = Option.getOrUndefined(detail)?.run.subject;
    if (subject?.kind === WorkflowReferenceKind.issue) {
      const issue = decodeIssue(subject.address);
      if (Option.isSome(issue)) return Option.some(issue.value.projectId);
    }
    if (subject?.kind === WorkflowReferenceKind.pullRequest) {
      const pullRequest = decodePullRequest(subject.address);
      if (Option.isSome(pullRequest)) return Option.some(pullRequest.value.projectId);
    }
    // A thread on a linked server isn't this one's to look up.
    if (question.thread === null || question.thread.environmentId !== null) return Option.none();
    const shell = yield* threads
      .getThreadShell(question.thread.threadId as ThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    return Option.fromNullishOr(shell?.projectId);
  });

  /** The project's name, else this server's: no ticket, question or run title. */
  const bodyOf = Effect.fn("PushNotifier.bodyOf")(function* (question: WorkflowQuestion) {
    const projectId = yield* projectIdOf(question);
    const project = Option.isNone(projectId)
      ? Option.none()
      : yield* projects.getById(projectId.value).pipe(Effect.orElseSucceed(Option.none));
    if (Option.isSome(project)) return project.value.title;
    return (yield* environment.getDescriptor).label;
  });

  const { service, deliver } = yield* makeNotifier({
    apple,
    currentKey: readKey.pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, secrets)),
    bodyOf: (question) => bodyOf(question).pipe(Effect.orDie),
  });
  yield* workflows.openQuestions.pipe(
    Stream.runForEach((next) =>
      deliver(next).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not send workflow question pushes", { cause }),
        ),
      ),
    ),
    Effect.forkScoped,
  );

  return service;
});

export type PushNotifierRequirements =
  | SqlClient.SqlClient
  | ServerSecretStore.ServerSecretStore
  | Workflows.Workflows
  | ProjectService.ProjectService
  | ThreadManagement.ThreadManagementService
  | ServerEnvironment.ServerEnvironment;

export const layer: Layer.Layer<PushNotifier, never, PushNotifierRequirements> = Layer.effect(
  PushNotifier,
  make(makeApplePush()),
);
