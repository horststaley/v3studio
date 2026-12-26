// What V3 Studio hands a workflow file as globals, for tests that import the lib's modules.
import * as api from "../../../apps/server/src/workflows/api.ts";

const { Duration, Effect, Option, Schedule, Schema, ...t3 } = api;
Object.assign(globalThis, { T3: t3, Duration, Effect, Option, Schedule, Schema });
