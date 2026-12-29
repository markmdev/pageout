import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { startStack, codeFrom, freshDatabase, wrongCode, type Stack } from "./harness.ts";
import { BAD_RELEASE, GOOD_RELEASE } from "../src/checkout/releases.ts";
import type { Receipt } from "../src/bridge/receipt.ts";
import type { MockRelayClient } from "../src/mock-relay/client.ts";
import type { Dial } from "../src/mock-relay/twilio-sim.ts";

let stack: Stack;
let dial: Dial;
let primary: MockRelayClient;
let code = "";

const post = (path: string, body: unknown = {}) => fetch(`${stack.bridgeUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const json = async <T>(res: Response) => (await res.json()) as T;

await freshDatabase();
stack = await startStack({ tokenDelayMs: 4, trafficRps: 20 });

await test("staging the fault deploys the bad release and opens the incident through the signed alert intake", async () => {
  const staged = await post("/api/sandbox/restage");
  assert.equal(staged.status, 201);
  assert.deepEqual(await json(staged), { incidentId: "INC-409" });
  const version = await json<{ release: string }>(await fetch(`${stack.checkoutUrl}/version`));
  assert.equal(version.release, BAD_RELEASE);
  const kinds = (await stack.bridge.ledger.timeline("INC-409")).map((t) => t.kind);
  assert.deepEqual(kinds.slice(0, 2).sort(), ["alert_ingested", "fault_staged"]);
  const again = await post("/api/sandbox/restage");
  assert.equal(again.status, 409);
  assert.deepEqual(await json(again), { error: "incident_in_progress" });
  await stack.bridge.settle();
});

await test("storefront traffic is served as real per-request samples, resumable by sequence number", async () => {
  const readTraffic = async () => json<{ stats: { rps: number }; samples: { seq: number; ok: boolean }[] }>(await fetch(`${stack.bridgeUrl}/api/traffic?after=0`));
  const deadline = Date.now() + 5000;
  let first = await readTraffic();
  while (first.samples.length <= 20 && Date.now() < deadline) {
    await delay(50);
    first = await readTraffic();
  }
  assert.equal(first.stats.rps, 20);
  assert.ok(first.samples.length > 20, `only ${first.samples.length} samples`);
  assert.ok(first.samples.some((s) => !s.ok), "the bad release produced failed checkouts");
  const last = first.samples.at(-1)!.seq;
  const next = await json<{ samples: { seq: number }[] }>(await fetch(`${stack.bridgeUrl}/api/traffic?after=${last}`));
  assert.ok(next.samples.every((s) => s.seq > last));
});

await test("the receipt for a walked incident carries real probe sequences, timings, refusals and reservations, and no CallSid or code", async () => {
  dial = await stack.sim.dialPstn(stack.config.roster["primary-oncall"], stack.config.judgeNumbers[0]!);
  primary = await stack.sim.openRelay(dial);
  await primary.waitForText("I propose rolling checkout back");
  primary.interrupt();
  let mark = primary.received.length;
  primary.prompt("Hold on, check the Postgres locks before rolling back");
  await primary.waitForText("Say roll back for a keypad code.", 10_000, mark);
  mark = primary.received.length;
  primary.prompt("ok roll back");
  await primary.waitForText("Saying it won't count.", 10_000, mark);
  await primary.waitForReplyEnd(mark);
  code = codeFrom(primary.texts(mark));
  mark = primary.received.length;
  primary.dtmf(wrongCode(code) + "#");
  await primary.waitForText("That code doesn't match", 5_000, mark);
  await post("/api/incidents/INC-409/approve");
  mark = primary.received.length;
  primary.dtmf(code + "#");
  await primary.waitForText("Say hand off and I'll brief the next responder.", 30_000, mark);
  await stack.bridge.relay.bySid(dial.callSid)!.idle();

  const res = await fetch(`${stack.bridgeUrl}/api/receipts`);
  const body = await res.text();
  assert.equal(res.status, 200, `${body} ${stack.logs.slice(-3).join(" | ")}`);
  const receipt = (JSON.parse(body) as { live: Receipt }).live;
  assert.equal(receipt.transport, "local");
  assert.equal(receipt.incident.stage, "resolved");
  const base = receipt.baseline!.windows[0]!;
  assert.equal(base.sequence.length, base.requests);
  assert.equal([...base.sequence].filter((c) => c === "1").length, base.errors);
  assert.equal(base.releaseBefore, BAD_RELEASE);
  assert.equal(receipt.verify!.windows.length, 3);
  for (const w of receipt.verify!.windows) assert.deepEqual([w.sequence, w.releaseAfter], ["0".repeat(w.requests), GOOD_RELEASE]);
  assert.equal(receipt.rollback!.actuations, 1);
  assert.ok(receipt.rollback!.keypadToAppliedMs! > 0 && receipt.rollback!.keypadToAppliedMs! < 5000);
  const probedMs = receipt.verify!.windows.reduce((total, w) => total + w.durationMs, 0);
  assert.ok(receipt.rollback!.keypadToVerifiedMs! >= probedMs - receipt.verify!.windows.length, "keypad to verified spans all three probe windows, to the rounded millisecond");
  assert.deepEqual(receipt.refusals.map((r) => `${r.channel}:${r.reason}`), ["relay_dtmf:wrong_code", "http_ui:POST /approve from the web UI"]);
  assert.equal(receipt.acceptedConfirmations, 1);
  assert.equal(receipt.voice.interrupts.length, 1);
  assert.equal(receipt.voice.interrupts[0]!.activeReply, true);
  assert.deepEqual(receipt.voice.turns.map((t) => t.intent), ["check_locks", "rollback"]);
  assert.ok(receipt.voice.turns.every((t) => t.firstTokenMs >= 0 && t.firstTokenMs < 2000));
  assert.deepEqual(receipt.planner, { mode: "deterministic" }, "with no model key the planner is the deterministic router");
  assert.equal(receipt.calls.length, 1);
  assert.deepEqual([receipt.calls[0]!.route, receipt.calls[0]!.pool, receipt.calls[0]!.reservedMicros], ["pstn", "Dedicated review capacity", 542_500]);
  assert.ok(!body.includes(dial.callSid), "no full CallSid in the receipt");
  assert.ok(!body.includes(code.split("").join(", ")) && !body.includes(code.split("").join(" ")), "no keypad code in the receipt");
});

await test("restaging waits for the call to end, then opens a fresh incident with its own baseline and a clean event replay", async () => {
  const busy = await post("/api/sandbox/restage");
  assert.deepEqual([busy.status, await json(busy)], [409, { error: "call_in_progress" }]);
  primary.prompt("that's all, hand off");
  const end = await primary.waitForEnd();
  await stack.sim.connectAction(dial.callSid, primary.setup.sessionId, "ended", end.handoffData);
  await primary.close();
  let deploys = 0;
  stack.checkout.server.prependListener("request", (req, res) => {
    if (req.url !== "/admin/release" || ++deploys !== 1) return;
    const end = res.end.bind(res);
    res.end = (body?: unknown) => {
      setTimeout(() => end(body), 75);
      return res;
    };
  });
  const attempts = await Promise.all([1, 2].map(() => post("/api/sandbox/restage", { incidentId: "INC-409" })));
  assert.deepEqual(attempts.map((r) => r.status).sort(), [201, 409]);
  assert.equal(deploys, 1);
  const staged = attempts.find((r) => r.ok)!;
  assert.deepEqual([staged.status, await json(staged)], [201, { incidentId: "INC-410" }]);
  assert.equal((await post("/api/sandbox/restage", { incidentId: "INC-409" })).status, 409);
  assert.deepEqual((await stack.bridge.ledger.visibleIncidents()).map((i) => i.id), ["INC-410", "INC-409"]);
  assert.equal((await json<{ release: string }>(await fetch(`${stack.checkoutUrl}/version`))).release, BAD_RELEASE);
  const previous = await json<{ incident: { superseded: boolean }; traffic: unknown; liveRelease: unknown; standing: { canRestage: boolean } }>(await fetch(stack.bridgeUrl + "/api/incident?incidentId=INC-409"));
  assert.deepEqual([previous.incident.superseded, previous.traffic, previous.liveRelease, previous.standing.canRestage], [true, null, null, false]);
  assert.deepEqual(await json(await fetch(stack.bridgeUrl + "/api/traffic?incidentId=INC-409")), { stats: null, samples: [] });
  assert.equal((await post("/api/local/calls", { incidentId: "INC-409", role: "primary-oncall" })).status, 409);
  const old = await json<{ live: Receipt }>(await fetch(stack.bridgeUrl + "/api/receipts?incidentId=INC-409"));
  assert.equal(old.live.liveRelease, null);
  assert.equal(old.live.verify?.windows.at(-1)?.releaseAfter, GOOD_RELEASE);
  assert.deepEqual(stack.bridge.bus.replay("INC-410")[0], { ...stack.bridge.bus.replay("INC-410")[0], type: "incident_opened", incidentId: "INC-410" });
  await stack.bridge.settle();
  const snapshot = (await stack.bridge.snapshot()) as { incident: { id: string; stage: string }; receipts: { kind: string }[]; actuations: { attempts: number; completed: number } };
  assert.deepEqual([snapshot.incident.id, snapshot.incident.stage, snapshot.actuations], ["INC-410", "ingested", { attempts: 0, completed: 0 }]);
  assert.deepEqual(snapshot.receipts.map((r) => r.kind), ["baseline"]);
  const fresh = await stack.sim.dialPstn(stack.config.roster["primary-oncall"], stack.config.judgeNumbers[0]!);
  const next = await stack.sim.openRelay(fresh);
  await next.waitForText("tell me what to check first.");
  const mark = next.received.length;
  next.dtmf(code + "#");
  await next.waitForText("Nothing is waiting for a code", 5_000, mark);
  assert.deepEqual(await stack.bridge.actuator.tally("INC-410"), { attempts: 0, completed: 0 });
  await next.close();
  await stack.sim.connectAction(fresh.callSid, next.setup.sessionId, "completed");
});

await stack.stop();
