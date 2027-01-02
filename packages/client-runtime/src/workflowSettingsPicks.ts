// oxlint-disable effecttsgo/global-date -- clock labels drawn as a component renders, outside Effect.
// The settings that are picked though their value is a text or a number: a time zone, times of day,
// sites, and numbers with common values. What is stored stays the text it was: an edit changes the
// one word it is about and leaves the others as they are written.
import type {
  WorkflowSettingsField,
  WorkflowSettingsPick,
} from "@t3tools/contracts/workflowSettings";
import { msg, part, plural, type M } from "gt-i18n";

/** How this app lets a person pick `field`'s text; null for one that it shows as a text field. */
export const pickOf = (field: WorkflowSettingsField): WorkflowSettingsPick | null => {
  if (field.kind !== "text") return null;
  switch (field.pick) {
    case "zone":
      return field.zones === undefined || field.zones.length === 0 ? null : field.pick;
    case "time":
    case "times":
    case "sites":
      return field.pick;
    default:
      return null;
  }
};

/** What `field` is for. How to type it is left out where this app lets a person pick it. */
export const helpOf = (field: WorkflowSettingsField): string | undefined =>
  pickOf(field) !== null || field.picks !== undefined ? (field.pickHelp ?? field.help) : field.help;

/** The times or sites a text holds, each as it is written there. */
export const wordsIn = (value: unknown): ReadonlyArray<string> =>
  typeof value === "string" ? value.split(/[\s,]+/).filter((word) => word !== "") : [];

const TIME = /^(?:[01]?\d|2[0-3]):[0-5]\d$/;
/** A time of day as "08:30", or null for a word that is none. */
export const clockTime = (word: string): string | null =>
  TIME.test(word) ? word.padStart(5, "0") : null;

/** One word as the list tells it from the others: 8:30 is 08:30, and a site's name has no case. */
const wordKey = (word: string) => clockTime(word) ?? word.toLowerCase();

/** Whether `words` have `word` in another place than `at`. */
export const hasWord = (words: ReadonlyArray<string>, word: string, at?: number) =>
  words.some((other, place) => place !== at && wordKey(other) === wordKey(word));

/** `words` as the field stores them, with `word` in the place `at`, or after them all. */
export const withWord = (words: ReadonlyArray<string>, word: string, at = words.length): string =>
  [...words.slice(0, at), word, ...words.slice(at + 1)].join(" ");

/** `words` as the field stores them without the one at `at`; undefined once none is left. */
export const withoutWord = (words: ReadonlyArray<string>, at: number): string | undefined =>
  words.length <= 1 ? undefined : words.filter((_, place) => place !== at).join(" ");

/**
 * A stored time as the device shows times. It names no date or zone, so it is formatted in UTC,
 * where nothing can shift it. A word that is no time stays as it is written.
 */
export const timeText = (word: string): string => {
  const time = clockTime(word.trim());
  return time === null
    ? word
    : new Date(`2000-01-01T${time}:00Z`).toLocaleTimeString([], {
        hour: "numeric",
        minute: "2-digit",
        timeZone: "UTC",
      });
};

/** The time that "Add a time" starts from: one that the list doesn't have yet. */
export const nextTime = (words: ReadonlyArray<string>): string | null => {
  const two = (number: number) => String(number).padStart(2, "0");
  // Every whole hour, then every hour and a minute, and so on.
  const all = Array.from(
    { length: 1440 },
    (_, at) => `${two(at % 24)}:${two(Math.floor(at / 24))}`,
  );
  return ["18:00", "12:00", "08:00", ...all].find((time) => !hasWord(words, time)) ?? null;
};

/** A site as it is stored. */
export const siteName = (typed: string) => typed.trim().toLowerCase();

/** A site's name, or `*.` and a name, whether or not a field takes it. Of one word, only localhost. */
const SITE =
  /^(?:\*\.)?(?:localhost|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)$/;

/** Whether `field` takes a name with every site under it, such as `*.example.com`. */
export const takesSitesUnder = (field: WorkflowSettingsField): boolean =>
  field.pattern === undefined || new RegExp(field.pattern).test("*.example.com");

/** Why `typed` can't be added to `words`, or null. The server checks again as it saves. */
export const siteProblem = (
  field: WorkflowSettingsField,
  words: ReadonlyArray<string>,
  typed: string,
  resolve: M,
): string | null => {
  const site = siteName(typed);
  if (field.pattern !== undefined && !new RegExp(field.pattern).test(site)) {
    const under = takesSitesUnder(field);
    if (SITE.test(site) && (under || !site.startsWith("*."))) {
      return resolve(msg`${{ site }} can't be on this list.`);
    }
    return resolve(
      under
        ? msg`Write the site's name alone, such as ${{ one: "docs.example.com" }} or ${{ all: "*.example.com" }}, without https:// and without a page.`
        : msg`Write the site's name alone, such as ${{ one: "docs.example.com" }}, without https:// and without a page.`,
    );
  }
  return hasWord(words, site) ? resolve(msg`${{ site }} is on the list already.`) : null;
};

/** The numbers to pick from, the saved one among them. */
export const numbersFor = (field: WorkflowSettingsField, value: unknown): ReadonlyArray<number> =>
  [...new Set([...(field.picks ?? []), ...(typeof value === "number" ? [value] : [])])].sort(
    (a, b) => a - b,
  );

/** What a number may be, where the field limits it on both sides. */
export const limitsText = (field: WorkflowSettingsField, resolve: M): string | null =>
  field.min === undefined || field.max === undefined
    ? null
    : resolve(msg`A whole number from ${{ min: field.min }} to ${{ max: field.max }}`);

/** The number that `typed` is, or null where it is no whole number within the field's limits. */
export const typedNumber = (field: WorkflowSettingsField, typed: string): number | null => {
  const value = /^-?\d+$/.test(typed.trim()) ? Number(typed) : Number.NaN;
  return Number.isSafeInteger(value) &&
    value >= (field.min ?? -Infinity) &&
    value <= (field.max ?? Infinity)
    ? value
    : null;
};

const UNIT_MS = {
  millis: 1,
  second: 1000,
  minute: 60_000,
  hour: 3_600_000,
  day: 86_400_000,
  week: 604_800_000,
};
const spanMs = (span: unknown): number | null => {
  const match =
    typeof span === "string" ? /^(\d+) (millis|second|minute|hour|day|week)s?$/.exec(span) : null;
  return match === null ? null : Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS];
};

/** About how long `ms` is, in the largest unit whose whole number is near enough. */
const aboutText = (ms: number, resolve: M): string => {
  const near = (unit: number) => {
    const count = Math.round(ms / unit);
    return count > 0 && Math.abs(count * unit - ms) <= ms / 10 ? count : null;
  };
  const days = near(UNIT_MS.day);
  if (days !== null) {
    return resolve(
      msg`${plural({ days }, { one: part`about ${{ days }} day`, other: part`about ${{ days }} days` })}`,
    );
  }
  const hours = near(UNIT_MS.hour);
  if (hours !== null) {
    return resolve(
      msg`${plural({ hours }, { one: part`about ${{ hours }} hour`, other: part`about ${{ hours }} hours` })}`,
    );
  }
  const minutes = near(UNIT_MS.minute);
  if (minutes !== null) {
    return resolve(
      msg`${plural({ minutes }, { one: part`about ${{ minutes }} minute`, other: part`about ${{ minutes }} minutes` })}`,
    );
  }
  const seconds = Math.max(1, Math.round(ms / UNIT_MS.second));
  return resolve(
    msg`${plural({ seconds }, { one: part`about ${{ seconds }} second`, other: part`about ${{ seconds }} seconds` })}`,
  );
};

/** A number as its field says it: with how long that many of the span beside it (`takes`) take. */
export const numberText = (value: number, takes: unknown, resolve: M): string => {
  const ms = spanMs(takes);
  return ms === null || ms * value <= 0
    ? String(value)
    : resolve(msg`${{ value: String(value) }}, ${{ time: aboutText(ms * value, resolve) }}`);
};

/** A zone's name for reading: "America/Los Angeles". */
export const zoneName = (zone: string) => zone.trim().replaceAll("_", " ");

/** The time in `zone` at `now`, as the device shows times; empty for a name it doesn't know. */
export const zoneTime = (zone: string, now: number): string => {
  try {
    return new Date(now).toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
      timeZone: zone.trim(),
    });
  } catch {
    return "";
  }
};

/** A zone to pick. Those at the top say whose they are; the others stand under their region. */
export interface ZoneChoice {
  readonly zone: string;
  /** Said beside it: "This device", "The server", "In use now". */
  readonly whose: ReadonlyArray<string>;
  /** The heading over it, for the first of a region. */
  readonly heading: string | null;
}

const REGIONS: Readonly<Record<string, string>> = {
  Africa: msg("Africa"),
  America: msg("America"),
  Antarctica: msg("Antarctica"),
  Arctic: msg("Arctic"),
  Asia: msg("Asia"),
  Atlantic: msg("Atlantic"),
  Australia: msg("Australia"),
  Europe: msg("Europe"),
  Indian: msg("Indian Ocean"),
  Pacific: msg("Pacific"),
};

/**
 * The zones `search` finds by their name, one they had before or their region: the device's own,
 * the server's (the field's default) and the one in use, then the rest by region. The one in use is
 * there whatever the server's list has.
 */
export const zoneChoices = (
  field: WorkflowSettingsField,
  value: unknown,
  device: string | undefined,
  search: string,
  resolve: M,
): ReadonlyArray<ZoneChoice> => {
  const wanted = zoneName(search).toLowerCase();
  const top = new Map<string, string[]>();
  for (const [zone, whose] of [
    [device, resolve(msg("This device"))],
    [field.default, resolve(msg("The server"))],
    [value, resolve(msg({ context: "the time zone that is set now" })`In use now`)],
  ] as const) {
    if (typeof zone !== "string" || zone.trim() === "") continue;
    top.set(zone.trim(), [...(top.get(zone.trim()) ?? []), whose]);
  }
  const regionOf = (zone: string) => {
    const region = zone.includes("/") ? (zone.split("/")[0] ?? "") : "";
    const named = REGIONS[region];
    return named === undefined
      ? resolve(msg({ context: "time zones of no region, such as UTC" })`Other`)
      : resolve(named);
  };
  const has = (text: string) => text.toLowerCase().includes(wanted);
  const before = new Set(
    Object.entries(field.zonesBefore ?? {}).flatMap(([old, zone]) =>
      has(zoneName(old)) ? [zone] : [],
    ),
  );
  const found = (zone: string) => has(zoneName(zone)) || has(regionOf(zone)) || before.has(zone);
  let last: string | null = null;
  return [
    ...[...top]
      .filter(([zone]) => found(zone))
      .map(([zone, whose]) => ({ zone, whose, heading: null })),
    ...(field.zones ?? [])
      .filter((zone) => !top.has(zone) && found(zone))
      .map((zone) => {
        const region = regionOf(zone);
        const heading = region === last ? null : region;
        last = region;
        return { zone, whose: [], heading };
      }),
  ];
};
