import { describe, expect, it } from "vite-plus/test";

import { StoredLoginPages } from "./StoredLoginPages.ts";

const opener = {};
const popup = {};
const ran = async () => undefined;
const never = () => false;

const signedIn = () => {
  const pages = new StoredLoginPages();
  pages.loaded(opener, "sign-in");
  pages.close(opener, []);
  return pages;
};

describe("pages a stored login may go into", () => {
  it("are those no script ran in, until another document loads", async () => {
    const pages = new StoredLoginPages();
    expect(pages.isScripted(opener), "a page it hasn't heard of").toBe(true);
    pages.loaded(opener, "one");
    expect(pages.isScripted(opener)).toBe(false);
    await pages.script(ran, never);
    expect(pages.isScripted(opener)).toBe(true);
    pages.loaded(opener, "two");
    expect(pages.isScripted(opener)).toBe(false);
    // Back to the first one, as a page kept by the browser.
    pages.loaded(opener, "one");
    expect(pages.isScripted(opener)).toBe(true);
  });

  it("are none a script in another tab of the same page can reach", async () => {
    const pages = new StoredLoginPages();
    pages.loaded(opener, "one");
    pages.loaded(popup, "popup");
    await pages.script(ran, never);
    expect(pages.isScripted(popup)).toBe(true);
    // The opener's script is still there and could reach the popup's next page.
    pages.loaded(popup, "popup-2");
    expect(pages.isScripted(popup)).toBe(true);
    pages.closed(opener);
    pages.loaded(popup, "popup-3");
    expect(pages.isScripted(popup)).toBe(false);
  });

  it("are no first page of a popup that a script may have opened and changed", async () => {
    const pages = new StoredLoginPages();
    pages.loaded(opener, "one");
    await pages.script(ran, never);
    pages.loaded(opener, "two");
    pages.loaded(popup, "popup");
    expect(pages.isScripted(popup)).toBe(true);
    expect(pages.isScripted(opener)).toBe(false);
  });

  it("are not the page a script ran in before the browser told of it, nor any once one ran out of time", async () => {
    const pages = new StoredLoginPages();
    pages.loaded(opener, "one");
    await pages.script(async () => pages.loaded(opener, "two"), never);
    expect(pages.isScripted(opener)).toBe(true);
    await expect(
      pages.script(
        () => Promise.reject(new Error("late")),
        () => true,
      ),
    ).rejects.toThrow("late");
    pages.loaded(opener, "three");
    expect(pages.isScripted(opener)).toBe(true);
  });
});

describe("a page with a stored login", () => {
  it("refuses scripts, there and from a tab that can reach it, and says when they work again", () => {
    const pages = signedIn();
    pages.loaded(popup, "popup");
    for (const tab of [opener, popup])
      expect(pages.refusal(tab, "evaluate", { expression: "1" })).toMatch(
        /typed a stored login.*preview_navigate/,
      );
    pages.loaded(opener, "next");
    for (const tab of [opener, popup])
      expect(pages.refusal(tab, "evaluate", { expression: "1" })).toBeNull();
  });

  it.each([
    ["drag", { source: "aria-ref=a", target: "aria-ref=b" }],
    ["recordingStart", {}],
    ["press", { key: "c", modifiers: ["Control"] }],
    ["press", { key: "Control+C" }],
    ["press", { key: "ControlOrMeta+a" }],
    ["press", { key: "Insert", modifiers: ["Meta"] }],
    ["press", { key: "Delete", modifiers: ["Shift"] }],
    ["press", { key: "Shift+Insert" }],
    ["press", { key: "ShiftLeft+NumpadDecimal" }],
    ["press", { key: "ContextMenu" }],
    ["click", { locator: "aria-ref=t3-1-e2", button: "right" }],
    ["click", { x: 1, y: 2, button: "right" }],
    ["click", { locator: "input[value^=a]" }],
    ["type", { selector: "input[value^=a]", text: "x" }],
    ["waitFor", { locator: "input[value^=a]" }],
    ["waitFor", { text: "Wint" }],
    ["waitFor", { urlIncludes: "/", text: "" }],
    ["scroll", { locator: "aria-ref=e1 >> css=input[value^=a]", deltaY: 1 }],
  ] as const)("refuses %s with %j", (operation, input) => {
    const pages = signedIn();
    expect(pages.refusal(opener, operation, input)).toContain("Everything works again");
    pages.loaded(opener, "next");
    expect(pages.refusal(opener, operation, input)).toBeNull();
  });

  it.each([
    ["press", { key: "Enter" }],
    ["press", { key: "Delete" }],
    ["press", { key: "+" }],
    ["press", { key: "Tab", modifiers: ["Shift"] }],
    ["press", { key: "Shift+Tab" }],
    ["click", { locator: "aria-ref=t3-1-e2" }],
    ["click", { locator: "aria-ref=t3-1-e2", button: "middle" }],
    ["click", { x: 1, y: 2 }],
    ["type", { locator: "aria-ref=t3-1-e2", text: "x" }],
    ["waitFor", { urlIncludes: "/orders" }],
    ["navigate", { url: "https://shop.example" }],
    ["snapshot", {}],
    ["snapshot", undefined],
  ] as const)("still takes %s with %j", (operation, input) => {
    expect(signedIn().refusal(opener, operation, input)).toBeNull();
  });

  it("has a tab wait that it can write into, until it is closed or gone", () => {
    for (const goes of [
      (pages: StoredLoginPages) => pages.closed(opener),
      (pages: StoredLoginPages) => pages.loaded(opener, "next"),
    ]) {
      const pages = signedIn();
      pages.close(opener, ["secret"]);
      pages.loaded(popup, "popup");
      for (const operation of ["snapshot", "waitFor", "press", "click", "recordingStart"] as const)
        expect(pages.refusal(popup, operation, {}), operation).toContain("has to wait");
      expect(pages.refusal(popup, "navigate", { url: "https://shop.example" })).toBeNull();
      expect([pages.typedInto(opener), pages.typedInto(popup)]).toEqual([["secret"], []]);
      goes(pages);
      expect(pages.refusal(popup, "snapshot", {})).toBeNull();
      expect(pages.typedInto(opener)).toEqual([]);
    }
  });

  it("gets no login while an agent still does something in one of the tabs", async () => {
    const pages = new StoredLoginPages();
    const { promise, resolve } = Promise.withResolvers<string>();
    const acts = [pages.act(async () => "done"), pages.act(() => promise)];
    await acts[0];
    expect(pages.busy).toBe(true);
    resolve("seen");
    expect(await acts[1]).toBe("seen");
    expect(pages.busy).toBe(false);
    await expect(pages.act(() => Promise.reject(new Error("failed")))).rejects.toThrow("failed");
    expect(pages.busy).toBe(false);
  });

  it("is an ordinary one again when nothing was typed", () => {
    const pages = new StoredLoginPages();
    pages.loaded(opener, "one");
    pages.close(opener, []).undo();
    expect(pages.holdsLogin(opener)).toBe(false);
    pages.close(opener, []);
    // An earlier login is still there.
    pages.close(opener, []).undo();
    expect(pages.holdsLogin(opener)).toBe(true);
  });
});

describe("what a page says", () => {
  it("has a typed login hidden, however it writes it, on every later page too", () => {
    const pages = new StoredLoginPages();
    pages.loaded(opener, "sign-in");
    expect(pages.hide("a b&c")).toBe("a b&c");
    pages.close(opener, ["a b&c"]);
    pages.loaded(opener, "next");
    for (const written of ["a b&c", "a%20b%26c", "a+b%26c"]) {
      expect(pages.hide(`${written}!`)).toBe("••••••••!");
    }
    pages.close(opener, ["424242"]);
    expect(pages.hide("a b&c 424242 4242")).toBe("•••••••• •••••••• 4242");
    // A title has its spaces joined.
    pages.close(opener, [" two  words ", "  "]);
    expect(pages.hide("Typed two words")).toBe("Typed ••••••••");
  });

  it("has it hidden however a browser encodes it", () => {
    const pages = new StoredLoginPages();
    pages.loaded(opener, "sign-in");
    pages.close(opener, ["p\\s w%ö😀", "a.c"]);
    for (const written of [
      "p\\s%20w%%C3%B6%F0%9F%98%80",
      "p/s%20w%25%c3%b6%f0%9f%98%80",
      "p%5Cs+w%25%C3%B6%F0%9F%98%80",
    ]) {
      expect(pages.hide(`/x?p=${written}&y`)).toBe("/x?p=••••••••&y");
    }
    expect(pages.hide("abc a.cd a.c a%2Ec")).toBe("abc a.cd •••••••• ••••••••");
  });

  it("has all of it hidden when another one is a part of it", () => {
    for (const secrets of [
      ["p@ss w", "p@ss word"],
      ["p@ss word", "p@ss w"],
    ]) {
      const pages = new StoredLoginPages();
      pages.loaded(opener, "sign-in");
      pages.close(opener, secrets);
      expect(pages.hide("p@ss word p%40ss%20word p@ss%20word p@ss%20wall")).toBe(
        "•••••••• •••••••• •••••••• ••••••••all",
      );
    }
    const pages = new StoredLoginPages();
    pages.loaded(opener, "sign-in");
    pages.close(opener, ["abcd", "cdef"]);
    expect(pages.hide("abcdef abcdabcd")).toBe("•••••••• ••••••••••••••••");
  });

  it("leaves out a console line that may be shortened, once a login was typed", () => {
    const pages = new StoredLoginPages();
    pages.loaded(opener, "sign-in");
    expect(pages.hideLine("Loading…")).toBe("Loading…");
    pages.close(opener, ["secret"]);
    for (const line of ["{v: aasec…tbb}", 'Unexpected token "sec"... is not valid JSON']) {
      expect(pages.hideLine(line)).toMatch(/^\(Left out: /);
    }
    expect(pages.hideLine("sent secret")).toBe("sent ••••••••");
  });

  it("takes the longest password the store keeps", () => {
    const pages = new StoredLoginPages();
    pages.loaded(opener, "sign-in");
    const long = "\\😀 %".repeat(1024);
    pages.close(opener, [long]);
    expect(pages.hide(`x${encodeURI(long)}x ${long}`)).toBe("x••••••••x ••••••••");
  });

  it("stays hidden for a tab that gets the login while another one's page takes none", () => {
    const pages = new StoredLoginPages();
    pages.loaded(opener, "no-field");
    pages.loaded(popup, "sign-in");
    const none = pages.close(opener, ["secret"]);
    pages.close(popup, ["secret"]);
    none.undo();
    expect([pages.holdsLogin(opener), pages.holdsLogin(popup)]).toEqual([false, true]);
    expect(pages.hideLine("sent secret")).toBe("sent ••••••••");
  });

  it("is hidden at the very start, also one that looks like a dot", () => {
    const pages = new StoredLoginPages();
    pages.loaded(opener, "sign-in");
    pages.close(opener, ["•"]);
    for (let time = 0; time < 2; time++)
      expect(pages.hide("• and •")).toBe("•••••••• and ••••••••");
  });
});
