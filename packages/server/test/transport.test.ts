import { test } from "node:test";
import assert from "node:assert/strict";
import { startStack, codeFrom, freshDatabase, viewerEvents, type Stack } from "./harness.ts";
import { voiceFromEnv } from "../src/bridge/config.ts";
import { eventForViewers } from "../src/bridge/app.ts";
import type { BusEvent } from "../src/bridge/bus.ts";
import { signTwilioRequest } from "../src/bridge/twilio.ts";

const TWILIO_ENV = {
  TWILIO_ACCOUNT_SID: `AC${"1".repeat(32)}`,
  TWILIO_AUTH_TOKEN: "t".repeat(32),
  TWILIO_API_KEY_SID: `SK${"2".repeat(32)}`,
  TWILIO_API_KEY_SECRET: "s".repeat(32),
  TWILIO_TWIML_APP_SID: `AP${"3".repeat(32)}`,
  TWILIO_PHONE_NUMBER: "+15005550006",
  PUBLIC_BASE_URL: "https://bridge.example/",
};

let stack: Stack;
const events: BusEvent[] = [];

await freshDatabase();
stack = await startStack({ transport: { kind: "twilio", phoneNumber: "+15005550006" }, trafficRps: 0, tokenDelayMs: 4 });
stack.bridge.bus.subscribe((e) => events.push(e));
await stack.fireAlert();
await stack.bridge.settle();

await test("no Twilio credentials means the local sandbox with throwaway credentials; a full set means Twilio; half a set refuses to start", () => {
  const local = voiceFromEnv({});
  assert.equal(local.transport.kind, "local");
  assert.notEqual(local.twilio.authToken, voiceFromEnv({}).twilio.authToken);
  assert.equal(voiceFromEnv({ ...TWILIO_ENV, TWILIO_AUTH_TOKEN: "", TWILIO_ACCOUNT_SID: "", TWILIO_API_KEY_SID: "", TWILIO_API_KEY_SECRET: "", TWILIO_TWIML_APP_SID: "", TWILIO_PHONE_NUMBER: "", PUBLIC_BASE_URL: "" }).transport.kind, "local");
  const live = voiceFromEnv(TWILIO_ENV);
  assert.deepEqual(live.transport, { kind: "twilio", phoneNumber: "+15005550006" });
  assert.equal(live.twilio.publicBaseUrl, "https://bridge.example");
  assert.equal(live.twilio.apiBase, "https://api.twilio.com");
  const sdkOnly = voiceFromEnv({ ...TWILIO_ENV, TWILIO_PHONE_NUMBER: undefined });
  assert.deepEqual(sdkOnly.transport, { kind: "twilio", phoneNumber: null });
  assert.throws(() => voiceFromEnv({ ...TWILIO_ENV, TWILIO_API_KEY_SECRET: "", TWILIO_PHONE_NUMBER: undefined }), /half configured\. Set TWILIO_API_KEY_SECRET\b/);
  assert.throws(() => voiceFromEnv({ TWILIO_PHONE_NUMBER: "+15005550006" }), /half configured\. Set TWILIO_ACCOUNT_SID/);
  for (const url of ["http://bridge.example", "bridge.example", "wss://bridge.example"]) assert.throws(() => voiceFromEnv({ ...TWILIO_ENV, PUBLIC_BASE_URL: url }), /PUBLIC_BASE_URL must be an https:\/\/ URL/, url);
  assert.equal(voiceFromEnv({ ...TWILIO_ENV, PUBLIC_BASE_URL: "https://bridge.example/pageout/" }).twilio.publicBaseUrl, "https://bridge.example/pageout");
});

await test("a webhook's query string is part of what Twilio signed: a signature for one query does not pass with another", async () => {
  const params = { CallSid: `CA${"9".repeat(32)}`, AccountSid: stack.config.twilio.accountSid, SessionStatus: "completed" };
  const signature = signTwilioRequest(stack.config.twilio.authToken, "https://pageout.example/twilio/connect-action?attempt=1", params);
  const post = (query: string) => fetch(`${stack.bridgeUrl}/twilio/connect-action${query}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signature }, body: new URLSearchParams(params) });
  assert.deepEqual([(await post("?attempt=1")).status, (await post("?attempt=2")).status, (await post("")).status], [200, 403, 403]);
});

await test("on Twilio transport the page is told the real line and the local call simulator does not exist", async () => {
  const config = (await (await fetch(`${stack.bridgeUrl}/api/config`)).json()) as { transport: string; phoneNumber: string | null; probe: { rps: number } };
  assert.equal(config.transport, "twilio");
  assert.equal(config.phoneNumber, "+15005550006");
  assert.equal(stack.bridge.local, null);
  const simulated = await fetch(`${stack.bridgeUrl}/api/local/calls`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ role: "primary-oncall" }) });
  assert.equal(simulated.status, 404);
  const token = await fetch(`${stack.bridgeUrl}/api/voice-token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ role: "primary-oncall" }) });
  assert.equal(token.status, 200);
  const issued = (await token.json()) as { token: string; identity: string; pool: string };
  assert.equal(issued.pool, "public");
  assert.match(issued.identity, /^pageout_primary_[0-9a-f]{32}$/);
  assert.match(issued.identity, /^[a-zA-Z0-9_]+$/, "Voice identities may only hold letters, digits and underscores");
  const secondary = (await (await fetch(`${stack.bridgeUrl}/api/voice-token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ role: "secondary-responder" }) })).json()) as { identity: string };
  assert.match(secondary.identity, /^pageout_secondary_[0-9a-f]{32}$/);
  const dial = await stack.sim.dialSdk(issued.identity);
  assert.match(dial.twiml, /<Connect action=/);
  assert.equal(dial.parameters.role, "primary-oncall");
  await stack.sim.connectAction(dial.callSid, "VX-identity", "completed");
  await stack.bridge.db.query("UPDATE pageout.admissions SET status = 'ended' WHERE status <> 'ended'");
  await stack.bridge.db.query("UPDATE pageout.budget_pools SET active = 0");
});

await test("on Twilio transport the caller hears the keypad code but the companion page only ever receives bullets", async () => {
  const dial = await stack.sim.dialPstn(stack.config.roster["primary-oncall"], stack.config.judgeNumbers[0]!);
  const primary = await stack.sim.openRelay(dial);
  await primary.waitForText("tell me what to check first.");
  const mark = primary.received.length;
  const from = events.length;
  primary.prompt("roll back");
  await primary.waitForText("Saying it won't count.", 10_000, mark);
  await primary.waitForReplyEnd(mark);
  const code = codeFrom(primary.texts(mark));
  assert.match(code, /^\d{4}$/);
  const shown = events
    .slice(from)
    .filter((e): e is Extract<BusEvent, { type: "frame" }> => e.type === "frame" && e.direction === "out")
    .map((e) => (e.frame as { token?: string }).token ?? "")
    .join("");
  assert.match(shown, /To confirm, key •, •, •, •, then pound\. The code expires in 60 seconds\./);
  assert.ok(!shown.includes(code.split("").join(", ")));
  await primary.close();
  await stack.sim.connectAction(dial.callSid, primary.setup.sessionId, "completed");
});

await test("on Twilio transport no viewer of /api/events ever receives a code digit: not on the proposal, a repeat, keyed digits, or the echo of stray digits", async () => {
  const earlierPrompts = events.filter((e) => e.type === "frame" && e.direction === "out" && (e.frame as { token?: string }).token === "confirm, ").length;
  const viewer = await viewerEvents(stack);
  const dial = await stack.sim.dialPstn(stack.config.roster["primary-oncall"], stack.config.judgeNumbers[0]!);
  const primary = await stack.sim.openRelay(dial);
  await primary.waitForText("tell me what to check first.");

  let mark = primary.received.length;
  primary.dtmf("1357#");
  await primary.waitForText("Nothing is waiting for a code", 5_000, mark);
  assert.match(primary.texts(mark), /Got 1 3 5 7\./, "the caller still hears their own digits");

  mark = primary.received.length;
  primary.prompt("roll back");
  await primary.waitForText("Saying it won't count.", 10_000, mark);
  await primary.waitForReplyEnd(mark);
  const code = codeFrom(primary.texts(mark));

  mark = primary.received.length;
  primary.prompt("say that again");
  await primary.waitForText("Saying it won't count.", 10_000, mark);
  await primary.waitForReplyEnd(mark);
  assert.equal(codeFrom(primary.texts(mark)), code, "the caller hears the same code again");

  mark = primary.received.length;
  primary.dtmf(code + "#");
  await primary.waitForText("Confirmed.", 10_000, mark);
  await primary.waitForText(/Say (hand off|verify)/, 30_000, mark);
  await stack.bridge.relay.bySid(dial.callSid)!.idle();
  await primary.close();
  await stack.sim.connectAction(dial.callSid, primary.setup.sessionId, "completed");
  await viewer.close();

  const frames = viewer.events.filter((e) => e.type === "frame") as { direction: string; frame: { type: string; token?: string; digit?: string } }[];
  const keyed = frames.filter((f) => f.direction === "in" && f.frame.type === "dtmf").map((f) => f.frame.digit);
  assert.deepEqual(keyed, ["•", "•", "•", "•", "#", "•", "•", "•", "•", "#"], "keyed digits reach viewers as bullets, only the pound is real");
  const spoken = frames.filter((f) => f.direction === "out" && f.frame.type === "text").map((f) => f.frame.token ?? "").join("");
  const prompts = spoken.match(/To confirm, key [^.]*\./g) ?? [];
  assert.equal(prompts.length, earlierPrompts + 2, "the proposal and its repeat both reach viewers, after the replay of the earlier call");
  assert.ok(prompts.every((p) => p === "To confirm, key •, •, •, •, then pound."), prompts.join(" | "));
  assert.match(spoken, /Got • • • •\. Nothing is waiting for a code/);
  assert.ok(!spoken.includes(code.split("").join(", ")), "the spoken code never reaches viewers");
  assert.ok(!/key \d/.test(spoken) && !/Got \d/.test(spoken));
  assert.ok(!/"digit":"\d"/.test(viewer.text()), "no raw keyed digit anywhere in the event stream");
});

await test("the goodbye is played out before the call ends: end waits for Twilio to report the agent has stopped speaking", async () => {
  const dial = await stack.sim.dialPstn(stack.config.roster["primary-oncall"], stack.config.judgeNumbers[0]!);
  const caller = await stack.sim.openRelay(dial);
  await caller.waitForReplyEnd(0);
  const mark = caller.received.length;
  caller.prompt("that's all, hand off");
  await caller.waitForText("Goodbye.", 10_000, mark);
  await caller.waitForReplyEnd(mark);
  const lastTokenAt = caller.received.at(-1)!.at;
  caller.info("agentSpeaking", "on");
  await assert.rejects(caller.waitForEnd(900), /timed out/, "no end while Twilio is still speaking the goodbye");
  const quietAt = performance.now();
  caller.info("agentSpeaking", "off");
  await caller.waitForEnd(3_000);
  const endAt = caller.received.find((r) => r.frame.type === "end")!.at;
  assert.ok(endAt - lastTokenAt >= 900, `end came ${Math.round(endAt - lastTokenAt)} ms after the last token`);
  assert.ok(endAt - quietAt >= 200 && endAt - quietAt < 1000, `end came ${Math.round(endAt - quietAt)} ms after the agent went quiet`);
  await stack.sim.connectAction(dial.callSid, caller.setup.sessionId, "ended");
  await caller.close();
});

await test("with no speaker events at all, end still waits for the time the goodbye takes to say, and no longer", async () => {
  const dial = await stack.sim.dialPstn(stack.config.roster["primary-oncall"], stack.config.judgeNumbers[0]!);
  const caller = await stack.sim.openRelay(dial);
  await caller.waitForReplyEnd(0);
  const mark = caller.received.length;
  caller.prompt("that's all, hand off");
  await caller.waitForText("Goodbye.", 10_000, mark);
  await caller.waitForReplyEnd(mark);
  const lastTokenAt = caller.received.at(-1)!.at;
  await caller.waitForEnd(8_000);
  const waited = caller.received.find((r) => r.frame.type === "end")!.at - lastTokenAt;
  assert.ok(waited >= 5_500 && waited < 6_800, `end came ${Math.round(waited)} ms after the last token`);
  await stack.sim.connectAction(dial.callSid, caller.setup.sessionId, "ended");
  await caller.close();
});

await test("viewers get a redacted CallSid and a setup frame stripped of phone numbers", () => {
  const callSid = `CA${"ab12".repeat(8)}`;
  const setup = eventForViewers({ type: "frame", incidentId: "INC-409", direction: "in", callSid, role: "primary-oncall", at: 1, frame: { type: "setup", callSid, sessionId: "VX1", from: "+15005550101", to: "+15005550100", callType: "PSTN", connectionType: "initial", customParameters: { role: "primary-oncall" } } });
  assert.deepEqual(setup, { type: "frame", incidentId: "INC-409", direction: "in", callSid: "CA…ab12", role: "primary-oncall", at: 1, frame: { type: "setup", callType: "PSTN", connectionType: "initial" } });
  const note = eventForViewers({ type: "relay_note", incidentId: "INC-409", callSid, at: 2, note: "intent", detail: { intent: "rollback" } });
  assert.equal((note as { callSid: string }).callSid, "CA…ab12");
});

await stack.stop();
