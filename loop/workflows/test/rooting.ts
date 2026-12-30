// The workflow that runs one command as root, by itself and with short waits, for its tests.
import { rootCommandWorkflow } from "../lib/rootCommand.ts";

rootCommandWorkflow({ look: 20, looks: 3, untold: 3 });
