// The workflows that set a project up, by themselves and with short waits, for their tests.
import { projectProposal } from "../lib/projectProposal.ts";
import { projectSetupWorkflow } from "../lib/projectSetup.ts";
import { LOOP } from "../lib/projects.ts";

const loop = T3.settings("loop", LOOP);
projectProposal(loop);
projectSetupWorkflow(loop, { look: 100, laterLook: 100, busy: 100, tries: 5 });
