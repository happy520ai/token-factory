import { useEffect, useRef, useState } from "react";

export const METRIC_TWEEN_MS = 720;

export function easeMetricProgress(elapsedMs: number, reducedMotion = false): number {
  if (reducedMotion) return 1;
  if (!Number.isFinite(elapsedMs)) return elapsedMs >= 0 || elapsedMs === Number.POSITIVE_INFINITY ? 1 : 0;
  const progress = Math.min(1, Math.max(0, elapsedMs / METRIC_TWEEN_MS));
  return 1 - (1 - progress) ** 3;
}

export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return reduced;
}

/** Only interpolate two reported values. Missing measurements never become zero. */
export function useTweenNumber(target: number | null | undefined, reducedMotion: boolean): number | null {
  const measured = target !== null && target !== undefined && Number.isFinite(target) ? target : null;
  const [display, setDisplay] = useState<number | null>(measured);
  const displayed = useRef<number | null>(measured);
  useEffect(() => {
    displayed.current = display;
  }, [display]);
  useEffect(() => {
    if (measured === null) {
      setDisplay(null);
      return;
    }
    const from = displayed.current;
    if (reducedMotion || from === null || from === measured || !Number.isFinite(from)) {
      setDisplay(measured);
      return;
    }
    const startedAt = performance.now();
    let frame = 0;
    const tick = (now: number) => {
      const next = from + (measured - from) * easeMetricProgress(now - startedAt);
      setDisplay(next);
      if (now - startedAt < METRIC_TWEEN_MS) frame = requestAnimationFrame(tick);
      else setDisplay(measured);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [measured, reducedMotion]);
  return display;
}

export function useTicker(active: boolean, intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [active, intervalMs]);
  return now;
}
