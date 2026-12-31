(() => {
  const values = [];
  const push = (value) =>
    values.push(
      value,
      value
        .replace(/[\u200b\u00ad]/g, "")
        .trim()
        .replace(/\s+/g, " "),
    );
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
  // `STORED_LOGIN` in ServerBrowserPage.ts: what a stored login typed, wherever the page puts it.
  const { typed = [], pictured = false } = globalThis["__t3PreviewStoredLogin"] ?? {};
  if (typed.length > 0) {
    for (const value of typed) push(value);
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
    // Many pages show a code sign by sign, each in a box of its own, with a gap or a dash between.
    const bare = (text) => text.replace(/[\s\p{Pd}\u200b\u00ad]/gu, "");
    const find = (parts) => {
      const whole = parts.map(({ sign }) => sign).join("");
      const starts = [];
      let length = 0;
      for (const { sign } of parts) {
        starts.push(length);
        length += sign.length;
      }
      for (const login of typed) {
        const value = bare(login);
        if (value === "") continue;
        let first = 0;
        for (let at = whole.indexOf(value); at !== -1; at = whole.indexOf(value, at + 1)) {
          while (first + 1 < parts.length && starts[first + 1] <= at) first++;
          const end = at + value.length;
          const several = starts[first + 1] < end;
          for (let part = first; part < parts.length && starts[part] < end; part++) {
            const { holder, text } = parts[part];
            covered.add(holder);
            // As the page's text and the tree have it, where the login itself isn't found.
            if (several || !text.includes(login)) push(text);
          }
        }
      }
    };
    const parts = texts
      .map(({ holder, text }) => ({ holder, text, sign: bare(text) }))
      .filter(({ sign }) => sign !== "");
    find(parts);
    // Without what stands between the boxes, such as a label for each.
    find(parts.filter(({ sign }) => [...sign].length === 1));
    // As it is too: nothing is left of one that is only dashes.
    for (const { holder, text } of texts)
      if (typed.some((value) => text.includes(value))) covered.add(holder);
    for (const element of covered) {
      const { style } = element;
      const dots = "-webkit-text-security";
      if (!style) continue;
      if (style.getPropertyValue(dots) === "disc" && style.getPropertyPriority(dots)) continue;
      // The picture was taken without this one covered.
      if (pictured) throw new Error("The page changed");
      style.setProperty(dots, "disc", "important");
    }
  }
  return [...new Set(values.filter((value) => value.trim()))];
})();
