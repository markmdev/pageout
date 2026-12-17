import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startStack, codeFrom, freshDatabase, type Stack } from "./harness.ts";
import { voiceFromEnv } from "../src/bridge/config.ts";
import { eventForViewers } from "../src/bridge/app.ts";
import type { BusEvent } from "../src/bridge/bus.ts";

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

before(async () => {
  await freshDatabase();
  stack = await startStack({ transport: { kind: "twilio", phoneNumber: "+15005550006" }, trafficRps: 0, tokenDelayMs: 4 });
  stack.bridge.bus.subscribe((e) => events.push(e));
  await stack.fireAlert();
  await stack.bridge.settle();
});

after(async () => {
  await stack.stop();
});

test("no Twilio credentials means the local sandbox with throwaway credentials; a full set means Twilio; half a set refuses to start", () => {
  const local = voiceFromEnv({});
  assert.equal(local.transport.kind, "local");
  assert.notEqual(local.twilio.authToken, voiceFromEnv({}).twilio.authToken);
  assert.equal(voiceFromEnv({ ...TWILIO_ENV, TWILIO_AUTH_TOKEN: "", TWILIO_ACCOUNT_SID: "", TWILIO_API_KEY_SID: "", TWILIO_API_KEY_SECRET: "", TWILIO_TWIML_APP_SID: "", TWILIO_PHONE_NUMBER: "", PUBLIC_BASE_URL: "" }).transport.kind, "local");
  const live = voiceFromEnv(TWILIO_ENV);
  assert.deepEqual(live.transport, { kind: "twilio", phoneNumber: "+15005550006" });
  assert.equal(live.twilio.publicBaseUrl, "https://bridge.example");
  assert.equal(live.twilio.apiBase, "https://api.twilio.com");
  assert.throws(() => voiceFromEnv({ ...TWILIO_ENV, TWILIO_API_KEY_SECRET: "", TWILIO_PHONE_NUMBER: undefined }), /half configured\. Set TWILIO_API_KEY_SECRET, TWILIO_PHONE_NUMBER/);
});

test("on Twilio transport the page is told the real line and the local call simulator does not exist", async () => {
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
  assert.match(issued.identity, /^pageout:primary-oncall:[0-9a-f-]{36}$/);
});

test("on Twilio transport the caller hears the keypad code but the companion page only ever receives bullets", async () => {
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

test("viewers get a redacted CallSid and a setup frame stripped of phone numbers", () => {
  const callSid = `CA${"ab12".repeat(8)}`;
  const setup = eventForViewers({ type: "frame", direction: "in", callSid, role: "primary-oncall", at: 1, frame: { type: "setup", callSid, sessionId: "VX1", from: "+15005550101", to: "+15005550100", callType: "PSTN", connectionType: "initial", customParameters: { role: "primary-oncall" } } });
  assert.deepEqual(setup, { type: "frame", direction: "in", callSid: "CA…ab12", role: "primary-oncall", at: 1, frame: { type: "setup", callType: "PSTN", connectionType: "initial" } });
  const note = eventForViewers({ type: "relay_note", callSid, at: 2, note: "intent", detail: { intent: "rollback" } });
  assert.equal((note as { callSid: string }).callSid, "CA…ab12");
});
