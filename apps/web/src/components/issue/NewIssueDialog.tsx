import { issueLabelNames, type NewIssueTarget } from "@t3tools/client-runtime/issue-list";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { T, useGT } from "gt-react";
import { useId, useState } from "react";

import { issueEnvironment } from "~/state/issues";
import { useAtomCommand } from "~/state/use-atom-command";
import { readableFailure } from "../pullRequest/pullRequestDetail.logic";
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
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";

type CreatedIssue = Pick<
  NewIssueTarget,
  "environmentId" | "projectId" | "tracker" | "host" | "scope"
> & { readonly key: string; readonly url: string };

/** Files an issue in one of `targets`: a title, a description, and labels where the tracker has them. */
export function NewIssueDialog({
  targets,
  onCreated,
  close,
}: {
  readonly targets: ReadonlyArray<NewIssueTarget>;
  readonly onCreated: (issue: CreatedIssue) => void;
  readonly close: () => void;
}) {
  const gt = useGT();
  const formId = useId();
  const create = useAtomCommand(issueEnvironment.create, { reportFailure: false });
  const [targetIndex, setTargetIndex] = useState(0);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [labels, setLabels] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const target = targets[targetIndex] ?? targets[0];
  const targetLabel = (option: NewIssueTarget) => `${option.projectTitle} · ${option.scope}`;

  const submit = async () => {
    if (target === undefined || busy || title.trim() === "") return;
    setBusy(true);
    setError(null);
    const result = await create({
      environmentId: target.environmentId,
      input: {
        projectId: target.projectId,
        tracker: target.tracker,
        ...(target.host === undefined ? {} : { host: target.host }),
        scope: target.scope,
        title: title.trim(),
        body,
        labels: target.labels ? issueLabelNames(labels) : [],
        assignees: [],
      },
    });
    setBusy(false);
    if (result._tag !== "Success") {
      const failure = squashAtomCommandFailure(result);
      setError(readableFailure(failure, gt`The issue could not be filed.`));
      return;
    }
    onCreated({
      environmentId: target.environmentId,
      projectId: target.projectId,
      tracker: target.tracker,
      host: target.host,
      scope: target.scope,
      key: result.value.key,
      url: result.value.url,
    });
    close();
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
          <DialogTitle>
            <T>New issue</T>
          </DialogTitle>
          {target === undefined ? null : (
            <DialogDescription>{gt`Filed in ${{ target: targetLabel(target) }}.`}</DialogDescription>
          )}
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            {targets.length > 1 ? (
              <div className="grid gap-2">
                <Label htmlFor={`${formId}-target`}>
                  <T>Project</T>
                </Label>
                <Select
                  value={String(targetIndex)}
                  disabled={busy}
                  onValueChange={(next) => setTargetIndex(Number(next))}
                >
                  <SelectTrigger id={`${formId}-target`} size="sm">
                    <SelectValue>{target === undefined ? null : targetLabel(target)}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {targets.map((option, index) => (
                      <SelectItem
                        key={`${option.environmentId}:${option.projectId}:${option.tracker}:${option.scope}`}
                        value={String(index)}
                      >
                        {targetLabel(option)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            ) : null}
            <div className="grid gap-2">
              <Label htmlFor={`${formId}-title`}>
                <T>Title</T>
              </Label>
              <Input
                id={`${formId}-title`}
                autoFocus
                value={title}
                disabled={busy}
                maxLength={1024}
                onChange={(event) => setTitle(event.target.value)}
              />
            </div>
            <div className="grid gap-2">
              <Label htmlFor={`${formId}-body`}>
                <T>Description</T>
              </Label>
              <Textarea
                id={`${formId}-body`}
                value={body}
                disabled={busy}
                rows={6}
                maxLength={65_536}
                onChange={(event) => setBody(event.target.value)}
              />
            </div>
            {target?.labels === true ? (
              <div className="grid gap-2">
                <Label htmlFor={`${formId}-labels`}>
                  <T>Labels</T>
                </Label>
                <Input
                  id={`${formId}-labels`}
                  value={labels}
                  disabled={busy}
                  placeholder={gt`Separated by commas`}
                  onChange={(event) => setLabels(event.target.value)}
                />
              </div>
            ) : null}
            {error === null ? null : (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={close}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={formId} disabled={busy || title.trim() === ""}>
            <T>File issue</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
