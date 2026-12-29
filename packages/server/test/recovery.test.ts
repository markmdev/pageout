import { test } from "node:test";
import assert from "node:assert/strict";
import { startStack, codeFrom, freshDatabase, incidentState, type Stack } from "./harness.ts";
import { BAD_RELEASE, GOOD_RELEASE } from "../src/checkout/releases.ts";
import type { RunReceipt } from "../src/probe/runs.ts";

let stack: Stack;

const post = (path: string) => fetch(`${stack.bridgeUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });

async function callAndPropose() {
  const dial = await stack.sim.dialPstn(stack.config.roster["primary-oncall"], stack.config.reservedNumbers[0]!);
  const primary = await stack.sim.openRelay(dial);
  await primary.waitForText("tell me what to check first.");
  const greeting = primary.texts();
  const mark = primary.received.length;
  primary.prompt("roll back");
  await primary.waitForText("Saying it won't count.", 10_000, mark);
  await primary.waitForReplyEnd(mark);
  return { dial, primary, greeting, code: codeFrom(primary.texts(mark)) };
}

await freshDatabase();
stack = await startStack({ tokenDelayMs: 1, probeWindowMs: 4000 });

await test("a caller who confirms while the baseline probe is still measuring gets a clean recovery, and the baseline never holds post-rollback numbers", async () => {
  await stack.injectFault();
  await stack.fireAlert();
  const { dial, primary, code, greeting } = await callAndPropose();
  assert.doesNotMatch(greeting, /\d+ of (?:the last )?\d+ orders/, "no order count before the first measurement");
  assert.equal((await stack.bridge.ledger.probeReceipts("INC-409")).length, 0, "the baseline window is still open when the code is keyed");
  const mark = primary.received.length;
  primary.dtmf(code + "#");
  await primary.waitForText("Say hand off and I'll brief the next responder.", 40_000, mark);
  await stack.bridge.settle();

  const heard = primary.texts(mark);
  assert.ok(!heard.includes("The rollback failed"), heard);
  assert.ok(!heard.includes("probe_busy"), heard);
  assert.deepEqual(await incidentState(stack), { stage: "resolved", proposals: ["consumed"], actuations: 1, release: GOOD_RELEASE });
  const receipts = await stack.bridge.ledger.probeReceipts("INC-409");
  assert.deepEqual(receipts.map((r) => [r.kind, r.passed]), [["verify", true]]);
  for (const r of receipts) for (const w of (r.receipt as RunReceipt).windows) assert.ok(r.kind === "verify" || w.releaseAfter === BAD_RELEASE, "no baseline window measured the rolled-back release");
  const kinds = (await stack.bridge.ledger.timeline("INC-409")).map((t) => t.kind);
  assert.ok(kinds.includes("baseline_superseded"), kinds.join(","));
  assert.ok(!kinds.includes("baseline_recorded") && !kinds.includes("rollback_failed"));
  assert.ok(!stack.logs.some((l) => l.includes("probe_busy")), stack.logs.filter((l) => l.includes("probe")).join(" | "));

  primary.prompt("that's all, hand off");
  const end = await primary.waitForEnd();
  await stack.sim.connectAction(dial.callSid, primary.setup.sessionId, "ended", end.handoffData);
  await primary.close();
});

await test("a probe that dies mid-verification leaves the incident at verify_failed with the truth spoken; verify again and restage both still work", async () => {
  assert.equal((await post("/api/sandbox/restage")).status, 201);
  await stack.bridge.settle();
  const { dial, primary, code } = await callAndPropose();
  let mark = primary.received.length;
  primary.dtmf(code + "#");
  await primary.waitForText("Now I’m checking", 20_000, mark);
  await primary.waitForText("Check 1:", 20_000, mark);
  stack.probeServer.closeAllConnections();
  await primary.waitForText("Say verify and I'll check again.", 20_000, mark);
  await stack.bridge.relay.bySid(dial.callSid)!.idle();

  const heard = primary.texts(mark);
  assert.ok(!heard.includes("The rollback failed"), heard);
  assert.match(heard, /The rollback is applied, but the check did not finish/);
  assert.deepEqual(await incidentState(stack, "INC-410"), { stage: "verify_failed", proposals: ["consumed"], actuations: 1, release: GOOD_RELEASE });
  const kinds = (await stack.bridge.ledger.timeline("INC-410")).map((t) => t.kind);
  assert.ok(kinds.includes("verify_failed") && !kinds.includes("rollback_failed"), kinds.join(","));

  mark = primary.received.length;
  primary.prompt("verify again");
  await primary.waitForText("Say hand off and I'll brief the next responder.", 40_000, mark);
  await stack.bridge.relay.bySid(dial.callSid)!.idle();
  assert.deepEqual(await incidentState(stack, "INC-410"), { stage: "resolved", proposals: ["consumed"], actuations: 1, release: GOOD_RELEASE });
  await primary.close();
  await stack.sim.connectAction(dial.callSid, primary.setup.sessionId, "completed");

  assert.equal((await post("/api/sandbox/restage")).status, 201, "the sandbox can be restaged after a recovered incident");
  await stack.bridge.settle();
});

await test("a probe that stays down still leaves verify_failed, never a wedged verifying stage, so the sandbox can be restaged", async () => {
  const { dial, primary, code } = await callAndPropose();
  const mark = primary.received.length;
  const listening = stack.probeServer.address() as { port: number };
  await new Promise<void>((resolve) => {
    stack.probeServer.close(() => resolve());
    stack.probeServer.closeAllConnections();
  });
  primary.dtmf(code + "#");
  await primary.waitForText("Say verify and I'll check again.", 20_000, mark);
  await stack.bridge.relay.bySid(dial.callSid)!.idle();
  assert.equal((await stack.bridge.ledger.incident("INC-411"))!.stage, "verify_failed");
  assert.deepEqual(await stack.bridge.actuator.tally("INC-411"), { attempts: 1, completed: 1 });

  const again = primary.received.length;
  primary.prompt("verify again");
  await primary.waitForText("Say verify and I'll check again.", 20_000, again);
  await stack.bridge.relay.bySid(dial.callSid)!.idle();
  assert.equal((await stack.bridge.ledger.incident("INC-411"))!.stage, "verify_failed", "a second failed attempt does not wedge the stage either");
  await primary.close();
  await stack.sim.connectAction(dial.callSid, primary.setup.sessionId, "completed");

  await new Promise<void>((resolve) => stack.probeServer.listen(listening.port, "127.0.0.1", () => resolve()));
  assert.equal((await post("/api/sandbox/restage")).status, 201);
  await stack.bridge.settle();
});

await stack.stop();
