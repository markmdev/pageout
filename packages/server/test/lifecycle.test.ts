import { test } from "node:test";
import assert from "node:assert/strict";
import { startStack, codeFrom, freshDatabase, waitForReconcilerLock, type Stack } from "./harness.ts";
import { BAD_RELEASE, GOOD_RELEASE, RECONCILER_APP_NAME } from "../src/checkout/releases.ts";
import type { RunReceipt } from "../src/probe/runs.ts";

let stack: Stack;

await freshDatabase();
stack = await startStack();
await stack.injectFault();

await test("full incident: signed alert -> interrupt -> real pg_locks -> keypad rollback -> 3 clean probe windows -> cross-call handoff", async () => {
  const alert = await stack.fireAlert();
  assert.equal(alert.status, 201);
  assert.equal(alert.body.incidentId, "INC-409");
  const again = await stack.fireAlert();
  assert.deepEqual([again.status, again.body.created], [200, false]);
  await stack.bridge.settle();

  const baseline = (await stack.bridge.ledger.probeReceipts("INC-409")).find((r) => r.kind === "baseline")!.receipt as RunReceipt;
  assert.equal(baseline.windows[0]!.releaseBefore, BAD_RELEASE);
  assert.equal(baseline.passed, false);
  assert.ok(baseline.windows[0]!.requests >= 100);
  assert.ok(baseline.windows[0]!.errorRate > 0.2, `baseline error rate ${baseline.windows[0]!.errorRate}`);

  const dial = await stack.sim.dialPstn(stack.config.roster["primary-oncall"], stack.config.reservedNumbers[0]!);
  assert.equal(dial.rejected, false);
  const primary = await stack.sim.openRelay(dial);
  await primary.waitForText("Say roll back,");
  const { utterance } = primary.interrupt();
  assert.match(utterance, /Say roll back,/);
  const interruptedAt = primary.received.length;
  primary.prompt("Hold on, check the Postgres locks before rolling back");
  await primary.waitForText("Say roll back for a keypad code.", 10_000, interruptedAt);
  const diagnosis = primary.texts(interruptedAt);
  assert.match(diagnosis, /locked the products table/i);
  assert.doesNotMatch(diagnosis, /process \d+|exclusive/i);
  const session = stack.bridge.relay.bySid(dial.callSid)!;
  assert.equal(session.metrics.staleTokens, 0);
  assert.equal(session.metrics.interrupts[0]!.activeReply, true);

  const evidence = (await stack.bridge.ledger.timeline("INC-409")).findLast((event) => event.kind === "diagnostic")!;
  const snapshot = evidence.detail.snapshot as { blockers: { pid: number; release: string }[] };
  const blockerPid = snapshot.blockers[0]!.pid;
  assert.equal(snapshot.blockers[0]!.release, BAD_RELEASE);
  const live = await stack.bridge.db.query("SELECT application_name FROM pg_stat_activity WHERE pid = $1", [blockerPid]);
  assert.equal(live.rows[0]?.application_name, RECONCILER_APP_NAME);

  let mark = primary.received.length;
  primary.prompt("ok roll back");
  await primary.waitForText("Saying it won't count.", 10_000, mark);
  const code = codeFrom(primary.texts(mark));
  assert.equal((await stack.bridge.keypad.pending("INC-409"))!.status, "pending");

  const holder = await waitForReconcilerLock(stack);
  mark = primary.received.length;
  primary.dtmf(code + "#");
  await primary.waitForText("Say hand off and I'll brief the next responder.", 30_000, mark);
  await session.idle();
  const verify = (await stack.bridge.ledger.probeReceipts("INC-409")).find((r) => r.kind === "verify")!.receipt as RunReceipt;
  assert.equal(verify.passed, true, verify.summary);
  assert.equal(verify.windows.length, 3);
  for (const w of verify.windows) {
    assert.equal(w.releaseBefore, GOOD_RELEASE);
    assert.ok(w.requests >= 100);
    assert.ok(w.errorRate < 0.01);
    assert.ok(w.p99Ms < stack.probeThresholds.maxP99Ms);
  }
  assert.equal((await stack.bridge.ledger.incident("INC-409"))!.stage, "resolved");
  const version = (await (await fetch(`${stack.checkoutUrl}/version`)).json()) as { release: string };
  assert.equal(version.release, GOOD_RELEASE);
  const reconcilers = await stack.bridge.db.query("SELECT pid FROM pg_stat_activity WHERE application_name = $1", [RECONCILER_APP_NAME]);
  assert.equal(reconcilers.rowCount, 0);
  const applied = (await stack.bridge.ledger.timeline("INC-409")).find((t) => t.kind === "rollback_applied")!;
  assert.deepEqual(applied.detail.terminatedPids, [holder]);
  assert.equal(holder, blockerPid);

  mark = primary.received.length;
  primary.dtmf(code + "#");
  await primary.waitForText("That code was already used once", 5_000, mark);
  assert.deepEqual(await stack.bridge.actuator.tally("INC-409"), { attempts: 1, completed: 1 });

  primary.prompt("that's all, hand off");
  const end = await primary.waitForEnd();
  assert.deepEqual(JSON.parse(end.handoffData!), { reason: "handoff", incidentId: "INC-409", stage: "resolved" });
  const action = await stack.sim.connectAction(dial.callSid, primary.setup.sessionId, "ended", end.handoffData);
  assert.equal(action.body, '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
  await primary.close();

  const dial2 = await stack.sim.dialPstn(stack.config.roster["secondary-responder"], stack.config.reservedNumbers[0]!);
  assert.notEqual(dial2.callSid, dial.callSid);
  const secondary = await stack.sim.openRelay(dial2);
  await secondary.waitForText("or hand off when you have it.");
  const words = secondary.texts().split(/\s+/).length;
  assert.ok(words <= 120, `the spoken briefing is ${words} words, over the 120 that fit in 50 seconds`);
  const briefing = secondary.texts();
  assert.match(briefing, /Status: resolved, and verified from outside\./);
  assert.match(briefing, new RegExp(`Cause: Postgres process ${blockerPid}, the version 2 point 14 point 2 reconciler, held a table lock on shop\\.products`));
  assert.match(briefing, new RegExp(`terminated blocking process ${blockerPid}`));
  assert.match(briefing, new RegExp(`Before: with no action, ${baseline.windows[0]!.errors} of ${baseline.windows[0]!.requests} checkouts failed`));
  assert.match(briefing, /all 3 checks passed/);
  assert.match(briefing, /Still open: Why does the v2\.14\.2 reconciler take a table lock/);
  await stack.bridge.settle();
  const closed = (await stack.bridge.ledger.incident("INC-409"))!;
  assert.equal(closed.stage, "handed_off");
  assert.equal(closed.targetRelease, "v2.14.1");
  const start = secondary.received.length;
  secondary.prompt("Which release is failing?");
  await secondary.waitForReplyEnd(start);
  assert.match(secondary.texts(start), /version 2 point 14 point 2.*Checkout reports version 2 point 14 point 1 right now/);
  const statusStart = secondary.received.length;
  secondary.prompt("What's the status?");
  await secondary.waitForReplyEnd(statusStart);
  assert.match(secondary.texts(statusStart), /^Incident 4 0 9 is handed off\./);
  const snap = (await (await fetch(`${stack.bridgeUrl}/api/incident`)).json()) as { briefing: { decision: { terminatedPids: number[] } | null } };
  assert.ok(snap.briefing.decision!.terminatedPids.includes(blockerPid));
  await secondary.close();
  await stack.sim.connectAction(dial2.callSid, secondary.setup.sessionId, "completed");
  assert.equal((await stack.sim.dialPstn(stack.config.roster["primary-oncall"], stack.config.reservedNumbers[0]!)).rejected, true);
  const restage = await fetch(stack.bridgeUrl + "/api/sandbox/restage", { method: "POST", body: JSON.stringify({ incidentId: closed.id }) });
  assert.equal(restage.status, 201);
  assert.notEqual((await restage.json() as { incidentId: string }).incidentId, closed.id);
  await stack.bridge.settle();
});

await stack.stop();
