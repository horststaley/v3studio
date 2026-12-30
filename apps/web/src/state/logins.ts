import { createLoginEnvironmentAtoms } from "@t3tools/client-runtime/state/logins";

import { connectionAtomRuntime } from "../connection/runtime";

export const loginEnvironment = createLoginEnvironmentAtoms(connectionAtomRuntime);
