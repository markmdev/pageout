import { test } from "node:test";
import assert from "node:assert/strict";
import { freshDatabase } from "./harness.ts";
import { setupTeam } from "./team.ts";
import { sid } from "../src/mock-relay/client.ts";

test("outbound and incoming calls use one voice from the first prompt through the relay", async (t) => {
  const { first, phones, hook, sim, config } = await setupTeam(t, false);
  const sample = await first("workspace/call", { purpose: "sample", phone: phones[0] });
  const welcome = await hook(-1, "", { AnsweredBy: "human" });
  const connected = await hook(-1, "/answer", { Digits: sample.code });
  const incoming = await sim.webhook("/twilio/voice", {
    AccountSid: config.twilio.accountSid,
    CallSid: sid("CA"),
    From: phones[0]!,
    To: "+14155550100",
  });
  const provider = /<ConversationRelay [^>]*ttsProvider="([^"]+)"/.exec(connected)?.[1];
  const voice = /<ConversationRelay [^>]*voice="([^"]+)"/.exec(connected)?.[1];
  assert.equal(provider, "Google");
  assert.equal(voice, "en-US-Chirp3-HD-Aoede");
  for (const xml of [welcome, incoming.body]) assert.equal(/<Say [^>]*voice="([^"]+)"/.exec(xml)?.[1], provider + "." + voice);
});

test("pickup limits initial silence independently of how long the phone rings", async (t) => {
  const { first, phones, calls } = await setupTeam(t, false);
  await first("workspace/call", { purpose: "signin", phone: phones[0] });
  const { params } = calls.at(-1)!;
  assert.equal(params.get("MachineDetection"), "Enable");
  assert.equal(params.get("MachineDetectionSilenceTimeout"), "2500");
  assert.equal(params.get("Timeout"), "30");
});

test("nine cannot accept or silence a page, including after a sample opt-out on the same number", async (t) => {
  await freshDatabase();
  const { signup, first, stranger, phones, hook, calls, bridge } = await setupTeam(t, false);
  await signup(first, 0, "create");
  const service = await first("workspace/services", { name: "Freight", health: "https://freight.example/health" });
  const page = async () => {
    const before = calls.length;
    const opened = await first("workspace/test", { service: service.id });
    assert.equal(calls.length, before + 1);
    assert.equal(calls.at(-1)!.params.get("To"), phones[0]);
    return opened.incidentId;
  };
  const id = await page();
  const greeting = await hook(-1, "", { AnsweredBy: "human" });
  const reply = await hook(-1, "/answer", { Digits: "9" });
  await first("workspace/resolve", { id });
  await page();
  const silent = await hook(-1, "", { AnsweredBy: "unknown" });
  assert.doesNotMatch(silent, /Freight|nine|press 9/i);
  assert.match(await hook(-1, "/answer", { Digits: "1" }), /ConversationRelay/);
  assert.match(greeting, /Freight needs attention/);
  assert.doesNotMatch(greeting, /nine|press 9/i);
  assert.doesNotMatch(reply, /ConversationRelay/);
  assert.equal((await bridge.db.query("SELECT FROM pageout.blocked")).rowCount, 0);
  await first("workspace/call", { purpose: "sample", phone: phones[0] });
  assert.match(await hook(-1, "", { AnsweredBy: "human" }), /nine|press 9/i);
  await hook(-1, "/answer", { Digits: "9" });
  const { invite } = await first("workspace/invite", {});
  const before = calls.length;
  for (const purpose of ["sample", "create", "join", "signin"]) {
    await stranger("workspace/call", { purpose, phone: phones[0], name: "Lee", workspace: "East", invite }, 403);
  }
  assert.equal(calls.length, before);
  await page();
});

test("alert titles cannot break the pickup XML", async (t) => {
  const { signup, first, hook } = await setupTeam(t, false);
  await signup(first, 1, "create");
  const service = await first("workspace/services", { name: "Storage", health: "https://storage.example/health" });
  const title = 'disk \u001b[31mfull\u001b[0m & <cache> "east" 📦\u0001\u000b\ufffe\uffff';
  await first(
    "hooks/" + service.id + "/alerts",
    { alerts: [{ status: "firing", fingerprint: "disk", labels: { alertname: "Disk" }, annotations: { summary: title } }] },
    201,
    service.token,
  );
  const xml = await hook(-1, "", { AnsweredBy: "human" });
  assert.doesNotMatch(xml, /[\u0001\u000b\u001b\ufffe\uffff]/u);
  assert.match(xml, /disk .*full.* &amp; &lt;cache&gt; &quot;east&quot; 📦/);
});

test("an answered sample call explains the admission limit and closes the failed dial", async (t) => {
  await freshDatabase();
  const { first, phones, hook, bridge } = await setupTeam(t, false);
  for (const { capMicros, message } of [
    { capMicros: 0, message: /daily limit/i },
    { capMicros: 6_510_000, message: /busy/i },
  ]) {
    await bridge.admissions.configurePools([{ pool: "public", capMicros, maxConcurrent: 1 }]);
    const sample = await first("workspace/call", { purpose: "sample", phone: phones[0] });
    if (capMicros) assert.ok("identity" in await bridge.issueToken(sample.incidentId, "primary-oncall", "public"));
    const active = await bridge.admissions.liveCount(sample.incidentId);
    await hook(-1, "", { AnsweredBy: "human" });
    const reply = await hook(-1, "/answer", { Digits: sample.code });
    assert.match(reply, /<Response><Say voice="[^"]+">[^<]+<\/Say><Hangup\/><\/Response>/);
    assert.match(reply, message);
    assert.equal((await bridge.db.query("SELECT state FROM pageout.dials WHERE id=$1", [sample.id])).rows[0].state, "failed");
    assert.equal(await bridge.admissions.liveCount(sample.incidentId), active);
  }
});

test("a dial-in staging checkout leaves the bridge responsive to 40 concurrent browser token requests", async (t) => {
  await freshDatabase();
  const { stack, bridge, sim, config, phones } = await setupTeam(t, false);
  const sample = await fetch(stack.bridgeUrl + "/api/workspace/sample", { method: "POST" });
  assert.equal(sample.status, 200);
  const cookie = sample.headers.get("set-cookie")!.split(";")[0]!;
  const { incidentId } = (await sample.json()) as { incidentId: string };
  await bridge.settle();
  await bridge.db.query("UPDATE pageout.incidents SET opened_at=now()-interval '1 minute' WHERE id=$1", [incidentId]);

  const staging = Promise.withResolvers<() => void>();
  stack.checkout.server.prependOnceListener("request", (_req, res) => {
    const end = res.end.bind(res);
    res.end = (body?: unknown) => {
      staging.resolve(() => end(body));
      return res;
    };
  });
  const dial = sim.webhook("/twilio/voice", {
    AccountSid: config.twilio.accountSid,
    To: "+14155550100",
    From: phones[0]!,
    CallSid: sid("CA"),
    Digits: "1",
  });
  const resume = await Promise.race([staging.promise, dial.then(() => null)]);
  assert.ok(resume, "Dial-in never staged checkout");
  const checkedOut = bridge.db.totalCount - bridge.db.idleCount;
  const signal = AbortSignal.timeout(3500);
  const requestToken = async () => {
    const response = await fetch(stack.bridgeUrl + "/api/voice-token", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ role: "primary-oncall", incidentId }),
      signal,
    });
    await response.text();
    return response.status;
  };
  const tokens = await Promise.all(Array.from({ length: 40 }, requestToken)).finally(resume);
  const reply = await dial;
  assert.equal(reply.status, 200);
  assert.match(reply.body, /<ConversationRelay /);
  assert.equal(tokens.filter((status) => status === 409 || status === 429).length, 40);
  assert.equal(checkedOut, 0);
  const page = await fetch(stack.bridgeUrl + "/api/incidents", { signal: AbortSignal.timeout(2000) });
  assert.equal(page.status, 200);
  assert.ok(Array.isArray(await page.json()));
});
