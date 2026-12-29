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
  const { signup, first, phones, hook, calls, bridge } = await setupTeam(t, false);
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
  await first("workspace/call", { purpose: "sample", phone: phones[0] }, 403);
  await page();
});
