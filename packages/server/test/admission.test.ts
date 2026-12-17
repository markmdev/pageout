import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startStack, freshDatabase, waitUntil, type Stack } from "./harness.ts";
import { reserveMicrosFor } from "../src/bridge/admission.ts";
import { sid } from "../src/mock-relay/client.ts";

let stack: Stack;
const PER_CALL = reserveMicrosFor("pstn", 240);

before(async () => {
  await freshDatabase();
  stack = await startStack({ trafficRps: 0, tokenTtlSeconds: 2, transport: { kind: "twilio", phoneNumber: "+15005550100" } });
  await stack.fireAlert();
  await stack.bridge.settle();
});

after(async () => {
  await stack.stop();
});

async function setPools(judge: { cap: number; max: number }, pub: { cap: number; max: number }) {
  await stack.bridge.db.query("UPDATE pageout.admissions SET status = 'ended' WHERE status <> 'ended'");
  await stack.bridge.db.query("UPDATE pageout.budget_pools SET reserved_micros = 0, active = 0");
  await stack.bridge.admissions.configurePools([
    { pool: "judge", capMicros: judge.cap, maxConcurrent: judge.max },
    { pool: "public", capMicros: pub.cap, maxConcurrent: pub.max },
  ]);
}

const pool = async (name: string) => (await stack.bridge.admissions.pools()).find((p) => p.pool === name)!;
const PUBLIC_NUMBER = "+15005550111";

test("a 4-minute PSTN call reserves 5 billed minutes of Voice + Relay plus the model reserve", () => {
  assert.equal(PER_CALL, 5 * (8_500 + 70_000) + 150_000);
});

test("12 simultaneous calls against room for exactly 3: three get Relay TwiML, nine get <Reject reason=\"busy\"/> as the first verb", async () => {
  await setPools({ cap: 3 * PER_CALL + PER_CALL - 1, max: 50 }, { cap: 0, max: 0 });
  const dials = await Promise.all(Array.from({ length: 12 }, () => stack.sim.dialPstn("+15005550199", stack.config.judgeNumbers[0]!)));
  const admitted = dials.filter((d) => !d.rejected);
  const rejected = dials.filter((d) => d.rejected);
  assert.equal(admitted.length, 3);
  assert.equal(rejected.length, 9);
  for (const d of rejected) assert.equal(d.twiml, '<?xml version="1.0" encoding="UTF-8"?><Response><Reject reason="busy"/></Response>');
  for (const d of admitted) assert.match(d.twiml, /<Response><Connect action=/);
  const judge = await pool("judge");
  assert.equal(judge.reservedMicros, 3 * PER_CALL);
  assert.equal(judge.active, 3);
});

test("the concurrency bound holds under a burst even with budget to spare", async () => {
  await setPools({ cap: 0, max: 0 }, { cap: 100 * PER_CALL, max: 2 });
  const dials = await Promise.all(Array.from({ length: 8 }, () => stack.sim.dialPstn("+15005550199", PUBLIC_NUMBER)));
  assert.equal(dials.filter((d) => !d.rejected).length, 2);
  assert.equal((await pool("public")).active, 2);
});

test("an exhausted public pool never touches judge capacity", async () => {
  await setPools({ cap: 2 * PER_CALL, max: 2 }, { cap: PER_CALL, max: 5 });
  assert.equal((await stack.sim.dialPstn("+15005550199", PUBLIC_NUMBER)).rejected, false);
  assert.equal((await stack.sim.dialPstn("+15005550199", PUBLIC_NUMBER)).rejected, true);
  assert.equal((await stack.sim.dialPstn("+15005550199", stack.config.judgeNumbers[0]!)).rejected, false);
  assert.equal((await pool("judge")).reservedMicros, PER_CALL);
});

test("Twilio retrying the same CallSid is deduped: one reservation, same answer", async () => {
  await setPools({ cap: 10 * PER_CALL, max: 5 }, { cap: 0, max: 0 });
  const callSid = sid("CA");
  const [a, b] = await Promise.all([
    stack.sim.dialPstn("+15005550199", stack.config.judgeNumbers[0]!, callSid),
    stack.sim.dialPstn("+15005550199", stack.config.judgeNumbers[0]!, callSid),
  ]);
  assert.equal(a.twiml, b.twiml);
  assert.equal((await pool("judge")).reservedMicros, PER_CALL);
});

test("webhooks with a tampered or missing signature are refused before any reservation", async () => {
  await setPools({ cap: 10 * PER_CALL, max: 5 }, { cap: 0, max: 0 });
  const params = { CallSid: sid("CA"), AccountSid: stack.config.twilio.accountSid, From: "+15005550199", To: stack.config.judgeNumbers[0]! };
  const good = await stack.sim.webhook("/twilio/voice", params);
  const { signTwilioRequest } = await import("../src/bridge/twilio.ts");
  const signature = signTwilioRequest(stack.config.twilio.authToken, "https://pageout.example/twilio/voice", params);
  const tampered = await stack.sim.webhook("/twilio/voice", { ...params, CallSid: sid("CA") }, { signature });
  const missing = await fetch(`${stack.bridgeUrl}/twilio/voice`, { method: "POST", body: new URLSearchParams(params) });
  const action = await stack.sim.webhook("/twilio/connect-action", { CallSid: params.CallSid, AccountSid: params.AccountSid }, { signature });
  assert.equal(good.status, 200);
  assert.deepEqual([tampered.status, missing.status, action.status], [403, 403, 403]);
  assert.equal((await pool("judge")).active, 1);
});

test("Voice SDK: the token is minted only after a reservation, binds to exactly one CallSid, and expires unused", async () => {
  await setPools({ cap: 0, max: 0 }, { cap: 3 * reserveMicrosFor("voice_sdk", 240), max: 2 });
  const res = await fetch(`${stack.bridgeUrl}/api/voice-token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ role: "primary-oncall" }) });
  assert.equal(res.status, 200);
  const issued = (await res.json()) as { token: string; identity: string; pool: string };
  const claims = JSON.parse(Buffer.from(issued.token.split(".")[1]!, "base64url").toString());
  assert.equal(claims.grants.identity, issued.identity);
  assert.equal(claims.grants.voice.outgoing.application_sid, stack.config.twilio.twimlAppSid);
  assert.equal(claims.grants.voice.incoming?.allow ?? false, false);
  assert.equal(claims.exp - claims.iat, 2);
  assert.equal(issued.pool, "public");
  assert.equal((await pool("public")).active, 1);

  const first = await stack.sim.dialSdk(issued.identity);
  assert.match(first.twiml, /<Connect action=/);
  const reuse = await stack.sim.dialSdk(issued.identity);
  assert.equal(reuse.rejected, true);
  const forged = await stack.sim.dialSdk("pageout:primary-oncall:00000000-0000-0000-0000-000000000000");
  assert.equal(forged.rejected, true);

  const unused = (await (await fetch(`${stack.bridgeUrl}/api/voice-token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ role: "secondary-responder" }) })).json()) as { identity: string };
  const third = await fetch(`${stack.bridgeUrl}/api/voice-token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ role: "primary-oncall" }) });
  assert.equal(third.status, 429);
  assert.equal(((await third.json()) as { rejected: string }).rejected, "over_concurrency");
  const admissionId = unused.identity.split(":").at(-1)!;
  const row = (await stack.bridge.db.query("SELECT deadline_at FROM pageout.admissions WHERE admission_id = $1", [admissionId])).rows[0];
  await waitUntil(row.deadline_at);
  assert.equal((await stack.bridge.watchdog.sweep()).expiredTokens, 1);
  assert.equal((await pool("public")).active, 1);
  assert.equal((await stack.sim.dialSdk(unused.identity)).rejected, true);
});
