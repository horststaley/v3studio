(() => {
  const values = [];
  const parts = [];
  const push = (value, to = values) =>
    to.push(
      value,
      value
        .replace(/[\u200b\u00ad]/g, "")
        .trim()
        .replace(/\s+/g, " "),
    );
  // `STORED_LOGIN` in ServerBrowserPage.ts: what a stored login typed, wherever the page puts it.
  // Covered first, so that a field this covers is read alike each time.
  const { typed = [], pictured = false } = globalThis["__t3PreviewStoredLogin"] ?? {};
  if (typed.length > 0) {
    /** Each text of the page in its order, with the element whose style draws it. */
    const texts = [];
    const collect = (node, holder) => {
      if (node.nodeType === Node.TEXT_NODE) texts.push({ holder, text: node.data });
      if (node.localName === "script" || node.localName === "style") return;
      if (node.localName === "input" || node.localName === "textarea")
        return void texts.push({ holder: node, text: node.value });
      const inside = node.nodeType === Node.ELEMENT_NODE ? node : holder;
      if (node.shadowRoot) collect(node.shadowRoot, inside);
      for (const child of node.childNodes) collect(child, inside);
    };
    collect(document, document.documentElement);
    const covered = new Set();
    for (const login of typed) {
      push(login);
      // As it is: nothing may be left of it below.
      for (const { holder, text } of texts) if (text.includes(login)) covered.add(holder);
      // Many pages show a code in parts, each in a box of its own, with something between them.
      const bare = (text) =>
        text.replace(/[\s\p{P}\p{S}\u200b\u00ad]/gu, (sign) =>
          /[\p{P}\p{S}]/u.test(sign) && !/\p{Pd}/u.test(sign) && login.includes(sign) ? sign : "",
        );
      const value = bare(login);
      if (value === "") continue;
      const hidePart = ({ holder, text }) => {
        covered.add(holder);
        push(text, parts);
      };
      const shown = texts
        .map(({ holder, text }) => ({ holder, text, sign: bare(text) }))
        .filter(({ sign }) => sign !== "");
      const starts = [];
      let whole = "";
      for (const { sign } of shown) {
        starts.push(whole.length);
        whole += sign;
      }
      let first = 0;
      for (let at = whole.indexOf(value); at !== -1; at = whole.indexOf(value, at + 1)) {
        while (starts[first + 1] <= at) first++;
        const end = at + value.length;
        const split = starts[first + 1] < end;
        for (let part = first; starts[part] < end; part++)
          if (split || !shown[part].text.includes(login)) hidePart(shown[part]);
      }
      // Sign by sign, whatever the order and the labels: a text counts for each sign alone in it.
      const alone = ({ text, sign }) => {
        const words = [...sign].length === 1 ? [sign] : text.split(/[^\p{L}\p{N}]+/u);
        return words.filter((word) => [...word].length === 1);
      };
      const left = [...value];
      for (const sign of shown.flatMap(alone))
        if (left.includes(sign)) left.splice(left.indexOf(sign), 1);
      if (left.length > 0) continue;
      const digits = /\d/.test(value);
      // All digits go, wherever they are: those left would tell which ones the login has.
      if (digits) parts.push(..."0123456789");
      for (const part of shown) {
        const signs = alone(part);
        if (digits && signs.some((sign) => /\d/.test(sign))) covered.add(part.holder);
        if (signs.some((sign) => !/\d/.test(sign) && value.includes(sign))) hidePart(part);
      }
    }
    for (const { style } of covered) {
      const dots = "-webkit-text-security";
      if (!style) continue;
      if (style.getPropertyValue(dots) === "disc" && style.getPropertyPriority(dots)) continue;
      // The picture was taken without this one covered.
      if (pictured) throw new Error("The page changed");
      style.setProperty(dots, "disc", "important");
    }
  }
  const visit = (root) => {
    for (const element of root.querySelectorAll("*")) {
      if (element.shadowRoot) visit(element.shadowRoot);
      const field = element.localName === "input" || element.localName === "textarea";
      if (!field && !element.isContentEditable) continue;
      const dots = getComputedStyle(element).getPropertyValue("-webkit-text-security");
      if (element.type !== "password" && (dots === "none" || dots === "")) continue;
      // Raw as page text shows it, and normalized as the tree does.
      for (const value of field
        ? [element.value, element.defaultValue]
        : [element.textContent ?? ""])
        push(value);
    }
  };
  visit(document);
  // `SIGNED_IN_FIELDS` in ServerBrowserPage.ts: what a sign-in filled.
  const marks = globalThis["__t3PreviewSignedIn"];
  if (marks instanceof Set) {
    for (const mark of marks) {
      const field = mark instanceof WeakRef ? mark.deref() : undefined;
      if (field && typeof field.value === "string") push(field.value);
    }
  }
  const seen = (texts) => [...new Set(texts.filter((text) => text.trim()))];
  return { values: seen(values), parts: seen(parts) };
})();
