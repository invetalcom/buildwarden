import { useEffect, useRef, useState } from "react";

/**
 * Follows `value`, but at most once per interval: a change right after the previous one waits
 * until the interval ends, and the newest value then applies. For derived work that is too
 * expensive to redo for every streamed event.
 */
export const useThrottledValue = <T,>(value: T, intervalMs: number): T => {
  const [throttled, setThrottled] = useState(value);
  const lastApplied = useRef(0);
  useEffect(() => {
    if (Object.is(throttled, value)) return;
    const apply = () => {
      lastApplied.current = Date.now();
      setThrottled(() => value);
    };
    const wait = lastApplied.current + intervalMs - Date.now();
    if (wait <= 0) {
      apply();
      return;
    }
    const timer = window.setTimeout(apply, wait);
    return () => window.clearTimeout(timer);
  }, [intervalMs, throttled, value]);
  return throttled;
};
