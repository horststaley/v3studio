// What V3 Studio hands a workflow file as globals, for the files here to be type-checked. The
// imports are of types alone, which Node strips: nothing here loads `effect` at run time.
import type * as api from "../../../apps/server/src/workflows/api.ts";
import type * as DurationTypes from "effect/Duration";
import type * as EffectTypes from "effect/Effect";
import type * as OptionTypes from "effect/Option";
import type * as SchemaTypes from "effect/Schema";

declare global {
  const T3: Omit<typeof api, "Duration" | "Effect" | "Option" | "Schedule" | "Schema">;
  const Duration: typeof api.Duration;
  const Effect: typeof api.Effect;
  const Option: typeof api.Option;
  const Schedule: typeof api.Schedule;
  const Schema: typeof api.Schema;
  namespace Duration {
    type Input = DurationTypes.Input;
  }
  namespace Effect {
    type Effect<A, E = never, R = never> = EffectTypes.Effect<A, E, R>;
  }
  namespace Option {
    type Option<A> = OptionTypes.Option<A>;
  }
  /** What `Schema.Codec` is as a type; not a namespace, which would hide the value's types. */
  type Codec<A, I = A> = SchemaTypes.Codec<A, I>;
}
