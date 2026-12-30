import {
  type ProjectSetupRow,
  type ProjectSetupValues,
  type SetupTool,
  setupTools,
  toolQuery,
  toolSearchView,
  withTool,
} from "@t3tools/client-runtime/project-setup";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProjectProposal, ProjectSetupNote } from "@t3tools/contracts/projectSetup";
import { T, useGT, useMessages } from "gt-react";
import { PlusIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

import { useDebouncedValue } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import type { toolSearch } from "../../state/toolSearch";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";

interface ToolsProps {
  readonly environmentId: EnvironmentId;
  readonly search: typeof toolSearch;
  readonly values: ProjectSetupValues;
  readonly disabled: boolean;
  readonly onEdit: (change: Partial<ProjectSetupValues>) => void;
}

/** The tools a project's workspace gets: each with its reason and a switch, and a search for more. */
export function ProjectSetupTools({
  field,
  proposal,
  notes,
  children,
  ...props
}: ToolsProps & {
  readonly field: ProjectSetupRow["field"];
  readonly proposal: ProjectProposal;
  /** What they leave out. */
  readonly notes: ReadonlyArray<ProjectSetupNote>;
  /** What is wrong with them. */
  readonly children: ReactNode;
}) {
  const m = useMessages();
  const { values, disabled, onEdit } = props;
  const [off, setOff] = useState<ReadonlyArray<string>>([]);
  const [searching, setSearching] = useState(false);
  return (
    <div className="space-y-3 px-3 py-3 sm:px-4">
      <div className="space-y-0.5">
        <p className="text-sm font-medium">{field.title}</p>
        <p className="text-xs text-muted-foreground">{field.help}</p>
      </div>
      {children}
      <Tools
        tools={setupTools(proposal, values, off, m)}
        disabled={disabled}
        onToggle={(name, on) => {
          if (!on) setOff((all) => [...all, name]);
          onEdit(withTool(values, name, on));
        }}
      />
      {notes.map(({ text, todo }) => (
        <p key={text} className="text-xs text-muted-foreground">
          {todo === undefined ? text : `${text} ${todo}`}
        </p>
      ))}
      {searching ? (
        <ToolSearch {...props} />
      ) : (
        <Button size="sm" variant="outline" disabled={disabled} onClick={() => setSearching(true)}>
          <PlusIcon />
          <T>Add a tool</T>
        </Button>
      )}
    </div>
  );
}

function Tools({
  tools,
  disabled,
  onToggle,
}: {
  readonly tools: ReadonlyArray<SetupTool>;
  readonly disabled: boolean;
  readonly onToggle: (name: string, on: boolean) => void;
}) {
  const id = useId();
  return tools.length === 0 ? null : (
    <ul className="space-y-2">
      {tools.map(({ name, why, on }) => (
        <li key={name} className="flex items-start justify-between gap-4">
          <div className="min-w-0 space-y-0.5">
            <p className="text-sm break-words">{name}</p>
            <p id={`${id}-${name}`} className="text-xs text-muted-foreground">
              {why}
            </p>
          </div>
          <Switch
            aria-label={name}
            aria-describedby={`${id}-${name}`}
            checked={on}
            disabled={disabled}
            onCheckedChange={(next) => onToggle(name, next)}
          />
        </li>
      ))}
    </ul>
  );
}

function ToolSearch({ environmentId, search, values, disabled, onEdit }: ToolsProps) {
  const gt = useGT();
  const m = useMessages();
  const [typed, setTyped] = useState("");
  // Each search is a run on the server, so it waits until the typing stops.
  const query = useDebouncedValue(toolQuery(typed), 400);
  const found = useEnvironmentQuery(
    query === null ? null : search({ environmentId, input: { query } }),
    m,
  );
  const { state, text, tools } = toolSearchView(typed, query, found, values, m);
  return (
    <div className="space-y-3 border-t pt-3">
      <Input
        size="sm"
        type="search"
        autoFocus
        value={typed}
        disabled={disabled}
        aria-label={gt`Search for a tool`}
        placeholder={gt`Search for a tool`}
        onChange={(event) => setTyped(event.currentTarget.value)}
      />
      <Tools
        tools={tools}
        disabled={disabled}
        onToggle={(name, on) => onEdit(withTool(values, name, on))}
      />
      {text === null ? null : (
        <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
          {state === "searching" ? <Spinner className="size-3.5 shrink-0" /> : null}
          {text}
        </p>
      )}
      {state === "failed" ? (
        <Button size="sm" variant="outline" onClick={found.refresh}>
          <T>Search again</T>
        </Button>
      ) : null}
    </div>
  );
}
