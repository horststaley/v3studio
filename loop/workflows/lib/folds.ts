const { step } = T3;

/**
 * Whether the server's labels take `section`, which folds a part of a run into one row: a label is checked
 * as its step is made, and this one never runs. Without it each of its steps is a row of its own.
 */
export const FOLDS = (() => {
  try {
    const label = { section: { text: "A proof", stopped: "It stopped" } };
    return Effect.isEffect(step("folds", { returns: Schema.Void, label }, Effect.void));
  } catch {
    return false;
  }
})();
