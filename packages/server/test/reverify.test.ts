import { test } from "node:test";
import assert from "node:assert/strict";
import { startStack, codeFrom, freshDatabase, freshIncident, incidentState, placeCall, viewerEvents, whileDown, type Stack } from "./harness.ts";
import { GOOD_RELEASE } from "../src/checkout/releases.ts";
import { createBridge } from "../src/bridge/app.ts";
import type { Standing } from "../src/bridge/standing.ts";

let stack: Stack;

await freshDatabase();
stack = await startStack({ tokenDelayMs: 2 });
await stack.injectFault();
await stack.fireAlert();
await stack.bridge.settle();

await test("a failed verification is not a dead end: saying verify probes again without a second actuation, and a clean run resolves", async () => {
  const dial = await stack.sim.dialPstn(stack.config.roster["primary-oncall"], stack.config.judgeNumbers[0]!);
  const primary = await stack.sim.openRelay(dial);
  await primary.waitForText("tell me what to check first.");
  let mark = primary.received.length;
  primary.prompt("ok roll back");
  await primary.waitForText("Saying it won't count.", 10_000, mark);
  await primary.waitForReplyEnd(mark);
  const code = codeFrom(primary.texts(mark));

  stack.probeThresholds.maxP99Ms = 0.001;
  mark = primary.received.length;
  primary.dtmf(code + "#");
  await primary.waitForText("Say verify and I'll probe again.", 30_000, mark);
  await stack.bridge.relay.bySid(dial.callSid)!.idle();
  assert.match(primary.texts(mark), /Not recovered yet\./);
  const failed = await incidentState(stack);
  assert.deepEqual([failed.stage, failed.actuations, failed.release], ["verify_failed", 1, GOOD_RELEASE]);

  stack.probeThresholds.maxP99Ms = 5000;
  mark = primary.received.length;
  primary.prompt("verify again");
  await primary.waitForText("Say hand off and I'll brief the next responder.", 30_000, mark);
  await stack.bridge.relay.bySid(dial.callSid)!.idle();
  assert.match(primary.texts(mark), /Probing again\. The independent probe will measure three 2-second windows of real checkouts\. Nothing else changes\./);
  const resolved = await incidentState(stack);
  assert.deepEqual([resolved.stage, resolved.actuations, resolved.release], ["resolved", 1, GOOD_RELEASE]);
  const kinds = (await stack.bridge.ledger.timeline("INC-409")).map((t) => t.kind);
  assert.deepEqual(kinds.filter((k) => ["verify_failed", "verify_restarted", "verified"].includes(k)), ["verify_failed", "verify_restarted", "verified"]);
  const verifies = (await stack.bridge.ledger.probeReceipts("INC-409")).filter((r) => r.kind === "verify");
  assert.deepEqual(verifies.map((r) => r.passed), [false, true]);
  await primary.close();
  await stack.sim.connectAction(dial.callSid, primary.setup.sessionId, "completed");
});

await test("a retried probe that is cut off mid-run: the verdict is that it did not finish, the earlier run's windows are not served under it, and the live stream ends the run after its last progress", async () => {
  const receipts = async () => (await (await fetch(`${stack.bridgeUrl}/api/receipts`)).json()) as { standing: Standing; live: { incident: { stage: string }; verify: { id: string } | null } };
  const id = await freshIncident(stack);
  const viewer = await viewerEvents(stack);
  const primary = await placeCall(stack, "primary-oncall", "tell me what to check first.");
  const code = codeFrom(await primary.ask("ok roll back", "Saying it won't count."));
  stack.probeThresholds.maxP99Ms = 0.001;
  await primary.key(code + "#", "Say verify and I'll probe again.");
  const missed = await receipts();
  assert.equal(missed.standing.verification?.outcome, "missed");
  assert.equal(missed.live.verify?.id, missed.standing.verification?.outcome === "missed" ? missed.standing.verification.receiptId : null, "a finished run is served as the run its verdict judged");

  stack.probeThresholds.maxP99Ms = 5000;
  const from = primary.line.received.length;
  const retriedAt = Date.now();
  primary.line.prompt("verify again");
  await primary.line.waitForText("Window 1:", 30_000, from);
  assert.equal((await receipts()).live.verify, null, "while the probe runs again, the earlier run is not served as a verdict's run");
  await viewer.waitFor((e) => e.type === "probe_progress" && e.kind === "verify" && Number(e.at) > retriedAt && (e.progress as { index: number }).index === 2);
  stack.probeServer.closeAllConnections();
  await primary.line.waitForText("the probe did not finish", 15_000, from);
  await stack.bridge.relay.bySid(primary.dial.callSid)!.idle();

  const cut = await receipts();
  assert.deepEqual([cut.live.incident.stage, cut.standing.state, cut.standing.verification?.outcome], ["verify_failed", "not_verified", "interrupted"]);
  assert.equal(cut.live.verify, null, "the earlier run is not served as the run this verdict judged");
  const retry = viewer.events.filter((e) => Number(e.at) > retriedAt);
  const lastProgress = retry.findLastIndex((e) => e.type === "probe_progress" && e.kind === "verify");
  const ended = retry.findIndex((e) => e.type === "relay_note" && e.note === "verify_failed" && typeof (e.detail as { reason?: unknown }).reason === "string");
  assert.ok(lastProgress >= 0 && ended > lastProgress, "viewers are told the run ended after its last progress");
  assert.deepEqual(await incidentState(stack, id), { stage: "verify_failed", proposals: ["consumed"], actuations: 1, release: GOOD_RELEASE });
  await primary.hangUp();
  await viewer.close();
});

await test("startup interrupts an abandoned retry once, leaves a live retry alone and never reapplies the rollback", async () => {
  const { ledger } = stack.bridge;
  const id = await freshIncident(stack);
  const first = await placeCall(stack, "primary-oncall", "tell me what to check first.");
  const code = codeFrom(await first.ask("roll back", "Saying it won't count."));
  await whileDown(stack.probeServer, () => first.key(code + "#", "Say verify and I'll probe again."));
  await first.hangUp();
  await ledger.transition(id, "verifying");
  await ledger.record(id, "verify_restarted", "primary-oncall", "Started another measurement.");
  await stack.stop();
  stack = await startStack({ trafficRps: 0, tokenDelayMs: 1, probeWindowMs: 1200, probeRps: 100 });
  const read = await stack.bridge.receipts(undefined, id);
  assert.deepEqual([read.live?.incident.stage, read.standing?.verification?.outcome, read.standing?.canReverify, read.live?.verify], ["verify_failed", "interrupted", true, null]);
  assert.equal((await stack.bridge.ledger.timeline(id)).at(-1)?.kind, "verify_failed");
  const primary = await placeCall(stack, "primary-oncall", /independent probe did not finish/);
  const from = primary.line.received.length;
  primary.line.prompt("verify again");
  await primary.line.waitForText("Window 1:", 15_000, from);
  const other = await createBridge(stack.config);
  try {
    assert.equal((await other.ledger.incident(id))?.stage, "verifying");
  } finally {
    await other.stop();
  }
  await primary.line.waitForText("Recovered.", 15_000, from);
  await primary.hangUp();
  assert.deepEqual(await incidentState(stack, id), { stage: "resolved", proposals: ["consumed"], actuations: 1, release: GOOD_RELEASE });
});

await stack.stop();
