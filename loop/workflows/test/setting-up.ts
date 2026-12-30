// The workflows that set a project up, by themselves and with short waits, for their tests.
import { packageSearch } from "../lib/projectPackages.ts";
import { projectProposal } from "../lib/projectProposal.ts";
import { workspaceRebuild } from "../lib/projectRebuild.ts";
import { projectSetupWorkflow } from "../lib/projectSetup.ts";
import { LOOP } from "../lib/projects.ts";

const loop = T3.settings("loop", LOOP);
/** The test's own archive (`setup-harness.ts`). */
const archive = process.env["SETUP_ARCHIVE"];
projectProposal(loop, archive);
projectSetupWorkflow(
  loop,
  { look: 100, laterLook: 100, busy: 100, tries: 5, archive: 100, archiveTries: 2 },
  archive,
);
packageSearch(archive);
workspaceRebuild({ busy: 100, tries: 5 });
