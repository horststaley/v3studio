// oxlint-disable-next-line effecttsgo/node-builtin-import -- A plain digest, with no service to wire.
import * as NodeCrypto from "node:crypto";

import { type AuthSessionId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PushRegisterInput, PushRegisterResult } from "@t3tools/contracts/push";
import {
  WorkflowIssueAddress,
  WorkflowPullRequestAddress,
  type WorkflowQuestion,
  WorkflowReferenceKind,
  type WorkflowRunSubject,
} from "@t3tools/contracts/workflow";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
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
// How soon a push Apple failed is tried again.
const RETRY_INTERVAL = "1 minute";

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

/** Where a workflow leaves a notice for the phones, one a key (`T3.store`). */
const NOTICES = "phone-notices/";
/** A notice: its title, sent as it is, so never a word of a ticket's, and the thread it opens. */
const PhoneNotice = Schema.Struct({
  title: Schema.String.check(Schema.isMaxLength(40)),
  projectId: ProjectId,
  threadId: ThreadId,
});
export type PhoneNotice = typeof PhoneNotice.Type;
const decodeNotice = Schema.decodeUnknownOption(PhoneNotice);

const decodeIssue = Schema.decodeUnknownOption(WorkflowIssueAddress);
const decodePullRequest = Schema.decodeUnknownOption(WorkflowPullRequestAddress);
const decodeDispatcher = Schema.decodeUnknownOption(Schema.Struct({ projectId: ProjectId }));

/** The project what a run is about names, if it names one. */
export const projectOfSubject = (subject: WorkflowRunSubject): Option.Option<ProjectId> => {
  const { kind, address } = subject;
  const named =
    kind === WorkflowReferenceKind.issue
      ? decodeIssue(address)
      : kind === WorkflowReferenceKind.pullRequest
        ? decodePullRequest(address)
        : // A dispatcher's card is about its thread, and names the project it was made for.
          kind === WorkflowReferenceKind.thread
          ? decodeDispatcher(address)
          : Option.none();
  return Option.map(named, ({ projectId }) => projectId);
};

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
        registered_at TEXT NOT NULL,
        -- Apple said it no longer reaches the app. Kept, with what it was told, until its session
        -- ends or registers its next token, which takes that over.
        gone INTEGER NOT NULL DEFAULT 0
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
      return yield* sql<DeviceRow>`
          SELECT token, topic, environment FROM push_devices WHERE gone = 0
        `;
    }, Effect.orDie),
    /** Whether a token's session still holds, checked again before each push. */
    holds: Effect.fn("PushNotifier.holds")(function* (token: string) {
      const now = DateTime.formatIso(yield* DateTime.now);
      const rows = yield* sql`
          SELECT 1 FROM push_devices JOIN auth_sessions USING (session_id)
          WHERE token = ${token} AND gone = 0 AND revoked_at IS NULL AND expires_at > ${now}
        `;
      return rows.length > 0;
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
    drop: (token: string) =>
      sql`UPDATE push_devices SET gone = 1 WHERE token = ${token}`.pipe(
        Effect.asVoid,
        Effect.orDie,
      ),
    register: Effect.fn("PushNotifier.storeRegister")(
      function* (
        sessionId: AuthSessionId,
        input: PushRegisterInput,
        openAskings: ReadonlyArray<string>,
      ) {
        const now = DateTime.formatIso(yield* DateTime.now);
        const known = yield* sql<{ readonly token: string }>`
          SELECT token FROM push_devices WHERE token = ${input.token}
        `;
        // A session is one phone: its earlier token is one iOS has replaced, so the new one takes
        // over what that one was told, and the old one gets nothing more.
        const replaced = yield* sql<{ readonly token: string }>`
          SELECT token FROM push_devices WHERE session_id = ${sessionId} AND token != ${input.token}
        `;
        yield* sql`
          INSERT INTO push_devices (token, session_id, topic, environment, registered_at)
          VALUES (${input.token}, ${sessionId}, ${input.topic}, ${input.environment}, ${now})
          ON CONFLICT (token) DO UPDATE SET
            session_id = excluded.session_id,
            topic = excluded.topic,
            environment = excluded.environment,
            registered_at = excluded.registered_at,
            gone = 0
        `;
        for (const { token } of replaced) {
          yield* sql`
            INSERT OR IGNORE INTO push_told (asking, token)
            SELECT asking, ${input.token} FROM push_told WHERE token = ${token}
          `;
          yield* sql`DELETE FROM push_devices WHERE token = ${token}`;
        }
        yield* forgetUnknownTokens;
        // A phone turning the switch on has the questions already open in its list: it hears only
        // of new ones. A phone registering again, as it does each time the app opens, keeps its own.
        if (known.length > 0 || replaced.length > 0) return;
        for (const asking of openAskings) {
          yield* sql`
            INSERT OR IGNORE INTO push_told (asking, token) VALUES (${asking}, ${input.token})
          `;
        }
        // All or nothing: half a token swap could leave both tokens told of different things.
      },
      sql.withTransaction,
      Effect.orDie,
    ),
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
  /**
   * The askings open now, read again before each push, so one answered meanwhile isn't sent, and
   * when a phone registers. None when they can't be read, which leaves the push to a retry.
   */
  readonly openNow: Effect.Effect<Option.Option<ReadonlySet<string>>>;
}) {
  const { apple, currentKey, bodyOf, openNow } = input;
  // The key again before each push, so a cleared one stops a pass already under way.
  const keyNow = currentKey.pipe(
    Effect.tap((key) => (Option.isNone(key) ? apple.close : Effect.void)),
  );
  const store = yield* makeStore();
  // One pass at a time, and no registration during one: else a phone could be told twice.
  const lock = yield* Semaphore.make(1);
  let open: ReadonlyArray<WorkflowQuestion> = [];
  // A push this pass couldn't make (Apple failed, or no key yet while questions are open), to
  // try again on the next `retry`.
  let retryNeeded = false;

  const pass = Effect.fn("PushNotifier.pass")(function* (next: ReadonlyArray<WorkflowQuestion>) {
    open = next;
    retryNeeded = false;
    const key = yield* currentKey;
    // Without a key the server sends nothing, as before there was push.
    if (Option.isNone(key)) {
      // A key cleared: nothing more goes to Apple, so nothing stays connected to it.
      yield* apple.close;
      // A key set later still tells of the questions open now, without waiting for a new one.
      retryNeeded = askingsOf(next).length > 0;
      return;
    }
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
      } else if (result === "failed" && asking !== undefined) {
        retryNeeded = true;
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
        if (!(yield* store.holds(device.token))) continue;
        const stillOpen = yield* openNow;
        if (Option.isNone(stillOpen)) {
          retryNeeded = true;
          continue;
        }
        if (!stillOpen.value.has(asking)) continue;
        const sendKey = yield* keyNow;
        if (Option.isNone(sendKey)) return;
        const result = yield* apple.send(sendKey.value, device, {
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
      if (device === undefined || gone.has(token) || !(yield* store.holds(token))) continue;
      const sendKey = yield* keyNow;
      if (Option.isNone(sendKey)) return;
      const result = yield* apple.send(sendKey.value, device, {
        payload: { aps: { badge } },
        priority: 5,
      });
      yield* settle(token, result);
    }
    for (const asking of new Set(closed.map((row) => row.asking))) {
      yield* store.forgetAsking(asking);
    }
  });

  /** Tells each phone of a notice, once and never again: one Apple doesn't take is lost. */
  const notify = Effect.fn("PushNotifier.notify")(function* (notice: {
    /** Its own: `apple.send` may send it twice, and a phone that got both shows one. */
    readonly id: string;
    readonly title: string;
    readonly body: string;
    readonly environmentId: string;
    readonly threadId: string;
  }) {
    // Apple takes at most 64 bytes.
    const collapseId = NodeCrypto.createHash("sha256").update(notice.id).digest("hex");
    for (const device of yield* store.devices()) {
      if (!(yield* store.holds(device.token))) continue;
      const sendKey = yield* keyNow;
      if (Option.isNone(sendKey)) return;
      const result = yield* apple.send(sendKey.value, device, {
        payload: {
          aps: { alert: { title: notice.title, body: notice.body }, sound: "default" },
          body: { environmentId: notice.environmentId, threadId: notice.threadId },
        },
        collapseId,
        priority: 10,
      });
      if (result === "gone") yield* store.drop(device.token);
    }
  }, lock.withPermits(1));

  /** Tells each phone of the askings open in `next` it hasn't heard of. */
  const deliver = (next: ReadonlyArray<WorkflowQuestion>) => lock.withPermits(1)(pass(next));
  /**
   * After a pass that couldn't tell every phone (Apple failed, or no key yet), tries again. Else it
   * lets go of a cleared or replaced key's connections, even if no question changes.
   */
  const retry = lock.withPermits(1)(
    Effect.suspend(() => {
      if (retryNeeded) return pass(open);
      if (!apple.connected()) return Effect.void;
      return Effect.flatMap(currentKey, apple.closeExcept);
    }),
  );

  const service = PushNotifier.of({
    register: Effect.fn("PushNotifier.register")(function* (sessionId, input) {
      yield* lock.withPermits(1)(
        Effect.gen(function* () {
          // Read now: the first list may not have come yet when a phone registers.
          const now = yield* openNow;
          yield* store.register(
            sessionId,
            input,
            Option.isSome(now) ? [...now.value] : askingsOf(open),
          );
          // A token taking over one Apple dropped hears what that one missed at the next tick.
          retryNeeded = true;
        }),
      );
      return { ready: Option.isSome(yield* currentKey) };
    }),
    unregister: Effect.fn("PushNotifier.unregister")(function* (sessionId, token) {
      yield* lock.withPermits(1)(store.unregister(sessionId, token));
    }),
  });
  return { service, deliver, retry, notify };
});

/** Tells of the notices workflows left, each removed first, so a restart tells none twice. */
export const sendNotices = Effect.fn("PushNotifier.sendNotices")(function* <E>(input: {
  readonly stored: Workflows.Workflows["Service"]["stored"];
  readonly storeDelete: Workflows.Workflows["Service"]["storeDelete"];
  readonly tell: (notice: PhoneNotice, id: string) => Effect.Effect<void, E>;
}) {
  // Off, the workflows refuse the read, and left no notice.
  const left = yield* input.stored(NOTICES).pipe(Effect.orElseSucceed(() => []));
  for (const { key, value } of left) {
    yield* input.storeDelete(key);
    const notice = decodeNotice(value);
    if (Option.isSome(notice)) yield* input.tell(notice.value, key);
  }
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
    const named = subject === undefined ? Option.none() : projectOfSubject(subject);
    if (Option.isSome(named)) return named;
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

  const { service, deliver, retry, notify } = yield* makeNotifier({
    apple,
    currentKey: readKey.pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, secrets)),
    bodyOf: (question) => bodyOf(question).pipe(Effect.orDie),
    openNow: workflows.questions.pipe(
      Effect.map((questions) => Option.some(new Set(askingsOf(questions)))),
      Effect.orElseSucceed(() => Option.none()),
    ),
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
  // Apple down for a while: what it refused goes out once it answers again.
  yield* retry.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not retry workflow question pushes", { cause }),
    ),
    Effect.repeat(Schedule.spaced(RETRY_INTERVAL)),
    Effect.forkScoped,
  );

  yield* sendNotices({
    stored: workflows.stored,
    storeDelete: workflows.storeDelete,
    tell: Effect.fn("PushNotifier.tellNotice")(function* ({ title, projectId, threadId }, id) {
      const project = yield* projects.getById(projectId);
      const server = yield* environment.getDescriptor;
      yield* notify({
        id,
        title,
        body: Option.isSome(project) ? project.value.title : server.label,
        environmentId: server.environmentId,
        threadId,
      });
    }),
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not send a workflow's notice", { cause }),
    ),
    Effect.repeat(Schedule.spaced(RETRY_INTERVAL)),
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
