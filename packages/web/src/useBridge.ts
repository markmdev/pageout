import { useCallback, useSyncExternalStore } from "react";
import { api, ApiError, type Config, type IncidentSnapshot, type Snapshot, type TrafficSample } from "./api.ts";
import { liveStore, useLiveStore } from "./liveStore.ts";
import { applyEvent, emptyFeed, type BridgeEvent, type Feed } from "./model.ts";
import { orderedReads } from "./reads.ts";
import { appendSamples } from "./scope.ts";

const SNAPSHOT_EVERY_MS = 3000;
const CONFIG_RETRY_MS = 1000;
const STREAM_RETRY_MS = 1000;
const STREAM_RETRY_LIMIT_MS = 15_000;
const TRAFFIC_EVERY_MS = 400;
const TICK_LIMIT = 1500;

type State<T> = {
  config: Config | null;
  configError: string | null;
  snapshot: T | null;
  snapshotAskedAt: number;
  callEndHeardAt: number;
  feed: Feed;
  clockSkewMs: number;
  offline: boolean;
  streamDown: boolean;
  notFound: boolean;
};

export type Bridge<T = Snapshot | IncidentSnapshot> = State<T> & { refresh(): void };

export function bridgeStore(incidentId?: string | null) {
  let refresh = () => {};
  const initial: Bridge = {
    config: null,
    configError: null,
    snapshot: null,
    snapshotAskedAt: 0,
    callEndHeardAt: 0,
    feed: emptyFeed(),
    clockSkewMs: 0,
    offline: false,
    streamDown: false,
    notFound: false,
    refresh: () => refresh(),
  };
  return liveStore<Bridge>(initial, (store) => {
    const set = (patch: Partial<State<Snapshot | IncidentSnapshot>>) => store.set({ ...store.get(), ...patch });
    let closed = false;
    let pending: BridgeEvent[] = [];
    let frame = 0;
    let snapshotTimer = 0;
    let configTimer = 0;
    let streamTimer = 0;
    let streamFailures = 0;
    let configAsked = false;
    let source: EventSource | undefined;

    const dropStream = () => {
      source?.close();
      source = undefined;
      window.clearTimeout(streamTimer);
      streamTimer = 0;
    };

    const snapshots = orderedReads<Snapshot | IncidentSnapshot>(
      () => (typeof incidentId === "string" ? api.incident(incidentId) : api.incident()),
      (answer, askedAt) => {
        if (closed) return;
        if (answer.ok) {
          const snapshot = answer.value;
          set({ snapshot, snapshotAskedAt: askedAt, offline: false, notFound: false });
          if ("recorded" in snapshot && snapshot.recorded) return;
          if (!configAsked) loadConfig();
          if (!source && !streamTimer) openStream();
        } else if (answer.failure instanceof ApiError && answer.failure.status === 404) {
          dropStream();
          pending = [];
          set({ snapshot: null, feed: emptyFeed(), notFound: true, offline: false, streamDown: false });
        } else set({ offline: true });
      },
    );
    refresh = () => {
      if (incidentId === null) return;
      window.clearTimeout(snapshotTimer);
      snapshotTimer = window.setTimeout(() => void snapshots.read(), 60);
    };

    const loadConfig = () => {
      configAsked = true;
      api.config(incidentId ?? undefined).then(
        (config) => !closed && set({ config, configError: null, clockSkewMs: config.now - Date.now() }),
        (failure: unknown) => {
          if (closed) return;
          set({ configError: failure instanceof ApiError ? failure.code : "unreachable" });
          configTimer = window.setTimeout(loadConfig, CONFIG_RETRY_MS);
        },
      );
    };

    const flush = () => {
      frame = 0;
      const batch = pending;
      pending = [];
      let ledgerChanged = false;
      for (const event of batch) {
        applyEvent(store.get().feed, event);
        if (event.type === "ledger" || event.type === "incident_opened" || event.type === "relay_note") ledgerChanged = true;
      }
      if (ledgerChanged) refresh();
      set(batch.some((event) => event.type === "relay_note" && event.note === "call_ended") ? { callEndHeardAt: Date.now() } : {});
    };

    const openStream = () => {
      streamTimer = 0;
      const id = incidentId ?? undefined;
      const stream = api.events(id);
      source = stream;
      stream.onopen = () => {
        if (closed || stream !== source) return;
        pending = [];
        streamFailures = 0;
        if (store.get().streamDown) refresh();
        set({ feed: { ...emptyFeed(), incidentId: id ?? null }, streamDown: false });
      };
      stream.onmessage = (message) => {
        if (closed || stream !== source) return;
        const event = JSON.parse(message.data as string) as BridgeEvent & { incidentId: string };
        if (id !== undefined && event.incidentId !== id) return;
        pending.push(event);
        if (!frame) frame = requestAnimationFrame(flush);
      };
      stream.onerror = () => {
        if (closed || stream !== source) return;
        set({ streamDown: true });
        // WHY: the browser retries a dropped stream itself, but gives up for good on an error status.
        if (stream.readyState !== EventSource.CLOSED) return;
        source = undefined;
        streamTimer = window.setTimeout(openStream, Math.min(STREAM_RETRY_MS * 2 ** streamFailures++, STREAM_RETRY_LIMIT_MS));
      };
    };

    if (incidentId !== null) void snapshots.read();
    else if (!configAsked) loadConfig();
    const pollTimer = incidentId === null ? undefined : window.setInterval(snapshots.poll, SNAPSHOT_EVERY_MS);
    return () => {
      closed = true;
      dropStream();
      cancelAnimationFrame(frame);
      window.clearTimeout(snapshotTimer);
      window.clearTimeout(configTimer);
      window.clearInterval(pollTimer);
      refresh = () => {};
    };
  });
}

export function useBridge(): Bridge<Snapshot>;
export function useBridge(incidentId: string | null): Bridge<IncidentSnapshot>;
export function useBridge(incidentId?: string | null): Bridge {
  return useLiveStore(bridgeStore, incidentId);
}

export function trafficStore(incidentId?: string | null) {
  return liveStore<TrafficSample[]>([], (store) => {
    if (incidentId === null) return () => {};
    const ticks = store.get();
    let closed = false;
    const poll = () => {
      api.traffic(ticks.at(-1)?.seq ?? 0, incidentId).then(
        ({ samples }) => {
          if (!closed) appendSamples(ticks, samples, TICK_LIMIT);
        },
        () => {},
      );
    };
    poll();
    const timer = window.setInterval(poll, TRAFFIC_EVERY_MS);
    return () => {
      closed = true;
      window.clearInterval(timer);
    };
  });
}

export function useTraffic(incidentId?: string | null): TrafficSample[] {
  return useLiveStore(trafficStore, incidentId);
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
