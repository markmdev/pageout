import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import assert from "node:assert/strict";
import { setupTeam } from "./team.ts";

test("a group keeps one rotation until the last open alert closes or a teammate answers", async (t) => {
  const { signup, first, second, bridge, calls, stopped, hook, answer, phones, sim } = await setupTeam(t, false);
  await signup(first, 0, "create");
  await signup(second, 1, "join", (await first("workspace/invite", {})).invite);
  const service = await first("workspace/services", { name: "Dispatch", health: "https://dispatch.example/health" });
  const send = (groupKey: string, firing: string[], resolved: string[] = [], expected = 200) =>
    first(
      "hooks/" + service.id + "/alerts",
      {
        groupKey,
        status: firing.length ? "firing" : "resolved",
        alerts: [...firing, ...resolved].map((fingerprint) => ({
          fingerprint,
          status: firing.includes(fingerprint) ? "firing" : "resolved",
          labels: { alertname: "Alert " + fingerprint },
        })),
      },
      expected,
      service.token,
    );
  const canceled = async (index: number) => {
    const sid = calls[index]!.sid;
    const deadline = Date.now() + 2000;
    while (!stopped.has(sid) && Date.now() < deadline) await delay(10);
    assert.equal(stopped.get(sid), "canceled");
  };
  const before = calls.length;
  const { incidents } = await send("warehouse", ["one", "two"], [], 201);
  const lead = incidents[0]!.incidentId,
    other = incidents[1]!.incidentId;
  await hook(before, "", { AnsweredBy: "human" });
  await send("warehouse", ["two"], ["one"]);
  await send("warehouse", ["two"]);
  assert.ok((await bridge.ledger.incident(lead))?.resolvedAt);
  assert.equal((await bridge.ledger.incident(other))?.resolvedAt, null);
  assert.equal(calls.length, before + 1);
  assert.ok(!stopped.has(calls[before]!.sid));
  await hook(before, "/answer", {});
  assert.equal(calls.length, before + 2);
  assert.equal(calls.at(-1)!.params.get("To"), phones[1]);
  const line = await answer();
  try {
    assert.equal((await bridge.admissions.byCallSid(line.setup.callSid))?.incidentId, other);
    assert.match(line.texts(), /Alert two/);
  } finally {
    await line.close();
    await sim.connectAction(line.setup.callSid, line.setup.sessionId, "completed");
  }
  const next = await send("billing", ["three", "four"], [], 201);
  const mark = calls.length - 1;
  await send("billing", ["three", "four", "five"], [], 201);
  assert.equal(calls.length, mark + 1);
  const token = await second("voice-token", { incidentId: next.incidents[1]!.incidentId, role: "primary-oncall" });
  const dial = await sim.dialSdk(token.identity);
  const browser = await sim.openRelay(dial);
  try {
    await browser.waitForReplyEnd(0);
    await canceled(mark);
    await hook(mark, "/status", { CallStatus: "no-answer" });
    assert.equal(calls.length, mark + 1);
  } finally {
    await browser.close();
    await sim.connectAction(dial.callSid, browser.setup.sessionId, "completed");
  }
  await send("support", ["six", "seven"], [], 201);
  const final = calls.length - 1;
  await send("support", [], ["six", "seven"]);
  await hook(final, "/status", { CallStatus: "no-answer" });
  assert.equal(calls.length, final + 1);
  await canceled(final);
});
