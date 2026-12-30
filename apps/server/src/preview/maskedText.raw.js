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
  // `STORED_LOGIN_VALUES` in ServerBrowserPage.ts: what a stored login typed, wherever the page puts it.
  const stored = globalThis["__t3PreviewStoredLogin"];
  if (Array.isArray(stored) && stored.length > 0) {
    for (const value of stored) push(value);
    const cover = (root) => {
      for (const element of root.querySelectorAll("*")) {
        if (element.shadowRoot) cover(element.shadowRoot);
        const field = element.localName === "input" || element.localName === "textarea";
        const shown = field
          ? element.value
          : [...element.childNodes]
              .filter((node) => node.nodeType === Node.TEXT_NODE)
              .map((node) => node.data)
              .join("");
        if (stored.some((value) => shown.includes(value)))
          element.style?.setProperty("-webkit-text-security", "disc", "important");
      }
    };
    cover(document);
  }
  return [...new Set(values.filter((value) => value.trim()))];
})();
