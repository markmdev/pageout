import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startStack, codeFrom, freshDatabase, incidentState, type Stack } from "./harness.ts";
import { GOOD_RELEASE } from "../src/checkout/releases.ts";

let stack: Stack;

before(async () => {
  await freshDatabase();
  stack = await startStack({ tokenDelayMs: 2 });
  await stack.injectFault();
  await stack.fireAlert();
  await stack.bridge.settle();
});

after(async () => {
  await stack.stop();
});

test("a failed verification is not a dead end: saying verify probes again without a second actuation, and a clean run resolves", async () => {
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
  assert.match(primary.texts(mark), /Probing again: three 2-second windows of real checkouts\. Nothing else changes\./);
  const resolved = await incidentState(stack);
  assert.deepEqual([resolved.stage, resolved.actuations, resolved.release], ["resolved", 1, GOOD_RELEASE]);
  const kinds = (await stack.bridge.ledger.timeline("INC-409")).map((t) => t.kind);
  assert.deepEqual(kinds.filter((k) => ["verify_failed", "verify_restarted", "verified"].includes(k)), ["verify_failed", "verify_restarted", "verified"]);
  const verifies = (await stack.bridge.ledger.probeReceipts("INC-409")).filter((r) => r.kind === "verify");
  assert.deepEqual(verifies.map((r) => r.passed), [false, true]);
  await primary.close();
});
