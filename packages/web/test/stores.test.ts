import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { IncidentSnapshot } from "../src/api.ts";
import { queueStore, refreshIfMoved } from "../src/components/IncidentList.tsx";
import { receiptsStore } from "../src/components/Results.tsx";
import { bridgeStore, trafficStore } from "../src/useBridge.ts";

type Reply = { status?: number; body: unknown; after?: number };

class Stream {
  static readonly CLOSED = 2;
  static opened: Stream[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((message: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() {
    Stream.opened.push(this);
  }
  close() {
    this.readyState = Stream.CLOSED;
  }
  refuse() {
    this.close();
    this.onerror?.();
  }
  accept() {
    this.readyState = 1;
    this.onopen?.();
  }
}

let reply: (path: string) => Reply;
let asked: string[];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  asked = [];
  Stream.opened = [];
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("requestAnimationFrame", (work: () => void) => setTimeout(work, 0));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  vi.stubGlobal("fetch", (path: string) => {
    asked.push(path);
    const { status = 200, body, after = 0 } = reply(path);
    return new Promise<Response>((resolve) => setTimeout(() => resolve(Response.json(body, { status })), after));
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const snapshot: IncidentSnapshot = {
  incident: { id: "INC-900", service: "media-worker", title: "Video queue stalled", severity: "sev3", source: "test", stage: "ingested", openedAt: "2026-12-20T00:00:00.000Z", resolvedAt: null, openQuestions: [], suspectRelease: null, targetRelease: null },
  runbook: null,
  liveRelease: null,
  traffic: null,
  standing: { state: "open", verification: null, canProposeRollback: false, canReverify: false, canRestage: false },
  actuations: { attempts: 0, completed: 0 },
  timeline: [],
  receipts: [],
  proposals: [],
  pools: [],
  calls: [],
  localCalls: [],
};
const config = { now: 0, transport: "local" };
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

test("an event stream refused with an error status is reopened with growing gaps, and successful polls do not hide that it is down", async () => {
  reply = (path) => ({ body: path.startsWith("/api/config") ? config : snapshot });
  const store = bridgeStore("INC-900");
  const leave = store.subscribe(() => {});
  await pass(10);
  expect(Stream.opened).toHaveLength(1);
  Stream.opened[0]!.refuse();
  expect(store.get()).toMatchObject({ streamDown: true, offline: false });
  await pass(990);
  expect(Stream.opened).toHaveLength(1);
  await pass(20);
  expect(Stream.opened).toHaveLength(2);
  Stream.opened[1]!.refuse();
  await pass(1900);
  expect(Stream.opened).toHaveLength(2);
  await pass(200);
  expect(Stream.opened).toHaveLength(3);
  expect(asked.filter((path) => path.startsWith("/api/incident")).length).toBeGreaterThan(1);
  expect(store.get().streamDown).toBe(true);
  Stream.opened[2]!.accept();
  expect(store.get().streamDown).toBe(false);
  leave();
  expect(Stream.opened[2]!.readyState).toBe(Stream.CLOSED);
});

test("a snapshot asked for before the call ended lands late without counting as news of how it ended", async () => {
  let reads = 0;
  reply = (path) => (path.startsWith("/api/config") ? { body: config } : { body: snapshot, after: ++reads === 2 ? 500 : 0 });
  const store = bridgeStore("INC-900");
  const leave = store.subscribe(() => {});
  await pass(10);
  const stream = Stream.opened[0]!;
  stream.accept();
  const send = (note: string) => stream.onmessage!({ data: JSON.stringify({ type: "relay_note", incidentId: "INC-900", callSid: "CA…2397", at: 1, note, detail: { role: "primary-oncall" } }) });
  send("call_started");
  await pass(70);
  expect(reads).toBe(2);
  send("call_ended");
  await pass(5);
  const heard = store.get().callEndHeardAt;
  expect(store.get().snapshotAskedAt).toBeLessThan(heard);
  await pass(100);
  expect(reads).toBe(3);
  const covering = store.get().snapshotAskedAt;
  expect(covering).toBeGreaterThan(heard);
  await pass(500);
  expect(store.get().snapshotAskedAt, "the older answer was dropped").toBe(covering);
  leave();
});

test("a stream waiting to reopen stays closed once the page leaves the incident", async () => {
  reply = (path) => ({ body: path.startsWith("/api/config") ? config : snapshot });
  const leave = bridgeStore("INC-900").subscribe(() => {});
  await pass(10);
  Stream.opened[0]!.refuse();
  leave();
  await pass(20_000);
  expect(Stream.opened).toHaveLength(1);
});

test("snapshots that take 3.4 s each still reach the page", async () => {
  reply = (path) => (path.startsWith("/api/config") ? { body: config } : { body: snapshot, after: 3400 });
  const store = bridgeStore("INC-900");
  const leave = store.subscribe(() => {});
  await pass(3500);
  expect(store.get().snapshot).toEqual(snapshot);
  leave();
});

test("settings are asked for this incident, a failure is kept for the page to name, and a retry clears it", async () => {
  let probeUp = false;
  reply = (path) => (path.startsWith("/api/config") ? (probeUp ? { body: config } : { status: 503, body: { error: "probe_unreachable" } }) : { body: snapshot });
  const store = bridgeStore("INC-900");
  const leave = store.subscribe(() => {});
  await pass(50);
  expect(asked).toContain("/api/config?incidentId=INC-900");
  expect(store.get()).toMatchObject({ snapshot, config: null, configError: "probe_unreachable", offline: false });
  probeUp = true;
  await pass(1100);
  expect(store.get()).toMatchObject({ config, configError: null });
  leave();
});

test("a recorded incident asks for no call settings and no event stream", async () => {
  reply = () => ({ body: { ...snapshot, recorded: { receipt: {} } } });
  const leave = bridgeStore("INC-418").subscribe(() => {});
  await pass(100);
  expect(asked).toEqual(["/api/incident?incidentId=INC-418"]);
  expect(Stream.opened).toHaveLength(0);
  leave();
});

test("overlapping traffic polls count each sample once", async () => {
  const samples = [{ seq: 1, sentAt: 1, ok: false, ms: 20 }, { seq: 2, sentAt: 2, ok: true, ms: 20 }];
  let polls = 0;
  reply = () => {
    polls++;
    return polls === 1 ? { body: { samples: samples.slice(0, 1) }, after: 535 } : polls === 2 ? { body: { samples }, after: 235 } : { body: { samples: [] } };
  };
  const store = trafficStore("INC-409");
  const leave = store.subscribe(() => {});
  await pass(1300);
  expect(store.get().map((sample) => sample.seq)).toEqual([1, 2]);
  expect(asked.at(-1)).toContain("after=2");
  leave();
});

test("a queue read asked for before a new alert cannot remove its row when it lands late", async () => {
  let reads = 0;
  reply = (path) => (path.startsWith("/api/incidents") ? (++reads === 1 ? { body: [{ id: "INC-900" }], after: 900 } : { body: [{ id: "INC-901" }, { id: "INC-900" }] }) : { status: 503, body: {} });
  const leave = queueStore.subscribe(() => {});
  await pass(4100);
  expect(queueStore.get().incidents?.map((incident) => incident.id)).toEqual(["INC-901", "INC-900"]);
  leave();

  reads = 0;
  reply = (path) => (path.startsWith("/api/incidents") ? (++reads === 1 ? { body: [{ id: "INC-900" }], after: 4500 } : { body: [{ id: "INC-902" }] }) : { status: 503, body: {} });
  const leaveAgain = queueStore.subscribe(() => {});
  await pass(4600);
  expect(queueStore.get().incidents?.map((incident) => incident.id)).toEqual(["INC-902"]);
  leaveAgain();
});

test("the list moves an incident as soon as its page shows a new stage, once, and an older read landing late cannot move it back", async () => {
  let stage = "ingested";
  let slow = false;
  reply = (path) => (path.startsWith("/api/incidents") ? { body: [{ id: "INC-900", stage }], after: slow ? 700 : 0 } : { status: 503, body: {} });
  const leave = queueStore.subscribe(() => {});
  await pass(3900);
  const reads = () => asked.filter((path) => path.startsWith("/api/incidents")).length;
  refreshIfMoved({ id: "INC-900", stage: "ingested" });
  refreshIfMoved({ id: "INC-404", stage: "handed_off" });
  expect(reads(), "nothing moved, so nothing is asked").toBe(1);
  slow = true;
  await pass(150);
  expect(reads()).toBe(2);
  slow = false;
  stage = "handed_off";
  refreshIfMoved({ id: "INC-900", stage: "handed_off" });
  await pass(5);
  expect(reads()).toBe(3);
  expect(queueStore.get().incidents?.[0]?.stage).toBe("handed_off");
  await pass(800);
  expect(queueStore.get().incidents?.[0]?.stage, "the read asked for before the handoff was dropped").toBe("handed_off");
  leave();
});

test("a receipt read that lands late never moves the page back to an earlier stage", async () => {
  let reads = 0;
  reply = () => (++reads === 1 ? { body: { live: { incident: { stage: "ingested" } } }, after: 4500 } : { body: { live: { incident: { stage: "handed_off" } } } });
  const store = receiptsStore("INC-900");
  const leave = store.subscribe(() => {});
  await pass(4100);
  expect(store.get().receipts?.live?.incident.stage).toBe("handed_off");
  await pass(600);
  expect(store.get()).toMatchObject({ failed: false, receipts: { live: { incident: { stage: "handed_off" } } } });
  leave();
});
