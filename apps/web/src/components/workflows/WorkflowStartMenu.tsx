import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  workflowLabel,
  workflowStartGroups,
  workflowStartInput,
  workflowStartStep,
} from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowSummary } from "@t3tools/contracts/workflow";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, PlayIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemLabel,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { Textarea } from "../ui/textarea";
import { WorkflowChip } from "./WorkflowRunFeed";
import { startDrafts } from "./workflowStartDrafts";

/** Start, beside Definitions: each workflow the server has, started after a confirm or a payload. */
export function WorkflowStartMenu({
  environmentId,
  onStarted,
}: {
  readonly environmentId: EnvironmentId;
  readonly onStarted: (runId: string) => void;
}) {
  const gt = useGT();
  const live = useEnvironmentQuery(serverEnvironment.workflowsLive({ environmentId, input: {} }));
  const canStart = useAtomValue(serverEnvironment.startWorkflowRun.permissionAtom(environmentId));
  // By name: the dialog follows the definition as it changes, and closes if it goes.
  const [picked, setPicked] = useState<string | null>(null);
  const workflows = live.data?.workflows ?? [];
  const pickedWorkflow = workflows.find((workflow) => workflow.name === picked);
  if (!canStart || workflows.length === 0) return null;
  // Those that run by themselves can still be started by hand, but are kept apart as automatic.
  const groups = workflowStartGroups(workflows);
  const item = (workflow: WorkflowSummary) => (
    <MenuItem key={workflow.name} onClick={() => setPicked(workflow.name)}>
      <WorkflowChip name={workflow.name} />
      <span className="flex min-w-0 flex-col">
        <MenuItemLabel>{workflowLabel(workflow)}</MenuItemLabel>
        {workflow.triggers.length === 0 ? null : (
          <span className="text-muted-foreground text-xs">
            {gt`Automatic · ${{ triggers: workflow.triggers.join(", ") }}`}
          </span>
        )}
        {workflow.description === undefined ? null : (
          <span className="line-clamp-2 text-muted-foreground text-xs">{workflow.description}</span>
        )}
      </span>
    </MenuItem>
  );
  return (
    <>
      <Menu>
        <MenuTrigger
          render={
            <Button
              size="sm"
              variant="outline"
              aria-label={gt({ context: "verb, starts a workflow run" })`Start`}
            />
          }
        >
          <PlayIcon />
          <span className="hidden sm:inline">
            <T context="verb, starts a workflow run">Start</T>
          </span>
          <ChevronDownIcon />
        </MenuTrigger>
        <MenuPopup align="end" className="max-w-96">
          {groups.byHand.map(item)}
          {groups.automatic.length === 0 ? null : (
            <>
              {groups.byHand.length === 0 ? null : <MenuSeparator />}
              <MenuGroup>
                <MenuGroupLabel>
                  <T context="heading over workflows that start on their own triggers">
                    Run by themselves
                  </T>
                </MenuGroupLabel>
                {groups.automatic.map(item)}
              </MenuGroup>
            </>
          )}
        </MenuPopup>
      </Menu>
      {pickedWorkflow === undefined ? null : (
        <WorkflowStartDialog
          key={pickedWorkflow.name}
          environmentId={environmentId}
          workflow={pickedWorkflow}
          close={() => setPicked(null)}
          onStarted={(runId) => {
            setPicked(null);
            onStarted(runId);
          }}
        />
      )}
    </>
  );
}

function WorkflowStartDialog({
  environmentId,
  workflow,
  close,
  onStarted,
}: {
  readonly environmentId: EnvironmentId;
  readonly workflow: WorkflowSummary;
  readonly close: () => void;
  readonly onStarted: (runId: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const start = useAtomCommand(serverEnvironment.startWorkflowRun, {
    label: "workflow start",
    reportFailure: false,
  });
  const takesPayload = workflowStartStep(workflow) === "payload";
  const [draft, setDraft] = useState(() => startDrafts.read(environmentId, workflow.name));
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const shown = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a start settling after its dialog closed, or after a switch to another environment, must not open its run over what the person moved to
  useLayoutEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  const submit = async () => {
    if (busy) return;
    // A draft's text outlives its field: a workflow that no longer takes a payload sends none.
    const text = takesPayload ? draft.text : "";
    const request = workflowStartInput(workflow.name, text, draft.key, m);
    if ("problem" in request) return setProblem(request.problem);
    setBusy(true);
    setProblem(null);
    const result = await start({ environmentId, input: request.input });
    setBusy(false);
    if (result._tag === "Success") {
      startDrafts.started(environmentId, workflow.name, request.input.idempotencyKey);
      if (shown.current) onStarted(result.value.runId);
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setProblem(thrownErrorMessage(failure, m) ?? String(failure));
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup className="max-w-lg" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>{gt`Start ${{ name: workflowLabel(workflow) }}?`}</DialogTitle>
          <DialogDescription>
            {takesPayload
              ? gt`Give the run its payload, as JSON. The workflow checks it before the run starts.`
              : gt`A new run of it starts now.`}
          </DialogDescription>
        </DialogHeader>
        {takesPayload || problem !== null ? (
          <DialogPanel>
            <div className="flex flex-col gap-2">
              {takesPayload ? (
                <>
                  <p className="font-mono text-muted-foreground text-xs">{workflow.payload}</p>
                  <Textarea
                    autoFocus
                    spellCheck={false}
                    rows={6}
                    // The text in flight goes with its key: an edit mid-start would make a new one.
                    readOnly={busy}
                    aria-label={gt`Payload, as JSON`}
                    placeholder="{}"
                    value={draft.text}
                    onChange={(event) => {
                      setDraft(
                        startDrafts.edit(environmentId, workflow.name, event.currentTarget.value),
                      );
                      setProblem(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                        event.preventDefault();
                        void submit();
                      }
                    }}
                  />
                </>
              ) : null}
              {problem === null ? null : (
                <p role="alert" className="text-destructive-foreground text-sm">
                  {problem}
                </p>
              )}
            </div>
          </DialogPanel>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={close}>
            <T>Cancel</T>
          </Button>
          <Button disabled={busy} onClick={() => void submit()}>
            <T context="verb, starts a workflow run">Start</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
