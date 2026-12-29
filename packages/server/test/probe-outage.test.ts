import { test } from "node:test";
import assert from "node:assert/strict";
import { startStack, codeFrom, freshDatabase, incidentState, placeCall, whileDown, type Stack } from "./harness.ts";
import { GOOD_RELEASE } from "../src/checkout/releases.ts";
import type { ProbeSettings } from "../src/bridge/probe-client.ts";
import type { Standing } from "../src/bridge/standing.ts";

type ReceiptsJson = { probeReachable: boolean; standing: Standing | null; live: { incident: { stage: string }; probe: ProbeSettings | null; baseline: object | null; rollback: { targetRelease: string } | null; liveRelease: string | null } | null };

let stack: Stack;
await freshDatabase();
stack = await startStack({ tokenDelayMs: 1, trafficRps: 0 });
await stack.injectFault();
await stack.fireAlert();
await stack.bridge.settle();

const get = async <Body>(path: string) => {
  const res = await fetch(`${stack.bridgeUrl}${path}`);
  return { status: res.status, body: (await res.json()) as Body };
};
const probeDown = <Result>(work: () => Promise<Result>) => whileDown(stack.probeServer, work);
const settings: ProbeSettings = { windowMs: 2000, rps: 60, thresholds: stack.probeThresholds };

await test("a bridge that has never reached the probe still serves the ledger on Receipts, and says the probe's settings are unknown instead of failing", async () => {
  await probeDown(async () => {
    const receipts = await get<ReceiptsJson>("/api/local/measurements");
    assert.equal(receipts.status, 200);
    assert.deepEqual([receipts.body.probeReachable, receipts.body.live?.probe, receipts.body.live?.incident.stage, receipts.body.standing?.state], [false, null, "ingested", "open"]);
    assert.ok(receipts.body.live?.baseline, "the saved baseline is still served");
    assert.deepEqual(await get("/api/config"), { status: 503, body: { error: "probe_unreachable" } });
  });
});

await test("once the probe has answered, a later outage does not fail the config or the receipts: both keep its last settings and Receipts reports it unreachable", async () => {
  const up = await get<{ probe: ProbeSettings }>("/api/config");
  assert.deepEqual([up.status, up.body.probe], [200, settings]);
  assert.deepEqual((await get<ReceiptsJson>("/api/local/measurements")).body.probeReachable, true);
  await probeDown(async () => {
    const down = await get<{ probe: ProbeSettings; probeReachable: boolean }>("/api/config");
    assert.deepEqual([down.status, down.body.probe, down.body.probeReachable], [200, settings, false]);
    const receipts = await get<ReceiptsJson>("/api/local/measurements");
    assert.deepEqual([receipts.status, receipts.body.probeReachable, receipts.body.live?.probe], [200, false, settings]);
  });
});

await test("a failed traffic service is distinguishable from a failed probe on config reads", async () => {
  const original = stack.config.trafficUrl;
  stack.config.trafficUrl = stack.config.probeUrl;
  try {
    assert.deepEqual(await get("/api/config"), { status: 503, body: { error: "traffic_unreachable" } });
  } finally {
    stack.config.trafficUrl = original;
  }
});

await test("a rollback confirmed while the probe is down: Receipts serves the new stage and the interrupted verdict, not the page it showed before the keypad", async () => {
  await probeDown(async () => {
    const primary = await placeCall(stack, "primary-oncall", "tell me what to check first.");
    const code = codeFrom(await primary.ask("ok roll back", "Saying it won't count."));
    const before = await get<ReceiptsJson>("/api/local/measurements");
    assert.deepEqual([before.status, before.body.live?.incident.stage, before.body.standing?.state], [200, "proposed", "open"]);
    await primary.key(code + "#", "Say verify and I'll check again.");
    await primary.hangUp();
    assert.deepEqual(await incidentState(stack), { stage: "verify_failed", proposals: ["consumed"], actuations: 1, release: GOOD_RELEASE });
    const incident = await get<{ standing: Standing }>("/api/incident");
    const after = await get<ReceiptsJson>("/api/local/measurements");
    assert.deepEqual([incident.status, after.status, (await get("/api/config")).status], [200, 200, 200]);
    assert.deepEqual(after.body.standing, incident.body.standing);
    assert.deepEqual([after.body.standing?.state, after.body.standing?.verification?.outcome], ["not_verified", "interrupted"]);
    assert.deepEqual([after.body.live?.incident.stage, after.body.live?.rollback?.targetRelease, after.body.live?.liveRelease, after.body.probeReachable], ["verify_failed", GOOD_RELEASE, GOOD_RELEASE, false]);
  });
  assert.equal((await get<ReceiptsJson>("/api/local/measurements")).body.probeReachable, true);
});

await stack.stop();
