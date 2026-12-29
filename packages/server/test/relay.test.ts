import { test } from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import { startStack, freshDatabase, waitUntil, type Stack } from "./harness.ts";
import { MockRelayClient, sid } from "../src/mock-relay/client.ts";
import { redactSid, signTwilioRequest } from "../src/bridge/twilio.ts";
import type { BusEvent } from "../src/bridge/bus.ts";

let stack: Stack;
const events: BusEvent[] = [];

await freshDatabase();
stack = await startStack({ maxCallSeconds: 6, softCutoffMs: 2500, watchdogGraceSeconds: 1, tokenDelayMs: 20, trafficRps: 0 });
stack.bridge.bus.subscribe((e) => events.push(e));
await stack.fireAlert();
await stack.bridge.settle();

function busEvent(match: (e: BusEvent) => boolean, timeoutMs = 3000): Promise<BusEvent> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      stop();
      reject(new Error("timed out waiting for bus event"));
    }, timeoutMs);
    const stop = stack.bridge.bus.subscribe((e) => {
      if (!match(e)) return;
      clearTimeout(timer);
      stop();
      resolve(e);
    });
  });
}

const relayUrls = () => ({ localRelayUrl: stack.bridgeUrl.replace("http", "ws") + "/relay", publicRelayUrl: "wss://pageout.example/relay", authToken: stack.config.twilio.authToken });

async function primaryCall() {
  const dial = await stack.sim.dialPstn(stack.config.roster["primary-oncall"], stack.config.reservedNumbers[0]!);
  return { dial, client: await stack.sim.openRelay(dial) };
}

await test("the WebSocket upgrade needs a valid X-Twilio-Signature over the public wss URL", async () => {
  await assert.rejects(MockRelayClient.connect({ ...relayUrls(), signature: "bm90LXZhbGlk" }), /answered 403/);
  await assert.rejects(MockRelayClient.connect({ ...relayUrls(), signature: signTwilioRequest("wrong-token", "wss://pageout.example/relay", {}) }), /answered 403/);
  await assert.rejects(
    new Promise((resolve, reject) => {
      const ws = new WebSocket(relayUrls().localRelayUrl);
      ws.once("open", resolve);
      ws.once("unexpected-response", (_q, res) => reject(new Error(`answered ${res.statusCode}`)));
    }),
    /answered 403/,
  );
  assert.equal(stack.bridge.relay.stats.unsignedUpgrades, 3);
});

await test("a setup for a call that was never admitted, or another account, is closed with 1008", async () => {
  const stranger = await MockRelayClient.connect(relayUrls());
  stranger.sendSetup({ callSid: sid("CA"), accountSid: stack.config.twilio.accountSid, from: "+15005550199", to: "+15005550100" });
  assert.equal(await stranger.waitForClose(), 1008);
  const { dial } = { dial: await stack.sim.dialPstn("+15005550199", "+15005550100") };
  const wrongAccount = await MockRelayClient.connect(relayUrls());
  wrongAccount.sendSetup({ callSid: dial.callSid, accountSid: "AC" + "b".repeat(32), from: dial.from, to: dial.to });
  assert.equal(await wrongAccount.waitForClose(), 1008);
  assert.equal(stack.bridge.relay.stats.rejectedSetups, 2);
  await stack.sim.connectAction(dial.callSid, "VX-none", "failed");
});

await test("torn, malformed, early and unknown frames are ignored without touching state; partial prompts never trigger a turn", async () => {
  const dial = await stack.sim.dialPstn(stack.config.roster["primary-oncall"], stack.config.reservedNumbers[0]!);
  const client = await MockRelayClient.connect(relayUrls());
  const before = { ...stack.bridge.relay.stats };
  client.dtmf("1");
  client.raw('{"type":"prompt","voicePrompt":"roll ba');
  client.raw('{"type":"teleport"}');
  client.sendSetup({ callSid: dial.callSid, accountSid: stack.config.twilio.accountSid, from: dial.from, to: dial.to, customParameters: dial.parameters });
  client.sendSetup({ callSid: dial.callSid, accountSid: stack.config.twilio.accountSid, from: dial.from, to: dial.to });
  await client.waitForReplyEnd(0);
  assert.equal(stack.bridge.relay.stats.framesBeforeSetup, before.framesBeforeSetup + 1);
  assert.equal(stack.bridge.relay.stats.malformedFrames, before.malformedFrames + 2);
  assert.equal(stack.bridge.relay.stats.duplicateSetups, before.duplicateSetups + 1);
  const mark = client.received.length;
  for (const partial of ["roll", "roll back", "roll back now"]) client.send({ type: "prompt", voicePrompt: partial, lang: "en-US", last: false });
  client.info("agentSpeaking", { isSpeaking: false });
  client.info("tokensPlayed", { count: 3 });
  client.info("configUpdated", { session: { ttsLanguage: "en-US" } });
  client.prompt("what's the status");
  await client.waitForReplyEnd(mark);
  assert.match(client.texts(mark), /^Incident 4 0 9 is open and waiting for action\./);
  assert.doesNotMatch(client.texts(mark), /ingested/);
  assert.equal((await stack.bridge.keypad.proposals("INC-409")).length, 0);
  await client.close();
  await stack.sim.connectAction(dial.callSid, client.setup.sessionId, "completed");
});

await test("interrupt stops token streaming at once: no stale tokens, no side effects, next turn starts clean", async () => {
  const { dial, client } = await primaryCall();
  await client.waitFor(()=>client.received.length>=6,3000,"greeting tokens");
  const noted = busEvent((e) => e.type === "relay_note" && e.note === "interrupt_cancelled_reply" && e.callSid === dial.callSid);
  const { utterance, tokensBefore } = client.interrupt();
  const cut = await noted;
  const session = stack.bridge.relay.bySid(dial.callSid)!;
  const metric = session.metrics.interrupts[0]!;
  const frames = events.filter((e): e is Extract<BusEvent, { type: "frame" }> => e.type === "frame" && e.callSid === dial.callSid);
  const interruptAt = frames.findLast((e) => e.direction === "in" && (e.frame as { type: string }).type === "interrupt")!.at;
  const lateTokens = frames.filter((e) => e.direction === "out" && e.at > interruptAt && (e.frame as { type: string }).type === "text");
  assert.equal(metric.activeReply, true);
  assert.equal(metric.utteranceUntilInterrupt, utterance);
  assert.equal(metric.stoppedAt, null);
  assert.ok(cut.type === "relay_note" && cut.detail?.cancelMs === null);
  await session.idle();
  const interrupted = (await stack.bridge.ledger.timeline(session.incidentId)).find((e) => e.kind === "interrupt" && e.callSid === dial.callSid);
  assert.equal(interrupted?.summary, "The caller cut in. PageOut stopped.");
  assert.equal(interrupted?.detail.cancelMs, null);
  assert.equal((await stack.bridge.receipts()).live?.voice.interrupts.at(-1)?.cancelMs, null);
  assert.equal(lateTokens.length, 0);
  assert.equal(session.metrics.staleTokens, 0);
  assert.ok(client.received.length - tokensBefore <= 1, "at most one token was already in flight");
  assert.ok(!client.received.some(({ frame }) => frame.type === "text" && frame.last), "the cancelled greeting never finished");
  assert.ok(utterance.length > 0);
  assert.equal((await stack.bridge.keypad.proposals("INC-409")).length, 0);
  const mark = client.received.length;
  client.prompt("what's the status");
  await client.waitForReplyEnd(mark);
  assert.match(client.texts(mark), /^Incident 4 0 9/);
  await client.close();
  await stack.sim.connectAction(dial.callSid, client.setup.sessionId, "completed");
});

await test("keypad digits during active speech cut the speech and are still delivered in order", async () => {
  const { dial, client } = await primaryCall();
  await client.waitFor(() => client.received.some(({ frame }) => frame.type === "text" && !frame.last), 3000, "speech to start");
  const mark = client.received.length;
  client.dtmf("42#");
  await client.waitForText("Got 4 2. Nothing is waiting for a code", 5000, mark);
  assert.ok(events.some((e) => e.type === "relay_note" && e.callSid === dial.callSid && e.note === "speech_cut_by_keypad"));
  await client.close();
  await stack.sim.connectAction(dial.callSid, client.setup.sessionId, "completed");
});

await test("the app ends the call before the cap: end + handoffData, then <Connect action> answers <Hangup/>", async () => {
  const { dial, client } = await primaryCall();
  const end = await client.waitForEnd(10_000);
  assert.deepEqual(JSON.parse(end.handoffData!), { reason: "time_limit", incidentId: "INC-409" });
  assert.match(client.texts(), /We're at this call's time limit\./);
  const action = await stack.sim.connectAction(dial.callSid, client.setup.sessionId, "ended", end.handoffData);
  assert.equal(action.status, 200);
  assert.equal(action.body, '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
  const admission = (await stack.bridge.admissions.byCallSid(dial.callSid))!;
  assert.equal(admission.status, "ended");
  const ended = (await stack.bridge.db.query("SELECT end_reason FROM pageout.admissions WHERE call_sid = $1", [dial.callSid])).rows[0];
  assert.equal(ended.end_reason, "connect_action:ended");
  await client.close();
});

await test("if the socket dies, the watchdog completes the original CallSid over the Calls REST API", async () => {
  const { dial, client } = await primaryCall();
  await client.waitForReplyEnd(0);
  const asked = client.received.length;
  client.prompt("roll back");
  await client.waitForText("Saying it won't count.", 5_000, asked);
  assert.equal((await stack.bridge.keypad.pending("INC-409"))!.callSid, dial.callSid);
  await client.drop();
  const admission = (await stack.bridge.admissions.byCallSid(dial.callSid))!;
  await waitUntil(stack, new Date(admission.deadlineAt.getTime() + 1000));
  const swept = await stack.bridge.watchdog.sweep();
  assert.ok(swept.completed.includes(dial.callSid));
  const update = stack.sim.restUpdates.find((u) => u.callSid === dial.callSid)!;
  assert.deepEqual({ status: update.status, authorized: update.authorized, accountSid: update.accountSid }, { status: "completed", authorized: true, accountSid: stack.config.twilio.accountSid });
  assert.equal((await stack.bridge.admissions.byCallSid(dial.callSid))!.status, "ended");
  assert.equal(await stack.bridge.keypad.pending("INC-409"), null, "the dead call's pending proposal is cleared with it");
  assert.equal((await stack.bridge.keypad.proposals("INC-409")).at(-1)!.status, "cleared_call_ended");
  assert.equal((await stack.bridge.watchdog.sweep()).completed.length, 0);
});

await test("a War Room that opens or reloads mid-call gets the call's transcript so far", async () => {
  const { dial, client } = await primaryCall();
  await client.waitForReplyEnd(0);
  const res = await fetch(`${stack.bridgeUrl}/api/events`);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  const replayed: BusEvent[] = [];
  const shown = redactSid(dial.callSid);
  while (!replayed.some((e) => e.type === "frame" && e.direction === "out" && e.callSid === shown)) {
    const { value, done } = await reader.read();
    assert.equal(done, false, "event stream closed before the transcript replayed");
    seen += decoder.decode(value, { stream: true });
    const blocks = seen.split("\n\n");
    seen = blocks.pop()!;
    for (const block of blocks) if (block.startsWith("data: ")) replayed.push(JSON.parse(block.slice(6)) as BusEvent);
  }
  await reader.cancel();
  const setup = replayed.find((e) => e.type === "frame" && e.direction === "in" && e.callSid === shown);
  assert.ok(setup, "the setup frame was replayed before the agent's reply");
  assert.ok(!JSON.stringify(replayed).includes(dial.callSid), "viewers never receive a full CallSid");
  assert.ok(!JSON.stringify(replayed).includes(dial.from), "viewers never receive the caller's number");
  await client.close();
});

await stack.stop();
