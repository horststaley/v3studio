import type { WorkflowSettingsField } from "@t3tools/contracts/workflowSettings";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { takesOf, valueText } from "./workflowSettings.ts";
import {
  clockTime,
  hasWord,
  helpOf,
  limitsText,
  nextTime,
  numbersFor,
  numberText,
  pickOf,
  siteName,
  siteProblem,
  takesSitesUnder,
  timeText,
  typedNumber,
  withoutWord,
  withWord,
  wordsIn,
  zoneChoices,
  zoneTime,
} from "./workflowSettingsPicks.ts";

const field = (
  kind: WorkflowSettingsField["kind"],
  more: Partial<WorkflowSettingsField> = {},
): WorkflowSettingsField => ({
  key: "a",
  kind,
  title: "A",
  optional: false,
  confirm: false,
  ...more,
});
const ZONES = ["America/Los_Angeles", "America/New_York", "Asia/Kolkata", "Europe/Paris", "UTC"];
/** The device's words for a time, whatever its language is where the tests run. */
const shown = (hour: number, minute: number) =>
  new Intl.DateTimeFormat([], { hour: "numeric", minute: "2-digit", timeZone: "UTC" }).format(
    Date.UTC(2000, 0, 1, hour, minute),
  );

describe("how a field is picked", () => {
  it("is as the server says, and a text field for what this app doesn't know", () => {
    expect(pickOf(field("text", { pick: "times" }))).toBe("times");
    expect(pickOf(field("text", { pick: "zone", zones: ZONES }))).toBe("zone");
    expect(pickOf(field("text"))).toBeNull();
    expect(pickOf(field("text", { pick: "colour" }))).toBeNull();
    // A list with nothing in it would leave no way to set a zone.
    expect(pickOf(field("text", { pick: "zone" }))).toBeNull();
    expect(pickOf(field("text", { pick: "zone", zones: [] }))).toBeNull();
  });

  it("says how to type a value only where it is typed", () => {
    const words = { help: "Put a space between them.", pickHelp: "More than one a day." };
    expect(helpOf(field("text", { ...words, pick: "times" }))).toBe(words.pickHelp);
    expect(helpOf(field("number", { ...words, picks: [1] }))).toBe(words.pickHelp);
    expect(helpOf(field("text", { ...words, pick: "colour" }))).toBe(words.help);
    expect(helpOf(field("text", { help: words.help, pick: "times" }))).toBe(words.help);
  });
});

describe("several times or sites in one text", () => {
  it("keeps the others as they are written when one changes", () => {
    const words = wordsIn(" 8:30,  18:00 soon ");
    expect(words).toEqual(["8:30", "18:00", "soon"]);
    expect(withWord(words, "19:15", 1)).toBe("8:30 19:15 soon");
    expect(withWord(words, "07:00")).toBe("8:30 18:00 soon 07:00");
    expect(withoutWord(words, 2)).toBe("8:30 18:00");
  });

  it("is unset once the last is removed", () => {
    expect(withoutWord(["08:30"], 0)).toBeUndefined();
    expect(wordsIn(undefined)).toEqual([]);
    expect(withWord([], "08:30")).toBe("08:30");
  });

  it("knows one that is there already, however it is written", () => {
    expect(hasWord(["8:30", "18:00"], "08:30")).toBe(true);
    expect(hasWord(["8:30", "18:00"], "08:30", 0)).toBe(false);
    expect(hasWord(["Docs.example.com"], "docs.example.com")).toBe(true);
  });

  it("offers a new time that isn't on the list, until every minute is", () => {
    expect(nextTime([])).toBe("18:00");
    expect(nextTime(["18:00", "12:00"])).toBe("08:00");
    const hours = Array.from({ length: 24 }, (_, hour) => `${hour}:00`);
    expect(nextTime(hours)).toBe("00:01");
    const all = hours.flatMap((hour) =>
      Array.from({ length: 60 }, (_, at) => hour.replace("00", String(at).padStart(2, "0"))),
    );
    expect(nextTime(all)).toBeNull();
  });
});

describe("a time of day", () => {
  it("is shown as the device shows times, and a word that is none as it is written", () => {
    expect(timeText("08:30")).toBe(shown(8, 30));
    expect(timeText("8:30")).toBe(shown(8, 30));
    expect(timeText("soon")).toBe("soon");
    expect(clockTime("24:00")).toBeNull();
    expect(valueText(field("text", { pick: "times" }), "08:30 soon")).toBe(`${shown(8, 30)}, soon`);
    expect(valueText(field("text", { pick: "time" }), "18:00")).toBe(shown(18, 0));
    expect(valueText(field("text"), "08:30 18:00")).toBe("08:30 18:00");
  });
});

describe("a site", () => {
  const sites = field("text", { pick: "sites", pattern: "^(?:\\*\\.)?(?:[a-z0-9-]+\\.)+[a-z]+$" });
  const problem = (typed: string, words: ReadonlyArray<string> = [], of = sites) =>
    siteProblem(of, words, typed, mSource);

  it("is refused at once with why, or added as it is stored", () => {
    expect(problem("docs.example.com")).toBeNull();
    expect(problem(" *.Example.com ")).toBeNull();
    expect(siteName(" *.Example.com ")).toBe("*.example.com");
    expect(problem("https://docs.example.com/a")).toContain("without https://");
    expect(problem("docs.example.com api.example.com")).toContain("name alone");
    expect(problem("Docs.example.com", ["docs.example.com"])).toBe(
      "docs.example.com is on the list already.",
    );
    expect(problem("https://docs.example.com/a")).toContain("*.example.com");
    // Without a pattern the server alone says, as it saves.
    expect(problem("localhost", [], field("text", { pick: "sites" }))).toBeNull();
  });

  it("is told apart from a name the list never takes, and no example is one it refuses", () => {
    const whole = field("text", {
      pick: "sites",
      pattern: "^(?!github\\.com$)(?:[a-z0-9-]+\\.)+[a-z]+$",
    });
    expect([takesSitesUnder(sites), takesSitesUnder(whole)]).toEqual([true, false]);
    expect(problem("docs.example.com", [], whole)).toBeNull();
    expect(problem("GitHub.com", [], whole)).toBe("github.com can't be on this list.");
    expect(problem("localhost")).toBe("localhost can't be on this list.");
    // A name cut short gets the example of a whole one.
    expect(problem("docs")).toContain("such as docs.example.com");
    for (const typed of ["*.example.com", "https://github.com/a"]) {
      expect(problem(typed, [], whole)).toBe(
        "Write the site's name alone, such as docs.example.com, without https:// and without a page.",
      );
    }
  });
});

describe("a number with common values", () => {
  const looks = field("number", { picks: [15, 30, 60], min: 1, max: 1000 });

  it("offers the saved one among them, whether or not it is common", () => {
    expect(numbersFor(looks, 30)).toEqual([15, 30, 60]);
    expect(numbersFor(looks, 45)).toEqual([15, 30, 45, 60]);
    expect(numbersFor(looks, undefined)).toEqual([15, 30, 60]);
  });

  it("says how long that many of the span beside it take", () => {
    const text = (value: number, takes: unknown) => numberText(value, takes, mSource);
    expect(text(60, "2 minutes")).toBe("60, about 2 hours");
    expect(text(30, "2 minutes")).toBe("30, about 1 hour");
    expect(text(15, "2 minutes")).toBe("15, about 30 minutes");
    expect(text(45, "2 minutes")).toBe("45, about 90 minutes");
    expect(text(1, "500 millis")).toBe("1, about 1 second");
    expect(text(240, "6 minutes")).toBe("240, about 1 day");
    expect(text(60, undefined)).toBe("60");
    expect(text(60, "soon")).toBe("60");
  });

  it("takes the span that is set, or else its default", () => {
    const wait = { ...field("span", { default: "2 minutes" }), key: "wait" };
    const of = field("number", { takes: "wait" });
    expect(takesOf(of, [wait, of], { wait: "5 minutes" })).toBe("5 minutes");
    expect(takesOf(of, [wait, of], {})).toBe("2 minutes");
    expect(takesOf(looks, [wait], { wait: "5 minutes" })).toBeUndefined();
  });

  it("says what a typed one may be", () => {
    expect(limitsText(looks, mSource)).toBe("A whole number from 1 to 1000");
    expect(limitsText(field("number", { min: 1 }), mSource)).toBeNull();
    const taken = ["1", " 90 ", "1000"];
    expect(taken.map((typed) => typedNumber(looks, typed))).toEqual([1, 90, 1000]);
    for (const typed of ["", "0", "1001", "-5", "2.5", "1e2", "9".repeat(400)]) {
      expect([typed, typedNumber(looks, typed)]).toEqual([typed, null]);
    }
  });
});

describe("the time zones", () => {
  const zone = field("text", { pick: "zone", zones: ZONES, default: "Europe/Paris" });
  const list = (value: unknown, device: string | undefined, search = "") =>
    zoneChoices(zone, value, device, search, mSource).map(({ zone: name, whose, heading }) =>
      [heading, name, ...whose].filter((text) => text !== null).join(" | "),
    );

  it("start with the device's, the server's and the one in use, then go by region", () => {
    expect(list("Asia/Kolkata", "America/New_York")).toEqual([
      "America/New_York | This device",
      "Europe/Paris | The server",
      "Asia/Kolkata | In use now",
      "America | America/Los_Angeles",
      "Other | UTC",
    ]);
  });

  it("name a zone once, with all that it is", () => {
    expect(list("Europe/Paris", "Europe/Paris")[0]).toBe(
      "Europe/Paris | This device | The server | In use now",
    );
  });

  it("keep one in use that the list doesn't have", () => {
    expect(list("US/Pacific", undefined)).toContain("US/Pacific | In use now");
    expect(valueText(zone, "US/Pacific")).toBe("US/Pacific");
  });

  it("are found by any part of the name, with a space for its line", () => {
    expect(list(undefined, undefined, "los ang")).toEqual(["America | America/Los_Angeles"]);
    expect(list(undefined, undefined, "New_York")).toEqual(["America | America/New_York"]);
    expect(list(undefined, undefined, "atlantis")).toEqual([]);
  });

  it("are found by their region as it is shown, and by a name they had before", () => {
    const german = ((...said: Parameters<typeof mSource>) => {
      const text = mSource(...said);
      return text === "America" ? "Amerika" : text;
    }) as typeof mSource;
    const before = { ...zone, zonesBefore: { "Asia/Calcutta": "Asia/Kolkata" } };
    const found = (search: string) =>
      zoneChoices(before, undefined, undefined, search, german).map((choice) => choice.zone);
    expect(found("amerika")).toEqual(["America/Los_Angeles", "America/New_York"]);
    expect(found("calcutta")).toEqual(["Asia/Kolkata"]);
    expect(list(undefined, undefined, "calcutta")).toEqual([]);
  });

  it("say the time there, and nothing for a name the device doesn't know", () => {
    const now = Date.UTC(2026, 0, 15, 12, 0);
    expect(zoneTime("Asia/Kolkata", now)).toBe(shown(17, 30));
    expect(zoneTime("Mars/Olympus", now)).toBe("");
  });
});
