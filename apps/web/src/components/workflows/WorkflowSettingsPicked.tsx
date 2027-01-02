import type { WorkflowSettingsJson as Json } from "@t3tools/client-runtime/workflow-settings";
import {
  clockTime,
  hasWord,
  limitsText,
  nextTime,
  numbersFor,
  numberText,
  siteName,
  siteProblem,
  timeText,
  withoutWord,
  withWord,
  wordsIn,
  zoneChoices,
  zoneName,
  zoneTime,
} from "@t3tools/client-runtime/workflow-settings-picks";
import type { WorkflowSettingsField } from "@t3tools/contracts/workflowSettings";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { Button } from "../ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../ui/combobox";
import { Input } from "../ui/input";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { useVirtualizedCombobox, VirtualizedComboboxList } from "../VirtualizedComboboxList";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useNowMs } from "./WorkflowQuestionCard";

const NONE = "\u0000none";
const CUSTOM = "\u0000custom";

interface PickedProps {
  readonly field: WorkflowSettingsField;
  readonly value: Json | undefined;
  readonly disabled: boolean;
  readonly onChange: (value: Json | undefined) => void;
}

/** A number of common values, or one that is typed. */
export function PickedNumber({
  field,
  value,
  takes,
  disabled,
  onChange,
}: PickedProps & { readonly takes: Json | undefined }) {
  const gt = useGT();
  const m = useMessages();
  const [custom, setCustom] = useState(false);
  const saved = typeof value === "number" ? value : null;
  const limits = limitsText(field, m);
  const none = field.empty ?? gt`None`;
  const label = saved === null ? none : numberText(saved, takes, m);
  return (
    <div className="space-y-2">
      <Select
        value={custom ? CUSTOM : saved === null ? NONE : String(saved)}
        disabled={disabled}
        onValueChange={(next) => {
          if (next === null) return;
          setCustom(next === CUSTOM);
          if (next !== CUSTOM) onChange(next === NONE ? undefined : Number(next));
        }}
      >
        <SelectTrigger size="sm" aria-label={gt`${{ label: field.title }}, ${{ value: label }}`}>
          <SelectValue>{label}</SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {field.optional ? <SelectItem value={NONE}>{none}</SelectItem> : null}
          {numbersFor(field, value).map((number) => (
            <SelectItem key={number} value={String(number)}>
              {numberText(number, takes, m)}
            </SelectItem>
          ))}
          <SelectItem value={CUSTOM}>
            <T>Custom…</T>
          </SelectItem>
        </SelectPopup>
      </Select>
      {custom ? (
        <div className="space-y-1">
          <NumberField
            size="sm"
            value={saved}
            min={field.min}
            max={field.max}
            step={1}
            disabled={disabled}
            // Emptied to type another, it keeps the last one.
            onValueChange={(next) => {
              if (next !== null) onChange(Math.round(next));
            }}
          >
            <NumberFieldGroup>
              <NumberFieldDecrement />
              <NumberFieldInput aria-label={gt`Custom number`} />
              <NumberFieldIncrement />
            </NumberFieldGroup>
          </NumberField>
          {limits === null ? null : <p className="text-xs text-muted-foreground">{limits}</p>}
        </div>
      ) : null}
    </div>
  );
}

/** A time zone, found by a search, each with the time there now. */
export function PickedZone({ field, value, disabled, onChange }: PickedProps) {
  const gt = useGT();
  const m = useMessages();
  const [open, setOpen] = useState(false);
  /** Whether the list is drawn: also while it closes, so that it doesn't empty before it is gone. */
  const [drawn, setDrawn] = useState(false);
  const [query, setQuery] = useState("");
  const combobox = useVirtualizedCombobox();
  const now = useNowMs();
  const used = typeof value === "string" ? value.trim() : "";
  const device = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  const choices = drawn ? zoneChoices(field, value, device, query, m) : [];
  const items = choices.map(({ zone }) => zone);
  const label = used === "" ? gt`None` : zoneName(used);
  return (
    <Combobox
      items={items}
      filteredItems={items}
      filter={null}
      autoHighlight
      virtualized
      value={used}
      open={open}
      onItemHighlighted={(zone, details) => combobox.onItemHighlighted(open, zone, details)}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setDrawn(true);
        else combobox.clearHighlight();
      }}
      onOpenChangeComplete={(next) => {
        if (next) return;
        setDrawn(false);
        setQuery("");
      }}
      disabled={disabled}
      onValueChange={(next) => {
        // The one in use stays as it is written.
        if (next !== null && next !== used) onChange(next);
      }}
    >
      <ComboboxTrigger
        render={<Button variant="outline" size="sm" />}
        className="w-full justify-between"
        aria-label={gt`${{ label: field.title }}, ${{ value: label }}`}
      >
        <span className="truncate">{label}</span>
        <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
      </ComboboxTrigger>
      <ComboboxPopup align="start" className="w-72 overflow-hidden">
        <ComboboxSearchInput
          placeholder={gt`Search`}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <ComboboxEmpty>
          <T>No matches</T>
        </ComboboxEmpty>
        {/* A zone's time is worked out only for the rows on the screen. */}
        <VirtualizedComboboxList
          items={items}
          controller={combobox}
          estimatedItemSize={44}
          searchQuery={query}
          extraData={{ choices, now }}
          renderItem={(zone, index) => {
            const choice = choices[index];
            if (choice === undefined) return null;
            return (
              <>
                {choice.heading === null ? null : (
                  <div
                    role="presentation"
                    className="px-2 pt-3 pb-1 text-xs font-medium text-muted-foreground"
                  >
                    {choice.heading}
                  </div>
                )}
                <ComboboxItem
                  index={index}
                  aria-posinset={index + 1}
                  aria-setsize={items.length}
                  value={zone}
                >
                  <span className="block min-w-0">
                    <span className="block break-words">{zoneName(zone)}</span>
                    <span className="block text-xs text-muted-foreground">
                      {[zoneTime(zone, now), ...choice.whose]
                        .filter((text) => text !== "")
                        .join(" · ")}
                    </span>
                  </span>
                </ComboboxItem>
              </>
            );
          }}
        />
      </ComboboxPopup>
    </Combobox>
  );
}

/** One time of day, or several with a row each. */
export function PickedTimes({
  field,
  value,
  disabled,
  onChange,
  several,
}: PickedProps & { readonly several: boolean }) {
  const gt = useGT();
  /** What a time field shows while it is typed in: half a time is no value yet. */
  const [typed, setTyped] = useState<{ readonly at: number; readonly text: string } | null>(null);
  const words = several ? wordsIn(value) : [typeof value === "string" ? value.trim() : ""];
  const added = nextTime(words);
  const rows = words.map((word, at) => {
    const time = word === "" ? gt`None` : timeText(word);
    const saved = clockTime(word);
    /** A time typed here that another row has: it isn't taken. */
    const twice = typed?.at === at && hasWord(words, typed.text, at) ? typed.text : null;
    return (
      // By its place: a row keeps its field while its time changes.
      // oxlint-disable-next-line react/no-array-index-key -- a time is no key, as it changes while it is typed.
      <div key={at} className="space-y-1">
        <div className="flex items-center gap-2">
          <Input
            type="time"
            size="sm"
            value={typed?.at === at ? typed.text : (saved ?? "")}
            disabled={disabled}
            aria-label={several ? gt`${{ label: field.title }}, ${{ value: time }}` : field.title}
            onBlur={() => setTyped(null)}
            onChange={(event) => {
              const next = event.target.value;
              setTyped({ at, text: next });
              if (next === "" || next === saved || hasWord(words, next, at)) return;
              onChange(withWord(words, next, at));
            }}
          />
          {several && (words.length > 1 || field.optional) ? (
            <Button
              variant="ghost"
              size="icon-xs"
              disabled={disabled}
              aria-label={gt`Remove ${{ time }}`}
              onClick={() => {
                setTyped(null);
                onChange(withoutWord(words, at));
              }}
            >
              <Trash2Icon />
            </Button>
          ) : null}
        </div>
        {saved === null && word !== "" ? (
          <p className="text-xs text-warning-foreground">{gt`Set to ${{ word }}, which isn't a time.`}</p>
        ) : null}
        {twice !== null ? (
          <p className="text-xs text-destructive-foreground" role="alert">
            {gt`${{ time: timeText(twice) }} is on the list already.`}
          </p>
        ) : null}
      </div>
    );
  });
  return (
    <div className="space-y-2">
      {rows}
      {!several || added === null ? null : (
        <Button
          variant="outline"
          size="sm"
          disabled={disabled}
          onClick={() => onChange(withWord(words, added))}
        >
          <PlusIcon />
          <T>Add a time</T>
        </Button>
      )}
    </div>
  );
}

/** Sites, a row each. Only a new one's name is typed. */
export function PickedSites({ field, value, disabled, onChange }: PickedProps) {
  const gt = useGT();
  const m = useMessages();
  const [typed, setTyped] = useState("");
  /** Whether what is typed was refused. Why follows from the list as it is now. */
  const [refused, setRefused] = useState(false);
  const words = wordsIn(value);
  const problem = refused ? siteProblem(field, words, typed, m) : null;
  return (
    <div className="space-y-2">
      {words.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>None</T>
        </p>
      ) : (
        <ul className="space-y-1">
          {words.map((site, at) => (
            // oxlint-disable-next-line react/no-array-index-key -- a stored list can name a site twice.
            <li key={`${at}/${site}`} className="flex items-center gap-2">
              <span className="min-w-0 flex-1 text-sm break-words">{site}</span>
              <Button
                variant="ghost"
                size="icon-xs"
                disabled={disabled || (words.length === 1 && !field.optional)}
                aria-label={gt`Remove ${{ site }}`}
                onClick={() => onChange(withoutWord(words, at))}
              >
                <Trash2Icon />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (typed.trim() === "") return;
          if (siteProblem(field, words, typed, m) !== null) return setRefused(true);
          onChange(withWord(words, siteName(typed)));
          setTyped("");
          setRefused(false);
        }}
      >
        <Input
          size="sm"
          value={typed}
          disabled={disabled}
          placeholder="docs.example.com"
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          aria-label={gt`Add to ${{ list: field.title }}`}
          aria-invalid={problem !== null}
          onChange={(event) => {
            setTyped(event.target.value);
            setRefused(false);
          }}
        />
        <Button type="submit" variant="outline" size="sm" disabled={disabled}>
          <PlusIcon />
          <T>Add a site</T>
        </Button>
      </form>
      {problem === null ? null : (
        <p className="text-xs text-destructive-foreground" role="alert">
          {problem}
        </p>
      )}
    </div>
  );
}
