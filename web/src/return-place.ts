import { useLayoutEffect, useRef } from "preact/hooks";

/** One in-memory return point, scoped to this tab. Never put filters or private
 * names into a URL, session storage or browser history state. */
interface Place {
  path: string;
  target: string;
  id: string;
  index: number;
  offset: number;
  state: unknown;
}
let place: Place | null = null;
export function clearPlace() { place = null; }
export function sourcePage() { return place?.target === location.pathname ? place.path : undefined; }

export function savedPlace<T>() {
  return place?.path === location.pathname ? place.state as T : undefined;
}

const items = () => Array.from(document.querySelectorAll<HTMLElement>("[data-place]"));

export function useReturnPlace<T>(state: T, ready = true) {
  const current = useRef(state);
  current.current = state;
  useLayoutEffect(() => {
    const path = location.pathname;
    const capture = (e: MouseEvent) => {
      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      const target = e.target instanceof Element && e.target.closest<HTMLElement>("[data-place]");
      if (!target || target.dataset.place == null) return;
      const link = target instanceof HTMLAnchorElement ? target : target.querySelector("a");
      if (!link || link.origin !== location.origin || !link.pathname.startsWith("/node/")) return;
      if (!target.matches("a,tr") && !(e.target instanceof Node && link.contains(e.target))) return;
      place = { path, target:link.pathname, state:current.current, id:target.dataset.place,
        index:items().indexOf(target), offset:target.getBoundingClientRect().top };
    };
    document.addEventListener("click", capture, true);
    return () => document.removeEventListener("click", capture, true);
  }, []);
  useLayoutEffect(() => {
    const saved = place;
    if (!ready || !saved || saved.path !== location.pathname) return;
    const frame = requestAnimationFrame(() => {
      if (place !== saved) return;
      const all = items();
      const target = all.find(n => n.dataset.place === saved.id) ?? all[Math.min(saved.index,all.length-1)];
      clearPlace();
      if (!target) return;
      const top = Math.max(12,Math.min(innerHeight-48,saved.offset));
      window.scrollBy(0, target.getBoundingClientRect().top-top);
      const link = target.matches("a") ? target : target.querySelector<HTMLElement>("a,button");
      link?.focus({preventScroll:true});
    });
    return () => cancelAnimationFrame(frame);
  }, [ready]);
}
