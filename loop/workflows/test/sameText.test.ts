import { describe, expect, it } from "vite-plus/test";

import { sameText } from "../lib/sameText.ts";

describe("whether a ticket reads as the owner saw it", () => {
  it.each([
    ["a list's mark", "Do:\n\n- one\n- two", "Do:\n\n* one\n* two"],
    ["a nested list's mark", "- one\n    - in it", "* one\n    + in it"],
    ["the marks of items in one line", "- one\n  - - two", "* one\n  * + two"],
    ["a mark under a numbered list", "Do:\n1. a\n2. b\n\n- c", "Do:\n1. a\n2. b\n\n* c"],
    ["a mark in a numbered item", "1. - one", "1. * one"],
    ["the mark of an item with no text", "-\n- two", "*\n* two"],
    [
      "a list's mark after an item's code block",
      "- ```\n  x\n  ```\n- a",
      "- ```\n  x\n  ```\n* a",
    ],
    ["blank lines between items with no text", "-\n\n- a", "-\n- a"],
    ["blank lines after indented code", "Run:\n\n    a\n\n\nThen.", "Run:\n\n    a\nThen."],
    ["blank lines", "One.\n\nTwo.", "One.\nTwo.\n\n"],
    ["spaces at a line's end", "One.  \nTwo.", "One.\nTwo.\t"],
    ["line endings", "One.\r\nTwo.", "One.\nTwo."],
    ["line endings in a code block", "```\r\nx\r\n```", "```\nx\n```"],
    ["spaces after a code block's last line", "```\nx\n```  ", "```\nx\n```"],
    ["spaces at the end of a quote", "> a  ", "> a"],
    ["the mark before a time", "- 10:30\n- 11:00 - 11:30", "* 10:30\n* 11:00 - 11:30"],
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
    ["a sign in a list item's indented code", "- a\n\n        - keep", "- a\n\n        + keep"],
    [
      "a sign in a block a list item starts with",
      "- ```\n  - keep\n  ```",
      "- ```\n  + keep\n  ```",
    ],
    ["a sign in the block after a list's", "- ```\n  x\n```\n- keep", "- ```\n  x\n```\n+ keep"],
    ["the mark under a heading", "Title\n-", "Title\n+"],
    ["a blank line in indented code", "Run:\n\n    a\n\n    b", "Run:\n\n    a\n    b"],
    ["spaces at the end of indented code", "Run:\n\n    a  ", "Run:\n\n    a"],
    ["spaces at the end of code on an item's line", "-     a  ", "-     a"],
    ["the blank line that makes a line code", "Run:\n\n    a", "Run:\n    a"],
    ["the blank line that takes a line out of an item", "-\n\n      a", "-\n      a"],
    [
      "the blank line that ends an item before code",
      "* * d\ny\n\n   ~~~\nx  ",
      "* * d\n\ny\n\n   ~~~\nx  ",
    ],
    ["a sign in code under items with no text", "- -\n\n      - keep", "- -\n\n      + keep"],
    [
      "a sign in a block that ends an item's",
      "- a\nb\n  ```\n```\n- old",
      "- a\nb\n  ```\n```\n+ old",
    ],
    [
      "a sign in code after a number that starts no list",
      "Do:\n2. x\n\n    - y",
      "Do:\n2. x\n\n    + y",
    ],
    ["spaces on a line that ends indented code", "    x\n      \ny", "    x\ny"],
    ["spaces at the end of quoted code", ">     a", ">     a  "],
    ["spaces in a quoted code block", "> ```\n> a\n> ```", "> ```\n> a  \n> ```"],
    [
      "the blank line that makes code of a line under a quoted mark",
      "y\n> -\n     x",
      "y\n\n> -\n     x",
    ],
    ["a sign after a space Markdown keeps", "\u00a0- a", "\u00a0+ a"],
    ["a sign in a block after an old line ending", "x\r```\n- a", "x\r```\n+ a"],
    ["a character no app draws for a mark", "- a", "\u0000 a"],
    [
      "a sign in code under a number in an item",
      "T\n- 2. x\n\n        - a",
      "T\n- 2. x\n\n        + a",
    ],
    ["the blank line that ends a heading's text", "T\n===\n     x", "T\n\n===\n     x"],
    ["the blank line above two hyphens", "T\n--\n     x", "T\n\n--\n     x"],
    ["the blank line in a quoted heading", "> T\n> --\n     x", "> T\n\n> --\n     x"],
    ["the blank line above a quoted number", "T\n> 2. x", "T\n\n> 2. x"],
    ["the blank line above a later quote", "> a\n    b\n> 2. x", "> a\n    b\n\n> 2. x"],
    ["the blank line where a quote ends", "> - a\n    b\n- c", "> - a\n    b\n\n- c"],
    ["the blank line below a quote", "> a\n\nb", "> a\nb"],
    ["the blank line above a link's address", "T\n[a\\]b]: x", "T\n\n[a\\]b]: x"],
    ["the blank line below a link's address", "1) [a]: b\n1\n- c", "1) [a]: b\n\n1\n- c"],
    ["the blank line that ends a table", "A | B\n--- | ---\n1 | 2", "A | B\n\n--- | ---\n1 | 2"],
    ["the blank line before a row", "|A|\n|-|\n|1|2|", "|A|\n|-|\n\n|1|2|"],
    ["the blank line in a table in an item", "- A\n  :-\n  b", "- A\n\n  :-\n  b"],
    ["the blank line in a table in a numbered item", "1. A\n   -:\n   b", "1. A\n\n   -:\n   b"],
    ["a sign in HTML", "<pre>\n- keep\n</pre>", "<pre>\n+ keep\n</pre>"],
    ["a sign after a shorter fence", "````\n```\n- a\n````", "````\n```\n+ a\n````"],
    ["a sign in a block never closed", "~~~\n- a", "~~~\n+ a"],
  ])("refuses a difference in %s", (_, seen, kept) => {
    expect(sameText(seen, kept)).toBe(false);
    expect(sameText(kept, seen)).toBe(false);
  });
});
