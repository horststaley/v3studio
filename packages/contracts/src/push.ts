import * as Schema from "effect/Schema";

import { WorkflowQuestion } from "./workflow.ts";

/** Which of Apple's push services a build's device token belongs to. */
export const PushEnvironment = Schema.Literals(["production", "development"]);
export type PushEnvironment = typeof PushEnvironment.Type;

/** An iPhone's device token, as hex: Apple's are 32 bytes today and may grow. */
export const PushDeviceToken = Schema.String.check(Schema.isPattern(/^[0-9a-fA-F]{64,200}$/));

/**
 * A phone asking this server to tell it, through Apple, when a workflow question opens. The
 * server keeps it with the phone's sign-in session, and drops it when that session ends.
 */
export const PushRegisterInput = Schema.Struct({
  token: PushDeviceToken,
  /** The app's bundle ID, which Apple calls its topic. */
  topic: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9.-]{0,154}$/)),
  environment: PushEnvironment,
});
export type PushRegisterInput = typeof PushRegisterInput.Type;

export const PushRegisterResult = Schema.Struct({
  /** False while no push key is set up on this server: it keeps the phone, but sends nothing. */
  ready: Schema.Boolean,
});
export type PushRegisterResult = typeof PushRegisterResult.Type;

export const PushUnregisterInput = Schema.Struct({ token: PushDeviceToken });
export type PushUnregisterInput = typeof PushUnregisterInput.Type;

/** A push names only its question's random asking ID; the phone asks the server for the rest. */
export const PushQuestionInput = Schema.Struct({
  asking: Schema.String.check(Schema.isPattern(/^[0-9a-fA-F]{1,64}$/)),
});
export type PushQuestionInput = typeof PushQuestionInput.Type;

/** The open question with that asking, also one the list leaves out; null once it no longer waits. */
export const PushQuestionResult = Schema.NullOr(WorkflowQuestion);
export type PushQuestionResult = typeof PushQuestionResult.Type;
