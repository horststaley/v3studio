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
  takesSitesUnder,
  timeText,
  typedNumber,
  withoutWord,
  withWord,
  wordsIn,
  zoneName,
} from "@t3tools/client-runtime/workflow-settings-picks";
import type { WorkflowSettingsField } from "@t3tools/contracts/workflowSettings";
import { T, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import * as Dialog from "../../../components/ui/Dialog";
import { TimeOfDayPicker } from "../../../components/TimeOfDayPicker";
import { FormField, PickerRow, SelectRow } from "../../settings/components/SettingsRows";
import { AddRow } from "../setup/AddRow";

interface PickedProps {
  readonly field: WorkflowSettingsField;
  readonly value: Json | undefined;
  readonly disabled: boolean;
  readonly onChange: (value: Json | undefined) => void;
}

const NONE = "t3:none";
const CUSTOM = "t3:custom";

function Title(props: { readonly children: string }) {
  return (
    <Text textRole="body" className="px-4 pt-3 pb-1 text-foreground">
      {props.children}
    </Text>
  );
}

/** One of several times or sites, with its own way out of the list. */
function WordRow(props: {
  readonly children: ReactNode;
  /** What VoiceOver says of the button; none where the value has to stay. */
  readonly remove: string | null;
  readonly onRemove: () => void;
}) {
  return (
    <View className="min-h-14 flex-row items-center">
      <View className="min-w-0 flex-1">{props.children}</View>
      {props.remove === null ? null : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={props.remove}
          onPress={props.onRemove}
          className="size-11 items-center justify-center active:opacity-70"
        >
          <SymbolView
            name="trash"
            size={16}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
          />
        </Pressable>
      )}
    </View>
  );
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
  /** A number being typed, and the one set before: it stays until what is typed can be taken. */
  const [typed, setTyped] = useState<{
    readonly text: string;
    readonly before: Json | undefined;
  } | null>(null);
  const saved = typeof value === "number" ? value : null;
  const limits = limitsText(field, m);
  const none = field.empty ?? gt`None`;
  return (
    <>
      <SelectRow
        label={field.title}
        value={saved === null ? none : numberText(saved, takes, m)}
        // With how long that is, it is cut short beside a long title on a narrow screen.
        valueLines={2}
        actions={
          disabled
            ? []
            : [
                ...(field.optional ? [{ id: NONE, title: none }] : []),
                ...numbersFor(field, value).map((number) => ({
                  id: String(number),
                  title: numberText(number, takes, m),
                  state: number === saved ? ("on" as const) : undefined,
                })),
                { id: CUSTOM, title: gt`Custom…` },
              ]
        }
        onSelect={(id) => {
          setTyped(id === CUSTOM ? { text: "", before: value } : null);
          if (id !== CUSTOM) onChange(id === NONE ? undefined : Number(id));
        }}
      />
      {typed === null ? null : (
        <>
          <FormField
            label={gt`Custom number`}
            value={typed.text}
            placeholder={typeof typed.before === "number" ? String(typed.before) : ""}
            // Only "numeric" has a minus sign.
            keyboardType={(field.min ?? 0) < 0 ? "numeric" : "number-pad"}
            disabled={disabled}
            borderTop
            onChange={(text) => {
              setTyped({ ...typed, text });
              onChange(typedNumber(field, text) ?? typed.before);
            }}
          />
          {limits === null ? null : (
            <Text
              accessibilityLiveRegion="polite"
              className={
                typed.text === "" || typedNumber(field, typed.text) !== null
                  ? "px-4 pb-2 text-sm text-foreground-muted"
                  : "px-4 pb-2 text-sm text-danger-foreground"
              }
            >
              {limits}
            </Text>
          )}
        </>
      )}
    </>
  );
}

/** The time zone in use; the list of them is a screen of its own. */
export function PickedZone({
  field,
  value,
  disabled,
  onOpen,
}: Omit<PickedProps, "onChange"> & { readonly onOpen: () => void }) {
  const gt = useGT();
  return (
    <PickerRow
      label={field.title}
      value={typeof value === "string" && value.trim() !== "" ? zoneName(value) : gt`None`}
      disabled={disabled}
      onPress={onOpen}
    />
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
  const [open, setOpen] = useState<number | null>(null);
  /** A time picked in row `at` that another row has: it isn't taken. Android's picker is closed by then. */
  const [twice, setTwice] = useState<{ readonly at: number; readonly time: string } | null>(null);
  const words = several ? wordsIn(value) : [typeof value === "string" ? value.trim() : ""];
  const added = nextTime(words);
  const toggle = (at: number | null) => {
    setTwice(null);
    setOpen((current) => (current === at ? null : at));
  };
  const rows = words.map((word, at) => {
    const time = word === "" ? gt`None` : timeText(word);
    const row = (
      <PickerRow
        label={several ? time : field.title}
        value={several ? "" : time}
        accessibilityLabel={gt`${{ label: field.title }}, ${{ value: time }}`}
        disabled={disabled}
        onPress={() => toggle(at)}
      />
    );
    return (
      // By its place: a row keeps its open picker while its time changes.
      // oxlint-disable-next-line react/no-array-index-key -- a time is no key, as it changes while it is picked.
      <View key={at}>
        {several ? (
          <WordRow
            remove={
              disabled || (words.length === 1 && !field.optional) ? null : gt`Remove ${{ time }}`
            }
            onRemove={() => {
              toggle(null);
              onChange(withoutWord(words, at));
            }}
          >
            {row}
          </WordRow>
        ) : (
          row
        )}
        {open === at && !disabled ? (
          <TimeOfDayPicker
            value={clockTime(word) ?? "09:00"}
            onClose={() => setOpen(null)}
            onChange={(next) => {
              if (hasWord(words, next, at)) return setTwice({ at, time: next });
              setTwice(null);
              onChange(withWord(words, next, at));
            }}
          />
        ) : null}
        {twice?.at === at ? (
          <Text
            accessibilityLiveRegion="polite"
            className="px-4 pb-2 text-sm text-danger-foreground"
          >
            {gt`${{ time: timeText(twice.time) }} is on the list already.`}
          </Text>
        ) : null}
      </View>
    );
  });
  if (!several) return rows;
  return (
    <>
      <Title>{field.title}</Title>
      {rows}
      {disabled || added === null ? null : (
        <AddRow
          icon="plus"
          label={gt`Add a time`}
          onPress={() => {
            setTwice(null);
            setOpen(words.length);
            onChange(withWord(words, added));
          }}
        />
      )}
    </>
  );
}

/** Sites, a row each. Only a new one's name is typed. */
export function PickedSites({ field, value, disabled, onChange }: PickedProps) {
  const gt = useGT();
  const m = useMessages();
  const words = wordsIn(value);
  const add = gt`Add a site`;
  const ask = (initialValue: string) =>
    void Dialog.prompt({
      title: add,
      message: takesSitesUnder(field)
        ? gt`Its name alone, such as ${{ one: "docs.example.com" }}. For every site under it too, write ${{ all: "*.example.com" }}.`
        : gt`Its name alone, such as ${{ one: "docs.example.com" }}.`,
      initialValue,
      confirmText: gt({ context: "add a site to a list" })`Add`,
      onConfirm: (typed) => {
        if (typed.trim() === "") return;
        const problem = siteProblem(field, words, typed, m);
        if (problem === null) return onChange(withWord(words, siteName(typed)));
        Dialog.alert(gt`This site can't be added`, problem, [
          { text: gt`OK`, onPress: () => ask(typed) },
        ]);
      },
    });
  return (
    <>
      <Title>{field.title}</Title>
      {words.length === 0 ? (
        <Text className="px-4 pb-2 text-sm text-foreground-muted">
          <T>None</T>
        </Text>
      ) : null}
      {words.map((site, at) => (
        <WordRow
          // oxlint-disable-next-line react/no-array-index-key -- a stored list can name a site twice.
          key={`${at}/${site}`}
          remove={
            disabled || (words.length === 1 && !field.optional) ? null : gt`Remove ${{ site }}`
          }
          onRemove={() => onChange(withoutWord(words, at))}
        >
          <Text textRole="body" className="px-4 py-3 text-foreground">
            {site}
          </Text>
        </WordRow>
      ))}
      {disabled ? null : (
        <AddRow
          icon="plus"
          label={add}
          accessibilityLabel={gt`${{ label: add }}, ${{ value: field.title }}`}
          onPress={() => ask("")}
        />
      )}
    </>
  );
}
