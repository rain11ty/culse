import { useEffect, useRef, useState } from "preact/hooks";
import type { HTMLAttributes } from "preact";
import { historyLabels } from "../i18n/history";
import { lang } from "../i18n";
import type { LatencyRange } from "../types";

/** Shared only by the mounted detail page. Pointer moves never invalidate the board. */
export function createCursor() {
  type Source = "latency" | "metrics";
  const values: Record<Source, number | null> = { latency:null, metrics:null };
  const listeners = new Set<(at: number | null) => void>();
  return {
    current: () => values.metrics ?? values.latency,
    publish(from: Source, at: number | null) {
      if (values[from] === at) return;
      values[from] = at;
      listeners.forEach(fn => fn(this.current()));
    },
    subscribe(fn: (at: number | null) => void) {
      listeners.add(fn);
      fn(this.current());
      return () => { listeners.delete(fn); };
    }
  };
}
export type ChartCursor = ReturnType<typeof createCursor>;

export function useSharedTime(cursor: ChartCursor, source: "latency" | "metrics") {
  const [ts, set] = useState(cursor.current);
  useEffect(() => {
    const unsubscribe = cursor.subscribe(set);
    return () => { unsubscribe(); cursor.publish(source, null); };
  }, [cursor, source]);
  return ts;
}

export function rangeLabel(r: LatencyRange) {
  const t = historyLabels();
  const unit = r.endsWith("m") ? t.minute : r.endsWith("h") ? t.hour : r.endsWith("d") ? t.day : t.year;
  return r.slice(0, -1) + (lang() === "zh" ? " " : "") + unit;
}

export function stamp(ts: number, part = "full", zone = 8) {
  const d = new Date((ts + zone * 3600) * 1000);
  const pad = (v: number) => String(v).padStart(2, "0");
  const md = pad(d.getUTCMonth() + 1) + "/" + pad(d.getUTCDate());
  const tm = pad(d.getUTCHours()) + ":" + pad(d.getUTCMinutes());
  if (part === "month") return d.getUTCFullYear() + "." + pad(d.getUTCMonth()+1);
  return part === "date" ? md : part === "time" ? tm : md + " " + tm;
}

/** One in-flight request per view. A node or period change can never relabel an old response. */
export function useWindowData<T>(key: string, read: (signal: AbortSignal) => Promise<T>, delay = 60_000) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{ key: string; value?: T; failed?: boolean }>({ key: "" });
  useEffect(() => {
    let ac: AbortController | undefined, timer = 0, timeout = 0;
    function cancel() {
      clearTimeout(timer);
      clearTimeout(timeout);
      ac?.abort();
      ac = undefined;
    }
    function load() {
      cancel();
      if (delay > 0 && document.hidden) return;
      const controller = new AbortController();
      ac = controller;
      timeout = window.setTimeout(() => controller.abort(), 15_000);
      read(controller.signal).then(value => {
        if (!controller.signal.aborted) setState({ key, value });
      }).catch(() => {
        if (ac === controller) setState(prev => ({ key, value: prev.key === key ? prev.value : undefined, failed: true }));
      }).finally(() => {
        if (ac !== controller) return;
        clearTimeout(timeout);
        if (delay > 0) timer = window.setTimeout(load, delay);
      });
    }
    // A zero interval is a frozen snapshot requested by an explicit user action.
    if (delay > 0) document.addEventListener("visibilitychange", load);
    load();
    return () => {
      document.removeEventListener("visibilitychange", load);
      cancel();
    };
  }, [key, delay, attempt]);
  return { ...(state.key === key ? state : {}), retry: () => setAttempt(v => v + 1) };
}

/** One interaction model for both strips and curves. Preserve vertical scrolling on touch. */
export function useScrubber<T>(latest: T, size: (window: T) => number, key: string, centers = false) {
  // An index only identifies a reading inside the particular window the user saw.
  const [selection, select] = useState<{ key: string; index: number; value: T } | null>(null);
  const [hover, preview] = useState(-1);
  const fixed = selection?.key === key ? selection : null;
  const value = fixed ? fixed.value : latest;
  const count = size(value), pinned = fixed?.index ?? -1;
  const pin = (index: number) => select(index < 0 ? null : { key, index, value });
  const control = useRef<HTMLDivElement>(null);
  const at = Math.min(count - 1, hover >= 0 ? hover : pinned);
  const clear = () => { pin(-1); preview(-1); };
  useEffect(clear, [key]);
  useEffect(() => {
    if (pinned < 0) return;
    const dismiss = (e: PointerEvent) => {
      const owner = control.current?.closest(".t10-zone");
      if (owner && e.target instanceof Element && owner.contains(e.target) && e.target.closest("[data-keep-reading]")) return;
      if (!control.current?.contains(e.target as Node)) clear();
    };
    document.addEventListener("pointerdown", dismiss, true);
    return () => document.removeEventListener("pointerdown", dismiss, true);
  }, [pinned >= 0]);
  const position = (e: PointerEvent & { currentTarget: HTMLDivElement }) => {
    const { left, width } = e.currentTarget.getBoundingClientRect();
    const x = (e.clientX - left) / Math.max(1, width);
    return Math.max(0, Math.min(count - 1, centers ? Math.floor(x * count) : Math.round(x * (count - 1))));
  };
  const props: HTMLAttributes<HTMLDivElement> = {
    role: "slider", tabIndex: 0, "aria-valuemin": 1, "aria-valuemax": count,
    "aria-valuenow": at < 0 ? count : at + 1,
    onPointerDown(e) {
      if (e.button !== 0) return;
      e.currentTarget.setPointerCapture?.(e.pointerId);
      preview(-1);
      const index = position(e);
      pin(index === pinned ? -1 : index);
    },
    onPointerMove(e) {
      if (e.buttons && e.currentTarget.hasPointerCapture?.(e.pointerId)) { preview(-1); pin(position(e)); }
      else if (e.pointerType === "mouse" && pinned < 0) preview(position(e));
    },
    onPointerLeave: () => preview(-1), onPointerCancel: clear, onBlur: clear,
    onKeyDown(e) {
      if (e.key === "Escape") {
        if (pinned < 0 && e.currentTarget.closest("dialog")) return;
        e.preventDefault(); e.stopPropagation(); clear(); return;
      }
      const i = at < 0 ? count - 1 : at;
      const keys: Record<string, number> = { Home: 0, End: count - 1, ArrowLeft: i - 1, ArrowDown: i - 1, ArrowRight: i + 1, ArrowUp: i + 1 };
      if (!Object.hasOwn(keys, e.key)) return;
      e.preventDefault();
      preview(-1);
      pin(Math.max(0, Math.min(count - 1, keys[e.key])));
    }
  };
  return { value, at, control, props, clear, locked: pinned >= 0 };
}
