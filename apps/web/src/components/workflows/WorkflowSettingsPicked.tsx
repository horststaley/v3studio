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
  ComboboxList,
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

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
        <SelectTrigger size="sm" aria-label={field.title}>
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
            aria-label={gt`Custom number`}
            // Emptied to type another, it keeps the last one.
            onValueChange={(next) => {
              if (next !== null) onChange(Math.round(next));
            }}
          >
            <NumberFieldGroup>
              <NumberFieldDecrement />
              <NumberFieldInput />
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
  const [query, setQuery] = useState("");
  const [now, setNow] = useState(0);
  const used = typeof value === "string" ? value.trim() : "";
  const device = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  const choices = open ? zoneChoices(field, value, device, query, m) : [];
  const byZone = new Map(choices.map((choice) => [choice.zone, choice]));
  const items = choices.map(({ zone }) => zone);
  const label = used === "" ? gt`None` : zoneName(used);
  return (
    <Combobox
      items={items}
      filteredItems={items}
      value={used}
      inputValue={query}
      onInputValueChange={setQuery}
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setQuery("");
        setNow(Date.now());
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
      <ComboboxPopup align="start" className="w-72">
        <ComboboxSearchInput placeholder={gt`Search`} />
        <ComboboxEmpty>
          <T>No matches</T>
        </ComboboxEmpty>
        <ComboboxList>
          {(zone: string) => {
            const choice = byZone.get(zone);
            if (choice === undefined) return null;
            return (
              <div key={zone} role="presentation">
                {choice.heading === null ? null : (
                  <div
                    role="presentation"
                    className="px-2 pt-3 pb-1 text-xs font-medium text-muted-foreground"
                  >
                    {choice.heading}
                  </div>
                )}
                <ComboboxItem value={zone}>
                  <span className="block min-w-0">
                    <span className="block break-words">{zoneName(zone)}</span>
                    <span className="block text-xs text-muted-foreground">
                      {[zoneTime(zone, now), ...choice.whose]
                        .filter((text) => text !== "")
                        .join(" · ")}
                    </span>
                  </span>
                </ComboboxItem>
              </div>
            );
          }}
        </ComboboxList>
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
  /** A time given that another row has: it isn't taken. */
  const [twice, setTwice] = useState<{ readonly at: number; readonly time: string } | null>(null);
  const words = several ? wordsIn(value) : [typeof value === "string" ? value.trim() : ""];
  const added = nextTime(words);
  const rows = words.map((word, at) => {
    const time = word === "" ? gt`None` : timeText(word);
    const saved = clockTime(word);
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
              setTwice(null);
              if (next === "" || next === saved) return;
              if (hasWord(words, next, at)) return setTwice({ at, time: next });
              onChange(withWord(words, next, at));
            }}
          />
          {several ? (
            <Button
              variant="ghost"
              size="icon-xs"
              disabled={disabled || (words.length === 1 && !field.optional)}
              aria-label={gt`Remove ${{ time }}`}
              onClick={() => {
                setTyped(null);
                setTwice(null);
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
        {twice?.at === at ? (
          <p className="text-xs text-destructive-foreground" role="alert">
            {gt`${{ time: timeText(twice.time) }} is on the list already.`}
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
          onClick={() => {
            setTwice(null);
            onChange(withWord(words, added));
          }}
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
  const [problem, setProblem] = useState<string | null>(null);
  const words = wordsIn(value);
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
          const wrong = siteProblem(field, words, typed, m);
          setProblem(wrong);
          if (wrong !== null) return;
          onChange(withWord(words, siteName(typed)));
          setTyped("");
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
            setProblem(null);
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
