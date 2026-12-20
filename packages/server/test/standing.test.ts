import { test } from "node:test";
import assert from "node:assert/strict";
import { startStack, codeFrom, freshDatabase, incidentState, type Stack } from "./harness.ts";
import { BAD_RELEASE, GOOD_RELEASE } from "../src/checkout/releases.ts";
import { spokenBriefing, type Briefing } from "../src/bridge/briefing.ts";
import { standingOf, type Standing } from "../src/bridge/standing.ts";
import { STAGES, type Stage } from "../src/bridge/stages.ts";
import { judgeWindow, type RunReceipt, type Thresholds } from "../src/probe/runs.ts";
import { listen } from "../src/shared/http.ts";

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
stack = await startStack({ tokenDelayMs: 1, trafficRps: 0 });

const post = (path: string) => fetch(`${stack.bridgeUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
const snapshotStanding = async () => ((await (await fetch(`${stack.bridgeUrl}/api/incident`)).json()) as { standing: Standing }).standing;

async function call(role: "primary-oncall" | "secondary-responder", greeted: string | RegExp) {
  const dial = await stack.sim.dialPstn(stack.config.roster[role], stack.config.judgeNumbers[0]!);
  const line = await stack.sim.openRelay(dial);
  await line.waitForText(greeted, 15_000);
  await line.waitForReplyEnd(0);
  const hangUp = async () => {
    await line.close();
    await stack.sim.connectAction(dial.callSid, line.setup.sessionId, "completed");
  };
  const ask = async (text: string, until: string | RegExp, timeoutMs = 15_000) => {
    const from = line.received.length;
    line.prompt(text);
    await line.waitForText(until, timeoutMs, from);
    await line.waitForReplyEnd(from);
    return line.texts(from);
  };
  const key = async (digits: string, until: string | RegExp, timeoutMs = 30_000) => {
    const from = line.received.length;
    line.dtmf(digits);
    await line.waitForText(until, timeoutMs, from);
    await stack.bridge.relay.bySid(dial.callSid)!.idle();
    return line.texts(from);
  };
  return { dial, line, greeting: line.texts(), hangUp, ask, key };
}

async function proposeOnFreshCall() {
  const primary = await call("primary-oncall", "tell me what to check first.");
  const code = codeFrom(await primary.ask("ok roll back", "Saying it won't count."));
  return { primary, code };
}

const refusesAnotherRollback = async (line: Awaited<ReturnType<typeof call>>, incidentId: string, expected: RegExp) => {
  assert.ok(!/say roll back|i propose rolling/i.test(line.greeting), line.greeting);
  const before = await incidentState(stack, incidentId);
  const reply = await line.ask("Roll back.", expected);
  assert.ok(!/To confirm, key/.test(reply), reply);
  assert.deepEqual(await incidentState(stack, incidentId), before, "asking again opened no proposal and changed nothing");
};

await test("redialing after a verification that missed on latency: the greeting says why, offers the probe again, and does not pitch a second rollback", async () => {
  await stack.injectFault();
  await stack.fireAlert();
  await stack.bridge.settle();
  const { primary, code } = await proposeOnFreshCall();
  stack.probeThresholds.maxP99Ms = 0.01;
  const verdict = await primary.key(code + "#", "Say verify and I'll probe again.");
  assert.match(verdict, /Not recovered yet\. 3 of 3 probe windows missed the bar\. Window 1: 0 of \d+ checkouts failed, but p99 was \d+ milliseconds/);
  await primary.hangUp();
  assert.equal((await incidentState(stack)).stage, "verify_failed");

  const standing = await snapshotStanding();
  assert.deepEqual([standing.state, standing.canProposeRollback, standing.canReverify, standing.verification?.outcome], ["not_verified", false, true, "missed"]);

  const redial = await call("primary-oncall", "Say verify and I'll probe again.");
  assert.match(redial.greeting, /Checkout was rolled back to version 2 point 14 point 1 good, but recovery is not verified\. 3 of 3 probe windows missed the bar\./);
  assert.match(redial.greeting, /0 of \d+ checkouts failed, but p99 was/);
  await refusesAnotherRollback(redial, "INC-409", /Checkout is already rolled back, so there's nothing to roll back\. Say verify and I'll probe again\./);
  assert.match(await redial.ask("what's the status?", "Say verify and I'll probe again."), /but recovery is not verified\. 3 of 3 probe windows missed the bar\./);

  stack.probeThresholds.maxP99Ms = 5000;
  const from = redial.line.received.length;
  redial.line.prompt("verify again");
  await redial.line.waitForText("Probing again", 15_000, from);
  const during = await call("primary-oncall", "the independent probe is measuring recovery now.");
  assert.equal((await snapshotStanding()).state, "verifying");
  await refusesAnotherRollback(during, "INC-409", /Checkout is already rolled back and the probe is measuring, so there's nothing to roll back\./);
  await during.hangUp();
  await redial.line.waitForText("Say hand off and I'll brief the next responder.", 30_000, from);
  await stack.bridge.relay.bySid(redial.dial.callSid)!.idle();
  assert.deepEqual(await incidentState(stack), { stage: "resolved", proposals: ["consumed"], actuations: 1, release: GOOD_RELEASE });
  await redial.hangUp();
});

await test("redialing after a probe that never produced a window: voice and page both say it did not finish, not that zero windows missed", async () => {
  assert.equal((await post("/api/sandbox/restage")).status, 201);
  await stack.bridge.settle();
  const { primary, code } = await proposeOnFreshCall();
  const listening = stack.probeServer.address() as { port: number };
  await new Promise<void>((resolve) => {
    stack.probeServer.close(() => resolve());
    stack.probeServer.closeAllConnections();
  });
  await primary.key(code + "#", "Say verify and I'll probe again.");
  await primary.hangUp();
  assert.equal((await incidentState(stack, "INC-410")).stage, "verify_failed");
  const standing = await snapshotStanding();
  assert.deepEqual([standing.state, standing.verification?.outcome], ["not_verified", "interrupted"]);

  const redial = await call("primary-oncall", "Say verify and I'll probe again.");
  assert.match(redial.greeting, /but recovery is not verified\. The independent probe did not finish, so recovery is unknown\. Say verify and I'll probe again\./);
  await refusesAnotherRollback(redial, "INC-410", /nothing to roll back\. Say verify and I'll probe again\./);
  await redial.hangUp();

  const secondary = await call("secondary-responder", "hand off when you have it.");
  assert.match(secondary.greeting, /Status: rolled back, but recovery is not verified\. Nothing is resolved yet\./);
  assert.match(secondary.greeting, /After: The independent probe did not finish, so recovery is unknown\./);
  await secondary.hangUp();
  await new Promise<void>((resolve) => stack.probeServer.listen(listening.port, "127.0.0.1", () => resolve()));
});

await test("redialing after a rollback that failed to apply: the greeting says it failed, a second rollback is not offered or opened, and stray digits change nothing", async () => {
  assert.equal((await post("/api/sandbox/restage")).status, 201);
  await stack.bridge.settle();
  const { primary, code } = await proposeOnFreshCall();
  const listening = stack.checkout.server.address() as { port: number };
  await new Promise<void>((resolve) => {
    stack.checkout.server.close(() => resolve());
    stack.checkout.server.closeAllConnections();
  });
  const failure = await primary.key(code + "#", "The rollback failed");
  assert.ok(!/Rolled back/.test(failure), failure);
  await primary.hangUp();
  assert.equal(await listen(stack.checkout.server, listening.port), listening.port);
  assert.deepEqual(await incidentState(stack, "INC-411"), { stage: "apply_failed", proposals: ["consumed"], actuations: 1, release: BAD_RELEASE });
  const standing = await snapshotStanding();
  assert.deepEqual([standing.state, standing.canProposeRollback, standing.canRestage], ["apply_failed", false, true]);

  const redial = await call("primary-oncall", "on this incident.");
  assert.match(redial.greeting, /The keypad-confirmed rollback failed to apply, so nothing is verified, and I can't open another rollback on this incident\./);
  await refusesAnotherRollback(redial, "INC-411", /The rollback already failed to apply on this incident, and I can't open another one for it\./);
  assert.match(await redial.key(code + "#", "Nothing changed."), /That code was already used once\. Nothing changed\./);
  assert.deepEqual(await incidentState(stack, "INC-411"), { stage: "apply_failed", proposals: ["consumed"], actuations: 1, release: BAD_RELEASE });
  await redial.hangUp();
  assert.equal((await post("/api/sandbox/restage")).status, 201, "a failed application can still be restaged");
  await stack.bridge.settle();
});

await test("at every stage the greeting offers a rollback exactly when asking for one gets a keypad code", async () => {
  const incident = (await stack.bridge.ledger.latestIncident())!;
  const offeredAt: Stage[] = [];
  for (const stage of STAGES) {
    await stack.bridge.ledger.pool.query("UPDATE pageout.incidents SET stage = $2 WHERE id = $1", [incident.id, stage]);
    const before = (await stack.bridge.keypad.proposals(incident.id)).length;
    const line = await call("primary-oncall", /\S/);
    const reply = await line.ask("Roll back.", /\S/);
    await stack.bridge.relay.bySid(line.dial.callSid)!.idle();
    const offered = /say roll back|i propose rolling/i.test(line.greeting);
    const codeIssued = /To confirm, key \d, \d, \d, \d, then pound/.test(reply);
    const opened = (await stack.bridge.keypad.proposals(incident.id)).length - before;
    assert.equal(opened, codeIssued ? 1 : 0, `${stage}: ${reply}`);
    assert.equal(offered, codeIssued, `${stage} greeted with "${line.greeting}" and answered "Roll back." with "${reply}"`);
    if (offered) offeredAt.push(stage);
    await line.hangUp();
  }
  assert.deepEqual(offeredAt, ["ingested", "diagnosing", "proposed"]);
});

await stack.stop();
