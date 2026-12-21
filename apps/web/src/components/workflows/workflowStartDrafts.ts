import { workflowStartDrafts } from "@t3tools/client-runtime/workflows";

import { randomUUID } from "../../lib/utils";

/** This app's starts by hand not yet settled, kept past the dialog they began in. */
export const startDrafts = workflowStartDrafts(randomUUID);
