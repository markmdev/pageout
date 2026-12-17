import { useCallback, useSyncExternalStore } from "react";
import { api, type Config, type Snapshot, type TrafficSample } from "./api.ts";
import { liveStore } from "./liveStore.ts";
import { applyEvent, emptyFeed, type BridgeEvent, type Feed } from "./model.ts";

const SNAPSHOT_EVERY_MS = 3000;
const TRAFFIC_EVERY_MS = 400;
const TICK_LIMIT = 1500;

type State = {
  config: Config | null;
  snapshot: Snapshot | null;
  feed: Feed;
  ticks: TrafficSample[];
  clockSkewMs: number;
  offline: boolean;
};

export type Bridge = State & { refresh(): void };

let snapshotSoon = () => {};

const bridge = liveStore<State>({ config: null, snapshot: null, feed: emptyFeed(), ticks: [], clockSkewMs: 0, offline: false }, (store) => {
  const set = (patch: Partial<State>) => store.set({ ...store.get(), ...patch });
  let closed = false;
  let pending: BridgeEvent[] = [];
  let frame = 0;
  let snapshotTimer = 0;
  let configTimer = 0;

  const loadSnapshot = () => {
    api.incident().then(
      (snapshot) => !closed && set({ snapshot, offline: false }),
      () => !closed && set({ offline: true }),
    );
  };
  snapshotSoon = () => {
    window.clearTimeout(snapshotTimer);
    snapshotTimer = window.setTimeout(loadSnapshot, 60);
  };

  const loadConfig = () => {
    api.config().then(
      (config) => !closed && set({ config, clockSkewMs: config.now - Date.now() }),
      () => {
        if (!closed) configTimer = window.setTimeout(loadConfig, 1000);
      },
    );
  };
  loadConfig();
  loadSnapshot();

  const flush = () => {
    frame = 0;
    const batch = pending;
    pending = [];
    let ledgerChanged = false;
    for (const event of batch) {
      applyEvent(store.get().feed, event);
      if (event.type === "ledger" || event.type === "incident_opened" || event.type === "relay_note") ledgerChanged = true;
    }
    if (ledgerChanged) snapshotSoon();
    set({});
  };

  const source = new EventSource("/api/events");
  source.onopen = () => {
    pending = [];
    set({ feed: emptyFeed(), offline: false });
  };
  source.onmessage = (message) => {
    pending.push(JSON.parse(message.data as string) as BridgeEvent);
    if (!frame) frame = requestAnimationFrame(flush);
  };
  source.onerror = () => set({ offline: true });

  let lastSeq = 0;
  let first = true;
  const ticks = store.get().ticks;
  const pollTraffic = () => {
    api.traffic(lastSeq).then(
      ({ samples }) => {
        if (closed || samples.length === 0) return;
        lastSeq = samples.at(-1)!.seq;
        const fresh = first ? samples.slice(-TICK_LIMIT) : samples;
        first = false;
        ticks.push(...fresh);
        if (ticks.length > TICK_LIMIT) ticks.splice(0, ticks.length - TICK_LIMIT);
      },
      () => {},
    );
  };
  pollTraffic();
  const trafficTimer = window.setInterval(pollTraffic, TRAFFIC_EVERY_MS);
  const pollTimer = window.setInterval(loadSnapshot, SNAPSHOT_EVERY_MS);

  return () => {
    closed = true;
    source.close();
    cancelAnimationFrame(frame);
    window.clearTimeout(snapshotTimer);
    window.clearTimeout(configTimer);
    window.clearInterval(trafficTimer);
    window.clearInterval(pollTimer);
    snapshotSoon = () => {};
  };
});

const refresh = () => snapshotSoon();

export function useBridge(): Bridge {
  return { ...useSyncExternalStore(bridge.subscribe, bridge.get), refresh };
}

export function useNow(everyMs: number, skewMs: number): number {
  const everyTick = useCallback(
    (tick: () => void) => {
      const timer = window.setInterval(tick, everyMs);
      return () => window.clearInterval(timer);
    },
    [everyMs],
  );
  return useSyncExternalStore(everyTick, () => Math.floor(Date.now() / everyMs) * everyMs) + skewMs;
}
