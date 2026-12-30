import { createToolSearchAtoms } from "@t3tools/client-runtime/state/tool-search";

import { connectionAtomRuntime } from "../connection/runtime";

/** What the server finds for a query, of the tools a project's workspace can get. */
export const toolSearch = createToolSearchAtoms(connectionAtomRuntime);
