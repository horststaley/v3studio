import type {
  EnvironmentId,
  IssueListResult,
  IssueTrackerKind,
  ProjectId,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { T, useGT } from "gt-react";
import { useId, useState } from "react";

import { issueEnvironment } from "~/state/issues";
import { useAtomCommand } from "~/state/use-atom-command";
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

/** Somewhere a new issue can be filed: one project's scope on a tracker that files issues. */
interface NewIssueTarget {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectTitle: string;
  readonly tracker: IssueTrackerKind;
  readonly host: string | undefined;
  readonly scope: string;
  readonly labels: boolean;
}

interface CreatedIssue {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly tracker: IssueTrackerKind;
  readonly host: string | undefined;
  readonly scope: string;
  readonly key: string;
  readonly url: string;
}

/** Each scope a listing covers whose tracker can file issues, once per project and scope. */
export function newIssueTargets(
  answers: ReadonlyArray<readonly [EnvironmentId, IssueListResult]>,
  projectTitle: (environmentId: EnvironmentId, projectId: ProjectId) => string | undefined,
): NewIssueTarget[] {
  const seen = new Set<string>();
  return answers.flatMap(([environmentId, answer]) =>
    (answer.scopes ?? []).flatMap((scope) => {
      const tracker = answer.trackers.find(
        (candidate) =>
          candidate.tracker === scope.tracker &&
          (scope.host === undefined || candidate.host === scope.host),
      );
      const title = projectTitle(environmentId, scope.projectId);
      const key = JSON.stringify([environmentId, scope.projectId, scope.tracker, scope.scope]);
      if (tracker?.capabilities?.create !== true || title === undefined || seen.has(key)) return [];
      seen.add(key);
      return [
        {
          environmentId,
          projectId: scope.projectId,
          projectTitle: title,
          tracker: scope.tracker,
          host: scope.host ?? tracker.host,
          scope: scope.scope,
          labels: tracker.capabilities.labels,
        },
      ];
    }),
  );
}

const labelNames = (text: string) =>
  [
    ...new Set(
      text
        .split(",")
        .map((name) => name.trim())
        .filter((name) => name !== ""),
    ),
  ].slice(0, 50);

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
        labels: target.labels ? labelNames(labels) : [],
        assignees: [],
      },
    });
    setBusy(false);
    if (result._tag !== "Success") {
      const failure = squashAtomCommandFailure(result);
      setError(failure instanceof Error ? failure.message : gt`The issue could not be filed.`);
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
