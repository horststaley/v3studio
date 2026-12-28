import type { WorkflowSettingsField } from "@t3tools/contracts/workflowSettings";
import { lostBlanks } from "@t3tools/client-runtime/workflow-settings";
import { part, plural, T, useGT, Var } from "gt-react";
import { ArrowLeftIcon, PencilIcon } from "lucide-react";
import type { ReactNode } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { SettingsSection } from "../settings/settingsLayout";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";

/** A brief being edited. The settings page holds it, so new values on the server never drop it. */
export interface BriefEdit {
  readonly name: string;
  readonly entry: string | null;
  readonly field: string;
  /** The saved text the edit started from. */
  readonly base: string;
  readonly text: string;
  readonly saving: boolean;
  /** The version its save made. Until the server lists it, the text shown is this one. */
  readonly made: number | null;
}

/** Opened from a row far down the settings, the page would keep their scroll and start midway. */
const startAtTop = (page: HTMLDivElement | null) => page?.scrollIntoView({ block: "start" });

/** One brief on a page of its own: its text to read or edit, and the blanks the app fills in. */
export function WorkflowSettingsBriefPage({
  entry,
  called,
  field,
  saved,
  edit,
  unsavedEntry,
  locked,
  away,
  problems,
  readOnly,
  onBack,
  onEdit,
  onSave,
}: {
  readonly entry: string | null;
  /** What the page calls that entry. */
  readonly called: string | null;
  readonly field: WorkflowSettingsField;
  readonly saved: string;
  readonly edit: BriefEdit | null;
  /** The entry is only in the form yet, so its text is kept there and saved with it. */
  readonly unsavedEntry: boolean;
  /** Something is being saved, or this device may not save. */
  readonly locked: boolean;
  /** The server's name while it is not connected. */
  readonly away: string | null;
  readonly problems: ReadonlyArray<string>;
  readonly readOnly: ReactNode;
  readonly onBack: () => void;
  readonly onEdit: (edit: Omit<BriefEdit, "name"> | null) => void;
  readonly onSave: (text: string) => void;
}) {
  const gt = useGT();
  const editing = edit !== null && edit.made === null;
  const text = edit?.text ?? saved;
  const changed = editing && edit.text !== saved;
  const cancel = async () => {
    if (
      editing &&
      edit.text !== edit.base &&
      !(await requestConfirmDialog(gt`Discard your changes to this text?`, {
        variant: "destructive",
        confirmLabel: gt`Discard changes`,
      }))
    ) {
      return;
    }
    onEdit(null);
  };
  const save = async () => {
    const lost = lostBlanks(field, saved, text);
    if (lost.length > 0) {
      const list = lost.map((blank) => `{{${blank.name}}}: ${blank.becomes}`).join("\n");
      const question = gt`${plural(
        { count: lost.length },
        {
          one: part`Save without this blank?`,
          other: part`Save without these ${{ count: lost.length }} blanks?`,
        },
      )}`;
      const why = gt`Your text leaves this out, so the agent won't be told:`;
      const confirmed = await requestConfirmDialog(`${question}\n${why}\n${list}`, {
        confirmLabel: gt`Save anyway`,
      });
      if (!confirmed) return;
    }
    onSave(text);
  };
  return (
    <div ref={startAtTop} className="mx-auto w-full max-w-5xl space-y-5 px-3 py-4 sm:px-6 sm:py-6">
      <div className="sticky top-0 z-10 -mx-3 flex flex-wrap items-center justify-between gap-2 bg-background px-3 py-2 sm:-mx-6 sm:px-6">
        <Button size="sm" variant="ghost" onClick={onBack}>
          <ArrowLeftIcon />
          <T context="back to the workflow settings from one brief">Settings</T>
        </Button>
        {field.confirm ? null : editing ? (
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={edit.saving}
              onClick={() => void cancel()}
            >
              <T>Cancel</T>
            </Button>
            <Button
              size="sm"
              disabled={!changed || locked || away !== null}
              onClick={() => void save()}
            >
              {unsavedEntry ? (
                <T context="keep an edited text in the form, to be saved with it">Keep text</T>
              ) : (
                <T context="verb, save one edited text">Save</T>
              )}
            </Button>
          </div>
        ) : (
          <Button
            size="sm"
            variant="outline"
            disabled={locked || away !== null}
            onClick={() =>
              onEdit({
                entry,
                field: field.key,
                base: saved,
                text: saved,
                saving: false,
                made: null,
              })
            }
          >
            <PencilIcon />
            <T context="verb, edit one long text">Edit</T>
          </Button>
        )}
      </div>
      <div className="space-y-1 px-1">
        <h2 className="text-lg font-semibold">{field.title}</h2>
        {called === null ? null : <p className="text-sm font-medium">{called}</p>}
        {field.help ? <p className="text-sm text-muted-foreground">{field.help}</p> : null}
        {readOnly}
        {field.confirm ? null : unsavedEntry ? (
          <p className="text-sm text-muted-foreground">
            <T>
              <Var>{called}</Var> isn't saved yet. This text is kept in the form and saved with it.
            </T>
          </p>
        ) : (
          <p className="text-sm text-muted-foreground">
            <T>
              A change applies to runs that start after you save. Runs keep what they started with.
            </T>
          </p>
        )}
        {away === null ? null : (
          <p className="text-sm text-warning-foreground" role="status">
            <T>
              <Var>{away}</Var> is not connected. Your text stays here until it is.
            </T>
          </p>
        )}
        {editing && !edit.saving && saved !== edit.base ? (
          <p className="text-sm text-warning-foreground" role="status">
            <T>
              This text was changed on the server while you were editing. Saving replaces that
              change; Cancel shows it.
            </T>
          </p>
        ) : null}
        {problems.map((problem) => (
          <p key={problem} className="text-sm text-destructive-foreground" role="alert">
            {problem}
          </p>
        ))}
      </div>
      {editing ? (
        <Textarea
          grow
          rows={16}
          autoFocus
          value={edit.text}
          readOnly={edit.saving}
          aria-label={field.title}
          onChange={(event) => onEdit({ ...edit, text: event.target.value })}
        />
      ) : (
        <div className="rounded-lg border bg-card px-3 py-3 text-sm leading-relaxed whitespace-pre-wrap wrap-anywhere sm:px-4">
          {text.trim() === "" ? (
            <span className="text-muted-foreground">
              <T context="a long text with nothing in it">Empty</T>
            </span>
          ) : (
            text
          )}
        </div>
      )}
      {field.blanks === undefined || field.blanks.length === 0 ? null : (
        <SettingsSection
          title={gt`Blanks the app fills in`}
          description={gt`Write one in the text and each run puts its own words there.`}
        >
          <dl>
            {field.blanks.map((blank) => (
              <div
                key={blank.name}
                className="flex flex-col gap-1 px-3 py-2.5 text-sm sm:flex-row sm:gap-6 sm:px-4"
              >
                <dt className="shrink-0 font-mono text-xs leading-5 sm:w-44">{`{{${blank.name}}}`}</dt>
                <dd className="min-w-0 text-muted-foreground">{blank.becomes}</dd>
              </div>
            ))}
          </dl>
        </SettingsSection>
      )}
    </div>
  );
}
