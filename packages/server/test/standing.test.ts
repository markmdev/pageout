import { test } from "node:test";
import assert from "node:assert/strict";
import { startStack, codeFrom, freshDatabase, freshIncident, incidentState, placeCall, waitForReconcilerLock, whileDown, type Call, type Stack } from "./harness.ts";
import { ROLES } from "../src/bridge/admission.ts";
import { BAD_RELEASE, GOOD_RELEASE } from "../src/checkout/releases.ts";
import { spokenBriefing, type Briefing } from "../src/bridge/briefing.ts";
import { standingOf, type Standing } from "../src/bridge/standing.ts";
import { STAGES, type Stage } from "../src/bridge/stages.ts";
import { judgeWindow, type RunReceipt, type Thresholds } from "../src/probe/runs.ts";

const bar: Thresholds = { maxErrorRate: 0.01, maxP99Ms: 150, minRequestsPerWindow: 100 };
const measured = (index: number, p99Ms: number, errors = 0) =>
  judgeWindow(
    { index, startedAt: "", endedAt: "", durationMs: 10_000, targetRps: 11, requests: 110, ok: 110 - errors, errors, errorRate: errors / 110, statusCounts: {}, p50Ms: 6, p95Ms: p99Ms, p99Ms, maxMs: p99Ms, releaseBefore: GOOD_RELEASE, releaseAfter: GOOD_RELEASE, sequence: "0".repeat(110) },
    bar,
    GOOD_RELEASE,
  );
const verifyRun = (id: string, windows: RunReceipt["windows"]) => {
  const receipt: RunReceipt = { id, kind: "verify", expectedRelease: GOOD_RELEASE, thresholds: bar, windows, passed: windows.every((w) => w.passed), summary: "", startedAt: "", endedAt: "" };
  return { id, kind: "verify", receipt };
};
const mark = (kind: string, detail: Record<string, unknown> = {}) => ({ kind, detail });
const briefingAt = (stage: Stage, standing: Standing): Briefing => ({ incidentId: "INC-409", service: "checkout-service", title: "", stage, openedAt: "", resolvedAt: null, diagnostics: [], cause: null, decision: null, baseline: null, standing, refusedApprovals: {}, openQuestions: [] });

await test("only an incident with nothing applied yet can take a rollback proposal, and only a failed verification can be probed again", () => {
  const allowed = (pick: (s: Standing) => boolean) => STAGES.filter((stage) => pick(standingOf(stage, [], [])));
  assert.deepEqual(allowed((s) => s.canProposeRollback), ["ingested", "diagnosing", "proposed"]);
  assert.deepEqual(allowed((s) => s.canReverify), ["verify_failed"]);
  assert.deepEqual(allowed((s) => s.canRestage), ["resolved", "verify_failed", "apply_failed", "handed_off"]);
});

await test("three windows with no failed checkout and one slow p99 are spoken as a latency miss, never as windows that had errors", () => {
  const run = verifyRun("slow", [measured(1, 155), measured(2, 76.5), measured(3, 8.1)]);
  assert.deepEqual(run.receipt.windows.map((w) => [w.errors, w.passed]), [[0, false], [0, true], [0, true]]);
  const standing = standingOf("verify_failed", [mark("rollback_applied"), mark("verify_failed", { receiptId: "slow" })], [run]);
  assert.deepEqual(standing.verification, { outcome: "missed", receiptId: "slow", windows: 3, missed: [{ window: 1, requests: 110, errors: 0, misses: [{ kind: "latency", p99Ms: 155, maxP99Ms: 150 }], text: "p99 155 ms ≥ 150 ms" }] });
  const spoken = spokenBriefing(briefingAt("verify_failed", standing));
  assert.match(spoken, /Status: rolled back, but recovery is not verified\. Nothing is resolved yet\./);
  assert.match(spoken, /After: 1 of 3 probe windows missed the bar\. Window 1: 0 of 110 checkouts failed, but p99 was 155 milliseconds, and the bar is under 150 milliseconds\./);
  assert.ok(!/had errors|windows failed/.test(spoken), spoken);
});

await test("a window that fails on checkouts is spoken with its failed count", () => {
  const run = verifyRun("errors", [measured(1, 40), measured(2, 40, 3), measured(3, 40)]);
  const spoken = spokenBriefing(briefingAt("verify_failed", standingOf("verify_failed", [mark("verify_failed", { receiptId: "errors" })], [run])));
  assert.match(spoken, /After: 1 of 3 probe windows missed the bar\. Window 2: 3 of 110 checkouts failed, and the bar is under 1 percent\./);
});

await test("a probe that stopped before finishing is its own verdict, and an older finished run is never quoted in its place", () => {
  const stale = verifyRun("earlier", [measured(1, 155), measured(2, 20), measured(3, 20)]);
  const timeline = [mark("rollback_applied"), mark("verify_failed", { receiptId: "earlier" }), mark("verify_restarted"), mark("verify_failed", { reason: "probe stream closed" })];
  const standing = standingOf("verify_failed", timeline, [stale]);
  assert.deepEqual(standing.verification, { outcome: "interrupted", reason: "probe stream closed" });
  const spoken = spokenBriefing(briefingAt("verify_failed", standing));
  assert.match(spoken, /After: The independent probe did not finish, so recovery is unknown\./);
  assert.ok(!/missed the bar|Window \d/.test(spoken), spoken);
  assert.equal(standingOf("verifying", timeline.slice(0, 3), [stale]).verification, null, "a probe that is running again has no verdict yet");
});

await test("a clean run keeps the handoff sentence the next responder hears", () => {
  const run = verifyRun("clean", [measured(1, 103), measured(2, 76.5), measured(3, 8.1)]);
  const spoken = spokenBriefing(briefingAt("resolved", standingOf("resolved", [mark("rollback_applied"), mark("verified", { receiptId: "clean" })], [run])));
  assert.match(spoken, /Status: resolved, and verified from outside\. After: all 3 probe windows were clean, 0 failures in 330 checkouts, worst p99 103 milliseconds\./);
});

let stack: Stack;
await freshDatabase();
const ROOM_FOR_EVERY_CALL = 100_000_000;
stack = await startStack({ tokenDelayMs: 1, trafficRps: 0, pools: [{ pool: "judge", capMicros: ROOM_FOR_EVERY_CALL, maxConcurrent: 3 }, { pool: "public", capMicros: ROOM_FOR_EVERY_CALL, maxConcurrent: 2 }] });

type Tally = { attempts: number; completed: number };
type ReceiptsJson = { standing: Standing | null; actuations: Tally | null; live: { incident: { stage: Stage }; liveRelease: string | null; rollback: object | null } | null };

const post = (path: string) => fetch(`${stack.bridgeUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
const snapshot = async () => (await (await fetch(`${stack.bridgeUrl}/api/incident`)).json()) as { standing: Standing; actuations: Tally; liveRelease: { release: string } };
const snapshotStanding = async () => (await snapshot()).standing;
const receipts = async () => {
  const res = await fetch(`${stack.bridgeUrl}/api/receipts`);
  assert.equal(res.status, 200, "the receipts answer");
  return (await res.json()) as ReceiptsJson;
};
const call = (role: "primary-oncall" | "secondary-responder", greeted: string | RegExp) => placeCall(stack, role, greeted);

const OFFERS_ROLLBACK = /say roll back|i propose rolling|roll checkout back/i;
const MENU = "What can you do?";
const LOCKS_READ = /Postgres (?:process \d+|shows no process)/;

async function proposeOnFreshCall() {
  const primary = await call("primary-oncall", "tell me what to check first.");
  const code = codeFrom(await primary.ask("ok roll back", "Saying it won't count."));
  return { primary, code };
}

const refusesAnotherRollback = async (line: Call, incidentId: string, expected: RegExp) => {
  assert.ok(!OFFERS_ROLLBACK.test(line.greeting), line.greeting);
  const before = await incidentState(stack, incidentId);
  const reply = await line.ask("Roll back.", expected);
  assert.ok(!/To confirm, key/.test(reply), reply);
  assert.deepEqual(await incidentState(stack, incidentId), before, "asking again opened no proposal and changed nothing");
};

await test("redialing after a verification that missed on latency: the greeting says why, offers the probe again, and does not pitch a second rollback", async () => {
  const id = await freshIncident(stack);
  const { primary, code } = await proposeOnFreshCall();
  stack.probeThresholds.maxP99Ms = 0.01;
  const verdict = await primary.key(code + "#", "Say verify and I'll probe again.");
  assert.match(verdict, /Not recovered yet\. 3 of 3 probe windows missed the bar\. Window 1: 0 of \d+ checkouts failed, but p99 was \d+ milliseconds/);
  stack.probeThresholds.maxP99Ms = 5000;
  await primary.hangUp();
  assert.equal((await incidentState(stack, id)).stage, "verify_failed");

  const standing = await snapshotStanding();
  assert.deepEqual([standing.state, standing.canProposeRollback, standing.canReverify, standing.verification?.outcome], ["not_verified", false, true, "missed"]);
  assert.deepEqual((await receipts()).standing, standing, "Receipts is served the same standing as the bridge");

  const redial = await call("primary-oncall", "Say verify and I'll probe again.");
  assert.match(redial.greeting, /Checkout was rolled back to version 2 point 14 point 1 good, but recovery is not verified\. 3 of 3 probe windows missed the bar\./);
  assert.match(redial.greeting, /0 of \d+ checkouts failed, but p99 was/);
  const menu = await redial.ask(MENU, /\S/);
  assert.ok(!OFFERS_ROLLBACK.test(menu), `after a latency miss the menu still offers a rollback: ${menu}`);
  await refusesAnotherRollback(redial, id, /Checkout is already rolled back, so there's nothing to roll back\. Say verify and I'll probe again\./);
  assert.match(await redial.ask("what's the status?", "Say verify and I'll probe again."), /but recovery is not verified\. 3 of 3 probe windows missed the bar\./);

  const from = redial.line.received.length;
  redial.line.prompt("verify again");
  await redial.line.waitForText("Probing again", 15_000, from);
  const during = await call("primary-oncall", "the independent probe is measuring recovery now.");
  assert.equal((await snapshotStanding()).state, "verifying");
  await refusesAnotherRollback(during, id, /Checkout is already rolled back and the probe is measuring, so there's nothing to roll back\./);
  await during.hangUp();
  await redial.line.waitForText("Say hand off and I'll brief the next responder.", 30_000, from);
  await stack.bridge.relay.bySid(redial.dial.callSid)!.idle();
  assert.deepEqual(await incidentState(stack, id), { stage: "resolved", proposals: ["consumed"], actuations: 1, release: GOOD_RELEASE });
  assert.deepEqual([(await snapshot()).actuations, (await receipts()).actuations], [{ attempts: 1, completed: 1 }, { attempts: 1, completed: 1 }]);
  await redial.hangUp();
});

await test("redialing after a probe that never produced a window: voice and page both say it did not finish, not that zero windows missed", async () => {
  const id = await freshIncident(stack);
  const { primary, code } = await proposeOnFreshCall();
  await whileDown(stack.probeServer, async () => {
    await primary.key(code + "#", "Say verify and I'll probe again.");
    await primary.hangUp();
    assert.equal((await incidentState(stack, id)).stage, "verify_failed");
    const standing = await snapshotStanding();
    assert.deepEqual([standing.state, standing.verification?.outcome], ["not_verified", "interrupted"]);
    assert.deepEqual((await receipts()).standing, standing, "Receipts is served the same standing as the bridge");

    const redial = await call("primary-oncall", "Say verify and I'll probe again.");
    assert.match(redial.greeting, /but recovery is not verified\. The independent probe did not finish, so recovery is unknown\. Say verify and I'll probe again\./);
    await refusesAnotherRollback(redial, id, /nothing to roll back\. Say verify and I'll probe again\./);
    await redial.hangUp();

    const secondary = await call("secondary-responder", "hand off when you have it.");
    assert.match(secondary.greeting, /Status: rolled back, but recovery is not verified\. Nothing is resolved yet\./);
    assert.match(secondary.greeting, /After: The independent probe did not finish, so recovery is unknown\./);
    await secondary.hangUp();
  });
});

await test("a rollback that fails before the release switches: one attempt, none completed, the call and both pages say it did not complete, and no second rollback is offered", async () => {
  const id = await freshIncident(stack);
  const { primary, code } = await proposeOnFreshCall();
  await whileDown(stack.checkout.server, async () => {
    const failure = await primary.key(code + "#", "Nothing is verified.");
    assert.match(failure, /The rollback did not complete: fetch failed\. I can't read checkout's release right now\. Nothing is verified\./);
    assert.ok(!/Rolled back|failed to apply|not applied/.test(failure), failure);
    await primary.hangUp();
    const unreachable = await receipts();
    assert.deepEqual([unreachable.standing?.state, unreachable.actuations, unreachable.live?.liveRelease], ["apply_failed", { attempts: 1, completed: 0 }, null], "Receipts still answers from the ledger while checkout is down");
  });
  assert.deepEqual(await incidentState(stack, id), { stage: "apply_failed", proposals: ["consumed"], actuations: 1, release: BAD_RELEASE });
  const seen = await snapshot();
  assert.deepEqual([seen.standing.state, seen.standing.canProposeRollback, seen.standing.canRestage], ["apply_failed", false, true]);
  assert.deepEqual([seen.actuations, seen.liveRelease.release], [{ attempts: 1, completed: 0 }, BAD_RELEASE]);
  const saved = await receipts();
  assert.deepEqual(saved.standing, seen.standing, "Receipts is served the same standing as the bridge");
  assert.deepEqual([saved.actuations, saved.live?.incident.stage, saved.live?.liveRelease, saved.live?.rollback], [{ attempts: 1, completed: 0 }, "apply_failed", BAD_RELEASE, null]);

  const redial = await call("primary-oncall", "right now.");
  assert.match(redial.greeting, /The keypad-confirmed rollback did not complete, so nothing is verified, and I can't open another rollback on this incident\. Checkout reports version 2 point 14 point 2 bad right now\.$/);
  await waitForReconcilerLock(stack);
  const locks = await redial.ask("Check the database locks.", LOCKS_READ);
  assert.match(locks, /checkout-reconciler from v2\.14\.2-bad, holds share row exclusive on shop\.products/);
  assert.ok(!OFFERS_ROLLBACK.test(locks), `the lock reply offers a rollback this incident cannot take: ${locks}`);
  assert.ok(!OFFERS_ROLLBACK.test(await redial.ask(MENU, /\S/)));
  await refusesAnotherRollback(redial, id, /The rollback did not complete on this incident, and I can't open another one for it\./);
  assert.match(await redial.key(code + "#", "Nothing changed."), /That code was already used once\. Nothing changed\./);
  assert.deepEqual(await incidentState(stack, id), { stage: "apply_failed", proposals: ["consumed"], actuations: 1, release: BAD_RELEASE });
  await redial.hangUp();

  const secondary = await call("secondary-responder", "hand off when you have it.");
  assert.match(secondary.greeting, /Status: the keypad-confirmed rollback did not complete\. Nothing is resolved yet\./);
  await secondary.hangUp();
});

await test("a release response lost after checkout committed the switch: the call and both pages report the release checkout serves, never that nothing was applied", async () => {
  const id = await freshIncident(stack);
  const { primary, code } = await proposeOnFreshCall();
  stack.loseNextReleaseResponse();
  const failure = await primary.key(code + "#", "Nothing is verified.");
  assert.match(failure, /The rollback did not complete: fetch failed\. Checkout reports version 2 point 14 point 1 good right now\. Nothing is verified\./);
  assert.ok(!/failed to apply|not applied/.test(failure), failure);
  await primary.hangUp();
  assert.deepEqual(await incidentState(stack, id), { stage: "apply_failed", proposals: ["consumed"], actuations: 1, release: GOOD_RELEASE });
  const seen = await snapshot();
  assert.deepEqual([seen.standing.state, seen.actuations, seen.liveRelease.release], ["apply_failed", { attempts: 1, completed: 0 }, GOOD_RELEASE]);
  const saved = await receipts();
  assert.deepEqual([saved.standing?.state, saved.actuations, saved.live?.liveRelease, saved.live?.rollback], ["apply_failed", { attempts: 1, completed: 0 }, GOOD_RELEASE, null]);
  const recorded = (await stack.bridge.db.query<{ status: string; n: number }>("SELECT status, count(*)::int AS n FROM pageout.actuations WHERE incident_id = $1 GROUP BY status", [id])).rows;
  assert.deepEqual(recorded, [{ status: "failed", n: 1 }], "the counts on both pages are the rows in Postgres");
  const failed = (await stack.bridge.ledger.timeline(id)).find((t) => t.kind === "rollback_failed")!;
  assert.deepEqual(failed.detail, { observedRelease: GOOD_RELEASE });

  const redial = await call("primary-oncall", "right now.");
  assert.match(redial.greeting, /The keypad-confirmed rollback did not complete, so nothing is verified, and I can't open another rollback on this incident\. Checkout reports version 2 point 14 point 1 good right now\.$/);
  assert.match(await redial.ask("what's the status?", "right now."), /did not complete, so nothing is verified, and I can't open another rollback on this incident\. Checkout reports version 2 point 14 point 1 good right now\.$/);
  await refusesAnotherRollback(redial, id, /The rollback did not complete on this incident, and I can't open another one for it\./);
  await redial.hangUp();
  assert.equal((await post("/api/sandbox/restage")).status, 201, "an incomplete rollback can still be restaged");
  await stack.bridge.settle();
});

await test("on an open incident the primary on-call is offered the rollback word for word, and a secondary responder is never offered one", async () => {
  const id = await freshIncident(stack);
  const reason = "That reconciler only ships in version 2 point 14 point 2 bad, so killing the process alone won't stick: it restarts.";

  const primary = await call("primary-oncall", "tell me what to check first.");
  assert.match(primary.greeting, /Based on the deploy timing, I propose rolling checkout back to version 2 point 14 point 1 good\. Say roll back and I'll give you a keypad code, or tell me what to check first\.$/);
  await waitForReconcilerLock(stack);
  const offered = await primary.ask("Check the database locks.", LOCKS_READ);
  const pid = /Postgres process (\d+),/.exec(offered)![1];
  assert.ok(offered.endsWith(`${reason} A rollback to version 2 point 14 point 1 good removes it, and I'll terminate process ${pid} as part of the rollback. Say roll back for a keypad code.`), offered);
  assert.equal(await primary.ask(MENU, /\S/), "I can check the Postgres locks, roll checkout back with a keypad code, give the status, or hand off to the next responder.");
  await primary.hangUp();

  const secondary = await call("secondary-responder", "hand off when you have it.");
  assert.ok(!OFFERS_ROLLBACK.test(secondary.greeting), secondary.greeting);
  await waitForReconcilerLock(stack);
  const locks = await secondary.ask("Check the database locks.", LOCKS_READ);
  assert.ok(locks.endsWith(`${reason} A rollback to version 2 point 14 point 1 good removes it. Only the primary on-call can approve a rollback.`), locks);
  assert.ok(!OFFERS_ROLLBACK.test(locks), `the lock reply offers the secondary a rollback: ${locks}`);
  assert.equal(await secondary.ask(MENU, /\S/), "I can check the Postgres locks, give the status, or hand off to the next responder.");
  const before = await incidentState(stack, id);
  assert.match(await secondary.ask("Roll back.", "I can brief you on what happened."), /Only the primary on-call can approve a rollback\. I can brief you on what happened\./);
  assert.deepEqual(await incidentState(stack, id), before);
  await secondary.hangUp();
});

await test("at every stage and for either role, the greeting, the menu and the lock reply offer a rollback only when asking for one gets a keypad code", async () => {
  const incident = { id: await freshIncident(stack) };
  const offeredAt: string[] = [];
  for (const stage of STAGES) {
    for (const role of ROLES) {
      await stack.bridge.ledger.pool.query("UPDATE pageout.incidents SET stage = $2 WHERE id = $1", [incident.id, stage]);
      if (stage === "handed_off") {
        const dial = await stack.sim.dialPstn(stack.config.roster[role], stack.config.judgeNumbers[0]!);
        assert.equal(dial.rejected, true, role);
        continue;
      }
      const before = (await stack.bridge.keypad.proposals(incident.id)).length;
      const line = await call(role, /\S/);
      const status = await line.ask("What's the status?", /\S/);
      assert.match(status, /^Incident /);
      assert.doesNotMatch(status, /ingested|diagnosing|proposed|apply_failed|verify_failed|handed_off|primary-oncall|secondary-responder/);
      const menu = await line.ask(MENU, /\S/);
      const locks = await line.ask("Check the database locks.", LOCKS_READ);
      await stack.bridge.ledger.pool.query("UPDATE pageout.incidents SET stage = $2 WHERE id = $1", [incident.id, stage]);
      const reply = await line.ask("Roll back.", /\S/);
      const codeIssued = /To confirm, key \d, \d, \d, \d, then pound/.test(reply);
      const opened = (await stack.bridge.keypad.proposals(incident.id)).length - before;
      const heard = `${role} at ${stage} was greeted with "${line.greeting}", told "${menu}" and "${locks}", then answered "Roll back." with "${reply}"`;
      assert.equal(opened, codeIssued ? 1 : 0, heard);
      assert.equal(OFFERS_ROLLBACK.test(line.greeting), role === "primary-oncall" && codeIssued, heard);
      assert.equal(OFFERS_ROLLBACK.test(menu), codeIssued, heard);
      assert.ok(codeIssued || !OFFERS_ROLLBACK.test(locks), heard);
      if (codeIssued) offeredAt.push(`${role} ${stage}`);
      await line.hangUp();
    }
  }
  assert.deepEqual(offeredAt, ["primary-oncall ingested", "primary-oncall diagnosing", "primary-oncall proposed"]);
});

await stack.stop();
