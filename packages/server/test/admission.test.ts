import { test } from "node:test";
import assert from "node:assert/strict";
import { startStack, freshDatabase, waitUntil, type Stack } from "./harness.ts";
import { reserveMicrosFor } from "../src/bridge/admission.ts";
import { sid } from "../src/mock-relay/client.ts";
import { createServer, type Server } from "node:http";
import { close, listen, readBody } from "../src/shared/http.ts";

let stack: Stack;
const PER_CALL = reserveMicrosFor("pstn", 240);

const twilioRest: { answer: { status: number; body: string }; requests: { method: string; path: string; status: string | null }[]; server: Server } = {
  answer: { status: 200, body: "{}" },
  requests: [],
  server: createServer((req, res) => {
    readBody(req)
      .then((body) => {
        twilioRest.requests.push({ method: req.method ?? "", path: req.url ?? "", status: new URLSearchParams(body).get("Status") });
        res.writeHead(twilioRest.answer.status, { "content-type": twilioRest.answer.body.startsWith("{") ? "application/json" : "text/html" });
        res.end(twilioRest.answer.body);
      })
      .catch((error: Error) => res.destroy(error));
  }),
};
const twilioApiBase = `http://127.0.0.1:${await listen(twilioRest.server, 0)}`;

async function admit(from: string, to: string, callSid = sid("CA")) {
  const twiml = await stack.bridge.connectPhone({ incidentId: "INC-409" }, callSid, to === PUBLIC_NUMBER ? "public" : "reserved");
  return { twiml, callSid, rejected: twiml.includes("<Hangup"), from, to };
}

await freshDatabase();
stack = await startStack({ trafficRps: 0, tokenTtlSeconds: 2, transport: { kind: "twilio", phoneNumber: "+15005550100" }, twilioApiBase });
await stack.fireAlert();
await stack.bridge.settle();

async function setPools(reserved: { cap: number; max: number }, pub: { cap: number; max: number }) {
  await stack.bridge.db.query("UPDATE pageout.admissions SET status='ended', ended_at=now()-interval '25 hours'");
  await stack.bridge.db.query("UPDATE pageout.budget_pools SET reserved_micros = 0, active = 0");
  await stack.bridge.admissions.configurePools([
    { pool: "reserved", capMicros: reserved.cap, maxConcurrent: reserved.max },
    { pool: "public", capMicros: pub.cap, maxConcurrent: pub.max },
  ]);
}

const pool = async (name: string) => (await stack.bridge.admissions.pools()).find((p) => p.pool === name)!;
const PUBLIC_NUMBER = "+15005550111";

await test("a 4-minute PSTN call reserves 5 billed minutes of Voice + Relay plus the model reserve", () => {
  assert.equal(PER_CALL, 5 * (8_500 + 70_000) + 150_000);
});

await test("12 answered calls with budget for three connect three and tell nine about the daily limit", async () => {
  await setPools({ cap: 3 * PER_CALL + PER_CALL - 1, max: 50 }, { cap: 0, max: 0 });
  const dials = await Promise.all(Array.from({ length: 12 }, () => admit("+15005550199", stack.config.reservedNumbers[0]!)));
  const admitted = dials.filter((d) => !d.rejected);
  const rejected = dials.filter((d) => d.rejected);
  assert.equal(admitted.length, 3);
  assert.equal(rejected.length, 9);
  for (const d of rejected) assert.match(d.twiml, /<Say [^>]+>[^<]*daily limit[^<]*<\/Say><Hangup\/>/i);
  for (const d of admitted) assert.match(d.twiml, /<Response><Connect action=/);
  const reserved = await pool("reserved");
  assert.equal(reserved.reservedMicros, 3 * PER_CALL);
  assert.equal(reserved.active, 3);
});

await test("the concurrency bound holds under a burst even with budget to spare", async () => {
  await setPools({ cap: 0, max: 0 }, { cap: 100 * PER_CALL, max: 2 });
  const dials = await Promise.all(Array.from({ length: 8 }, () => admit("+15005550199", PUBLIC_NUMBER)));
  assert.equal(dials.filter((d) => !d.rejected).length, 2);
  for (const d of dials.filter((d) => d.rejected)) assert.match(d.twiml, /<Say [^>]+>[^<]*busy[^<]*<\/Say><Hangup\/>/i);
  assert.equal((await pool("public")).active, 2);
});

await test("an exhausted public pool never touches reserved capacity", async () => {
  await setPools({ cap: 2 * PER_CALL, max: 2 }, { cap: PER_CALL, max: 5 });
  assert.equal((await admit("+15005550199", PUBLIC_NUMBER)).rejected, false);
  assert.equal((await admit("+15005550199", PUBLIC_NUMBER)).rejected, true);
  assert.equal((await admit("+15005550199", stack.config.reservedNumbers[0]!)).rejected, false);
  assert.equal((await pool("reserved")).reservedMicros, PER_CALL);
});

await test("Twilio retrying the same CallSid is deduped: one reservation, same answer", async () => {
  await setPools({ cap: 10 * PER_CALL, max: 5 }, { cap: 0, max: 0 });
  const callSid = sid("CA");
  const [a, b] = await Promise.all([
    admit("+15005550199", stack.config.reservedNumbers[0]!, callSid),
    admit("+15005550199", stack.config.reservedNumbers[0]!, callSid),
  ]);
  assert.equal(a.twiml, b.twiml);
  assert.equal((await pool("reserved")).reservedMicros, PER_CALL);
});

await test("webhooks with a tampered or missing signature are refused before any reservation", async () => {
  await setPools({ cap: 10 * PER_CALL, max: 5 }, { cap: 0, max: 0 });
  const params = { CallSid: sid("CA"), AccountSid: stack.config.twilio.accountSid, From: "+15005550199", To: stack.config.reservedNumbers[0]! };
  const good = await stack.sim.webhook("/twilio/voice", params);
  const { signTwilioRequest } = await import("../src/bridge/twilio.ts");
  const signature = signTwilioRequest(stack.config.twilio.authToken, "https://pageout.example/twilio/voice", params);
  const tampered = await stack.sim.webhook("/twilio/voice", { ...params, CallSid: sid("CA") }, { signature });
  const missing = await fetch(`${stack.bridgeUrl}/twilio/voice`, { method: "POST", body: new URLSearchParams(params) });
  const action = await stack.sim.webhook("/twilio/connect-action", { CallSid: params.CallSid, AccountSid: params.AccountSid }, { signature });
  assert.equal(good.status, 200);
  assert.deepEqual([tampered.status, missing.status, action.status], [403, 403, 403]);
  assert.match(good.body, /Gather/);
  assert.equal((await pool("reserved")).active, 0);
});

await test("Voice SDK: the token is minted only after a reservation, binds to exactly one CallSid, and expires unused", async () => {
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
  const forged = await stack.sim.dialSdk(`pageout_primary_${"0".repeat(32)}`);
  assert.equal(forged.rejected, true);

  const unused = (await (await fetch(`${stack.bridgeUrl}/api/voice-token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ role: "secondary-responder" }) })).json()) as { identity: string };
  const third = await fetch(`${stack.bridgeUrl}/api/voice-token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ role: "primary-oncall" }) });
  assert.equal(third.status, 429);
  assert.equal(((await third.json()) as { rejected: string }).rejected, "over_concurrency");
  const row = (await stack.bridge.db.query("SELECT deadline_at FROM pageout.admissions WHERE replace(admission_id, '-', '') = $1", [unused.identity.split("_").at(-1)!])).rows[0];
  await waitUntil(stack, row.deadline_at);
  assert.equal((await stack.bridge.watchdog.sweep()).expiredTokens, 1);
  assert.equal((await pool("public")).active, 1);
  assert.equal((await stack.sim.dialSdk(unused.identity)).rejected, true);
});

await test("a browser token that is never used gives its whole reservation back, so abandoned page loads cannot drain the budget", async () => {
  const perToken = reserveMicrosFor("voice_sdk", 240);
  await setPools({ cap: 0, max: 0 }, { cap: 2 * perToken, max: 2 });
  const ask = () => fetch(`${stack.bridgeUrl}/api/voice-token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ role: "primary-oncall" }) });
  for (let round = 1; round <= 3; round++) {
    const [a, b] = await Promise.all([ask(), ask()]);
    assert.deepEqual([a.status, b.status], [200, 200], `round ${round}: both tokens are issued`);
    assert.equal((await pool("public")).reservedMicros, 2 * perToken);
    const { rows } = await stack.bridge.db.query("SELECT max(deadline_at) AS at FROM pageout.admissions WHERE status = 'token_issued'");
    await waitUntil(stack, rows[0].at);
    assert.equal((await stack.bridge.watchdog.sweep()).expiredTokens, 2);
    assert.deepEqual([(await pool("public")).reservedMicros, (await pool("public")).active], [0, 0], `round ${round}: nothing stays reserved`);
  }
  const used = (await (await ask()).json()) as { identity: string };
  const dial = await stack.sim.dialSdk(used.identity);
  assert.equal(dial.rejected, false);
  await stack.sim.connectAction(dial.callSid, "VX-used", "completed");
  assert.deepEqual([(await pool("public")).reservedMicros, (await pool("public")).active], [74_000, 0], "one started minute of Voice SDK and Relay");
});

await test("a completed call settles elapsed voice and recorded model spend exactly once while other lines stay reserved", async () => {
  await setPools({ cap: 2 * PER_CALL, max: 3 }, { cap: 0, max: 0 });
  const dial = () => admit("+15005550199", stack.config.reservedNumbers[0]!);
  const [first, second] = await Promise.all([dial(), dial()]);
  assert.equal((await dial()).rejected, true);
  await stack.bridge.db.query("UPDATE pageout.admissions SET admitted_at = now() - interval '65 seconds' WHERE call_sid = $1", [first.callSid]);
  await stack.bridge.db.query(
    `INSERT INTO pageout.llm_calls (id, incident_id, call_sid, model, reserved_micros, outcome, cost_micros)
     VALUES ('completed-turn', 'INC-409', $1, 'test', 2000, 'completed', 1234)`, [first.callSid],
  );
  await Promise.all([1, 2].map(() => stack.sim.connectAction(first.callSid, "VX-done", "completed")));
  const paid = 2 * 78_500 + 1234;
  const reserved = await pool("reserved");
  assert.deepEqual([reserved.active, reserved.reservedMicros], [1, PER_CALL + paid]);
  assert.equal((await stack.bridge.admissions.byCallSid(first.callSid))?.reservedMicros, paid);
  assert.equal((await stack.bridge.admissions.byCallSid(second.callSid))?.reservedMicros, PER_CALL);
  assert.equal((await dial()).rejected, true);
  await stack.sim.connectAction(second.callSid, "VX-done", "completed");
  assert.equal((await dial()).rejected, false);
});

await test("the watchdog frees the line when Twilio says the call already ended (400 code 21220, or 404), and survives a non-JSON 502", async () => {
  await setPools({ cap: 10 * PER_CALL, max: 1 }, { cap: 0, max: 0 });
  const dial = await admit("+15005550199", stack.config.reservedNumbers[0]!);
  assert.equal(dial.rejected, false);
  assert.equal((await admit("+15005550199", stack.config.reservedNumbers[0]!)).rejected, true, "the only line is taken");
  await stack.bridge.db.query("UPDATE pageout.admissions SET deadline_at = clock_timestamp() - interval '1 minute' WHERE call_sid = $1", [dial.callSid]);

  twilioRest.answer = { status: 502, body: "<html>Bad Gateway</html>" };
  const outage = await stack.bridge.watchdog.sweep();
  assert.deepEqual(outage.completed, []);
  assert.equal(outage.failed.length, 1);
  assert.match(outage.failed[0]!.error, /answered 502/);
  assert.equal((await pool("reserved")).active, 1, "a call Twilio could not confirm stays reserved for the next sweep");

  twilioRest.answer = { status: 400, body: JSON.stringify({ code: 21220, message: "Call is not in-progress. Cannot redirect.", status: 400 }) };
  const swept = await stack.bridge.watchdog.sweep();
  assert.deepEqual([swept.completed, swept.failed], [[dial.callSid], []]);
  const row = (await stack.bridge.db.query("SELECT status, end_reason FROM pageout.admissions WHERE call_sid = $1", [dial.callSid])).rows[0];
  assert.deepEqual(row, { status: "ended", end_reason: "watchdog_already_ended" });
  assert.equal((await pool("reserved")).active, 0);
  const next = await admit("+15005550199", stack.config.reservedNumbers[0]!);
  assert.equal(next.rejected, false, "the next caller is admitted");

  await stack.bridge.db.query("UPDATE pageout.admissions SET deadline_at = clock_timestamp() - interval '1 minute' WHERE call_sid = $1", [next.callSid]);
  twilioRest.answer = { status: 404, body: JSON.stringify({ code: 20404, message: "The requested resource was not found", status: 404 }) };
  assert.deepEqual((await stack.bridge.watchdog.sweep()).completed, [next.callSid]);
  assert.equal((await pool("reserved")).active, 0);
  assert.equal(twilioRest.requests.length, 3);
  assert.ok(twilioRest.requests.every((r) => r.method === "POST" && r.status === "completed" && /\/Calls\/CA\w+\.json$/.test(r.path)));
});

function dialIn(callSid = sid("CA")) {
  return stack.sim.webhook("/twilio/voice", {
    AccountSid: stack.config.twilio.accountSid,
    CallSid: callSid,
    To: stack.config.reservedNumbers[0]!,
    From: PUBLIC_NUMBER,
    Digits: "1",
  });
}

for (const { reason, cap, max, message } of [
  { reason: "over_budget", cap: PER_CALL - 1, max: 2, message: /daily limit/i },
  { reason: "over_concurrency", cap: 2 * PER_CALL, max: 1, message: /busy/i },
]) {
  await test(`dial-in after pressing one explains ${reason} without staging a fault or opening an incident`, async () => {
    await setPools({ cap: 0, max: 0 }, { cap, max });
    if (reason === "over_concurrency") assert.ok("identity" in await stack.bridge.issueToken("INC-409", "primary-oncall", "public"));
    const capacity = await pool("public");
    const version = () => fetch(stack.checkoutUrl + "/version").then((res) => res.json());
    const before = await version();
    const incident = await stack.bridge.ledger.latestIncident();
    const callSid = sid("CA");
    const { status, body } = await dialIn(callSid);
    assert.equal(status, 200);
    assert.match(body, /<Response><Say voice="[^"]+">[^<]+<\/Say><Hangup\/><\/Response>/);
    assert.match(body, message);
    assert.deepEqual(await version(), before);
    assert.deepEqual(await stack.bridge.ledger.latestIncident(), incident);
    assert.equal(await stack.bridge.admissions.byCallSid(callSid), null);
    assert.deepEqual(await pool("public"), capacity);
  });
}

await test("a burst of dial-ins starts one sample and a retry reuses its incident", async () => {
  await setPools({ cap: 0, max: 0 }, { cap: 2 * PER_CALL, max: 2 });
  const attempts = await Promise.all(Array.from({ length: 25 }, async () => {
    const callSid = sid("CA");
    const { body } = await dialIn(callSid);
    return { callSid, body };
  }));
  const connected = attempts.filter((d) => d.body.includes("<ConversationRelay"));
  assert.equal(connected.length, 1);
  assert.equal(attempts.filter((d) => /<Say [^>]+>[^<]+<\/Say><Hangup\/>/.test(d.body)).length, 24);
  const { callSid, body } = connected[0]!;
  const incident = await stack.bridge.ledger.latestIncident();
  assert.equal(incident?.id, (await stack.bridge.admissions.byCallSid(callSid))?.incidentId);
  assert.equal((await dialIn(callSid)).body, body);
  assert.match((await dialIn()).body, /<Say [^>]+>[^<]+<\/Say><Hangup\/>/);
  assert.equal((await stack.bridge.ledger.latestIncident())?.id, incident?.id);
  assert.equal((await pool("public")).active, 1);
});

await stack.stop();
await close(twilioRest.server);
