import { describe, expect, it } from "vite-plus/test";

import { sameText } from "../lib/sameText.ts";

describe("whether a ticket reads as the owner saw it", () => {
  it.each([
    ["a list's mark", "Do:\n\n- one\n- two", "Do:\n\n* one\n* two"],
    ["a nested list's mark", "- one\n    - in it", "* one\n    + in it"],
    ["blank lines", "One.\n\nTwo.", "One.\nTwo.\n\n"],
    ["spaces at a line's end", "One.  \nTwo.", "One.\nTwo.\t"],
    ["line endings", "One.\r\nTwo.", "One.\nTwo."],
    ["a list after a code block", "```\nx\n```\n- one", "```\nx\n```\n* one"],
  ])("takes a difference only in %s", (_, seen, kept) => {
    expect(sameText(seen, kept)).toBe(true);
    expect(sameText(kept, seen)).toBe(true);
  });

  it.each([
    ["a word", "- Keep the cart", "- Keep the card"],
    ["an item more", "- one", "- one\n- two"],
    ["a box ticked", "- [ ] ask first", "- [x] ask first"],
    ["an item's depth", "- one\n- two", "- one\n  - two"],
    ["a number", "1. one", "2. one"],
    ["a minus for a list's mark", "-5 is refused", "*5 is refused"],
    ["spaces inside a line", "a b", "a  b"],
    ["a mark inside a line", "Keep a - b", "Keep a * b"],
    ["emphasis", "*all* of it", "-all* of it"],
    ["a line across the page", "- - -", "* - -"],
    ["a sign in a code block", "```diff\n- keep\n```", "```diff\n+ keep\n```"],
    ["a blank line in a code block", "```\na\n\nb\n```", "```\na\nb\n```"],
    ["a sign in indented code", "Run:\n\n    - keep", "Run:\n\n    + keep"],
    ["a sign after a shorter fence", "````\n```\n- a\n````", "````\n```\n+ a\n````"],
    ["a sign in a block never closed", "~~~\n- a", "~~~\n+ a"],
  ])("refuses a difference in %s", (_, seen, kept) => {
    expect(sameText(seen, kept)).toBe(false);
    expect(sameText(kept, seen)).toBe(false);
  });
});
