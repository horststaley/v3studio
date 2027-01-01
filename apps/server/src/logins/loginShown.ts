/**
 * What the card that asks for a login can show, as `loop/workflows/lib/loginCard.ts` has it: the
 * loop's files are not this server's to import. `loop/warden/tests/login-cards.json` holds both to it.
 */
const MOST = 100;
const SIGNS = /[A-Za-z0-9.#,():+@='&-]/;
const WORD = /[A-Za-z0-9]/;
const LOOSE = /(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])|(?<![A-Za-z0-9._-])\/(?=[^ ])/;

/** One line that shows as written on a card, whose text is Markdown. */
export const showsAsWritten = (text: string, most: number = MOST) =>
  text.length <= most &&
  /^[A-Za-z0-9./#,():+@='&_-]+(?: [A-Za-z0-9./#,():+@='&_-]+)*$/.test(text) &&
  !LOOSE.test(text);

/** A name with a # for each sign that could show as something else, cut to what a card holds. */
export const loginShown = (text: string) => {
  const from = Array.from(text);
  let shown = "";
  from.forEach((sign, at) => {
    const last = shown.at(-1) ?? "";
    if (/[\p{White_Space}\p{Cc}]/u.test(sign)) {
      if (last !== "" && last !== " ") shown += " ";
    } else if (
      SIGNS.test(sign) ||
      (sign === "_" && WORD.test(last) && /^[A-Za-z0-9]$/.test(from[at + 1] ?? "")) ||
      (sign === "/" && /[A-Za-z0-9._-]/.test(last))
    ) {
      shown += sign;
    } else shown += "#";
  });
  return shown.slice(0, MOST).replace(/[ _]+$/, "") || "#";
};
