import { useEffect, useState } from "react";

/** Whether `value` is still the first one, or the last one that stayed for `ms`. */
export function useUnchangedFor(value: unknown, ms: number) {
  const [settled, setSettled] = useState(value);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs a timer that starts again with each new value
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled === value;
}
