import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import {
  folderName,
  savedFolders,
  withFolder,
  withoutFolder,
  type WorkflowSettingsJson as Json,
} from "@t3tools/client-runtime/workflow-settings";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowSettingsField } from "@t3tools/contracts/workflowSettings";
import { T, useGT, useMessages, Var } from "gt-react";
import { ChevronDownIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useDebouncedValue } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import type { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../ui/combobox";

/** Which field of which entry asks: the workflow lists its choices for the entry as saved. */
export interface FolderAsks {
  readonly settings: string;
  readonly entry: string;
  /** The title of a changed field to save before a folder is picked, if any. */
  readonly first: string | null;
}

type ChoicesList = typeof serverEnvironment.workflowSettingsChoices;

/** Folders of the entry's repository, each with what is picked for it. */
export function FoldersControl({
  environmentId,
  list,
  field,
  asks,
  value,
  disabled,
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly list: ChoicesList;
  readonly field: WorkflowSettingsField;
  readonly asks: FolderAsks;
  readonly value: Json | undefined;
  readonly disabled: boolean;
  readonly onChange: (value: Json | undefined) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  /** A folder picked to be added, until something is picked for it. */
  const [adding, setAdding] = useState<string | null>(null);
  const saved = savedFolders(value);
  const what = field.folders ?? "";
  const picker = { environmentId, list, asks, field: field.key, disabled };
  const rows = [
    ...saved.map(({ folder, name }) => ({ folder, name: name as string | null })),
    ...(adding === null ? [] : [{ folder: adding, name: null }]),
  ];
  return (
    <div className="space-y-2">
      {rows.map(({ folder, name }) => {
        const at = folderName(folder, m);
        return (
          <div key={folder} className="space-y-1.5 rounded-lg border p-2">
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 text-sm break-words">{at}</span>
              <Button
                variant="ghost"
                size="icon-xs"
                disabled={disabled}
                aria-label={gt`Remove ${{ folder: at }}`}
                onClick={() => {
                  if (name === null) setAdding(null);
                  else onChange(withoutFolder(value, folder));
                }}
              >
                <Trash2Icon />
              </Button>
            </div>
            <ChoicePicker
              {...picker}
              from="linked"
              label={gt`${{ what }} for ${{ folder: at }}`}
              search={gt`Search by name`}
              onPick={(picked) => {
                setAdding(null);
                onChange(withFolder(value, { folder, id: picked.value, name: picked.label }));
              }}
            >
              {/* Says what to pick until something is. */}
              <span className={name === null ? "truncate text-muted-foreground" : "truncate"}>
                {name ?? what}
              </span>
              <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
            </ChoicePicker>
          </div>
        );
      })}
      {adding === null ? (
        <ChoicePicker
          {...picker}
          from="folders"
          label={gt`Add a folder`}
          search={gt`Search folders`}
          leaveOut={saved.map(({ folder }) => folder)}
          onPick={(picked) => setAdding(picked.value)}
        >
          <span className="flex items-center gap-1.5">
            <PlusIcon className="size-3.5" />
            <T>Add a folder</T>
          </span>
        </ChoicePicker>
      ) : null}
    </div>
  );
}

/** One of what the workflow lists, found by a search on the server; read once it is opened. */
function ChoicePicker({
  environmentId,
  list,
  asks,
  field,
  from,
  label,
  search,
  leaveOut = [],
  disabled,
  onPick,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly list: ChoicesList;
  readonly asks: FolderAsks;
  readonly field: string;
  readonly from: "folders" | "linked";
  readonly label: string;
  readonly search: string;
  readonly leaveOut?: ReadonlyArray<string>;
  readonly disabled: boolean;
  readonly onPick: (picked: { readonly value: string; readonly label: string }) => void;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const settled = useDebouncedValue(query, 250);
  const { settings, entry, first } = asks;
  const unsaved = from === "folders" ? first : null;
  const listed = useEnvironmentQuery(
    open && unsaved === null
      ? list({
          environmentId,
          input: { settings, entry, field, from, search: settled },
        })
      : null,
    m,
  );
  const choices = (listed.data?.choices ?? []).filter(({ value }) => !leaveOut.includes(value));
  const text = (choice: (typeof choices)[number]) =>
    from === "folders" ? folderName(choice.value, m) : choice.label;
  const problem =
    unsaved === null
      ? (listed.error ?? listed.data?.problem ?? null)
      : gt`Save the change to “${{ field: unsaved }}” first, then pick a folder.`;
  const close = (next: boolean) => {
    setOpen(next);
    if (!next) setQuery("");
  };
  const items = choices.map(({ value }) => value);
  return (
    <Combobox
      items={items}
      filteredItems={items}
      value={null}
      inputValue={query}
      onInputValueChange={setQuery}
      open={open}
      onOpenChange={close}
      disabled={disabled}
      onValueChange={(next) => {
        const picked = choices.find(({ value }) => value === next);
        if (picked === undefined) return;
        close(false);
        onPick({ value: picked.value, label: picked.label });
      }}
    >
      <ComboboxTrigger
        render={<Button variant="outline" size="sm" />}
        className="w-full justify-between"
        aria-label={label}
      >
        {children}
      </ComboboxTrigger>
      <ComboboxPopup align="start" className="w-72">
        <ComboboxSearchInput placeholder={search} />
        {problem === null ? (
          <ComboboxEmpty>
            {listed.data === null || settled !== query ? <T>Loading…</T> : <T>No matches</T>}
          </ComboboxEmpty>
        ) : (
          <p className="px-3 py-2 text-xs text-muted-foreground">{problem}</p>
        )}
        <ComboboxList>
          {(item: string) => {
            const choice = choices.find(({ value }) => value === item);
            if (choice === undefined) return null;
            return (
              <ComboboxItem key={item} value={item}>
                <span className="block min-w-0">
                  <span className="block break-words">{text(choice)}</span>
                  {choice.usedAt === undefined ? null : (
                    <span className="block text-xs text-muted-foreground">
                      <T>
                        Last used <Var>{formatRelativeTimeLabel(choice.usedAt, m)}</Var>
                      </T>
                    </span>
                  )}
                </span>
              </ComboboxItem>
            );
          }}
        </ComboboxList>
        {listed.data?.more === true ? (
          <p className="border-t px-3 py-2 text-xs text-muted-foreground">
            <T>There are more. Search to find them.</T>
          </p>
        ) : null}
      </ComboboxPopup>
    </Combobox>
  );
}
