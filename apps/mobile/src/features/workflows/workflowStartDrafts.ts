import { workflowStartDrafts } from "@t3tools/client-runtime/workflows";

import { uuidv4 } from "../../lib/uuid";

/** The phone's starts by hand not yet settled, kept past the sheet or confirm they began in. */
export const startDrafts = workflowStartDrafts(uuidv4);
