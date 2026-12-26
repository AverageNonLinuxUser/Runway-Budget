import { useEffect, useRef, useState } from 'react';
import { roundCurrency } from '../logic/allowance';

export function useAnimatedNumber(target: number, durationMs = 280): number {
  const [display, setDisplay] = useState(target);
  const currentRef = useRef(target);

  useEffect(() => {
    const start = currentRef.current;
    if (start === target) return;

    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    if (prefersReducedMotion || typeof requestAnimationFrame === 'undefined') {
      currentRef.current = target;
      const timer = window.setTimeout(() => setDisplay(target), 0);
      return () => window.clearTimeout(timer);
    }

    const isIntegerTarget = Number.isInteger(target) && Number.isInteger(start);
    const startTime = performance.now();
    let frameId = 0;

    const step = (now: number) => {
      const elapsed = now - startTime;
      const t = Math.min(1, elapsed / durationMs);
      const eased = 1 - Math.pow(1 - t, 3);
      const raw = start + (target - start) * eased;
      const next = isIntegerTarget ? Math.round(raw) : roundCurrency(raw);
      currentRef.current = next;
      setDisplay(next);

      if (t < 1) {
        frameId = requestAnimationFrame(step);
      } else {
        currentRef.current = target;
        setDisplay(target);
      }
    };

    frameId = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frameId);
  }, [target, durationMs]);

  return display;
}
