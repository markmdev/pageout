import { useMemo, useSyncExternalStore } from "react";

export type LiveStore<T> = {
  subscribe(listener: () => void): () => void;
  get(): T;
  set(next: T): void;
};

export function liveStore<T>(initial: T, connect: (store: LiveStore<T>) => () => void): LiveStore<T> {
  let value = initial;
  let disconnect: (() => void) | null = null;
  const listeners = new Set<() => void>();
  const store: LiveStore<T> = {
    subscribe(listener) {
      listeners.add(listener);
      disconnect ??= connect(store);
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        disconnect?.();
        disconnect = null;
      };
    },
    get: () => value,
    set(next) {
      value = next;
      for (const listener of listeners) listener();
    },
  };
  return store;
}

export function useLiveStore<T>(create: (incidentId?: string | null) => LiveStore<T>, incidentId?: string | null): T {
  const store = useMemo(() => create(incidentId), [create, incidentId]);
  return useSyncExternalStore(store.subscribe, store.get);
}
