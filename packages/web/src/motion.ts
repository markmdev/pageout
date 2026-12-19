import { useSyncExternalStore } from "react";

const QUERY = "(prefers-reduced-motion: reduce)";

export function watchReducedMotion(listener: () => void): () => void {
  const media = window.matchMedia(QUERY);
  media.addEventListener("change", listener);
  return () => media.removeEventListener("change", listener);
}

export const prefersReducedMotion = (): boolean => window.matchMedia(QUERY).matches;

export const useReducedMotion = (): boolean => useSyncExternalStore(watchReducedMotion, prefersReducedMotion);
