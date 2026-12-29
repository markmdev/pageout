import { test } from "node:test";
import assert from "node:assert/strict";
import { codeFrom } from "./harness.ts";
import { setupTeam } from "./team.ts";

test("changing a saved fix invalidates its pending code and allows a newly approved replacement", async (t) => {
  const { signup, first, second, bridge, answer, ask } = await setupTeam(t, false);
  await signup(first, 0, "create");
  const { invite } = await first("workspace/invite", {});
  await signup(second, 1, "join", invite);
  const { id: service } = await first("workspace/services", { name: "Dispatch", health: "https://dispatch.example/health" });
  const action = { service, kind: "fix", name: "Restart worker", url: "https://dispatch.example/original", description: "Restart the queue." };
  const old = await first("workspace/requests", action);
  await first("workspace/requests", { ...action, name: "Restore queue" });
  const sent: string[] = [];
  let editing = "",
    blocked = false;
  bridge.services.send = async (op) => {
    if (op.method === "POST") {
      const result = await second("workspace/remove", { service, kind: "request", id: editing }, 409);
      blocked = result.error === "fix_running";
      sent.push(op.url);
    }
    return { status: sent.length ? 200 : 503, text: "" };
  };
  const { incidentId } = await first("workspace/test", { service });
  const line = await answer();
  const session = bridge.relay.bySid(line.setup.callSid)!;
  const enter = async (code: string) => {
    const n = line.received.length;
    line.dtmf(code + "#");
    await line.waitForReplyEnd(n);
    await session.idle();
  };
  try {
    const initial = codeFrom(await ask(line, action.name));
    const replacement = { ...action, replace: old.id, url: "https://dispatch.example/replacement" };
    await second("workspace/requests", { ...replacement, name: "Restore queue" }, 409);
    assert.equal((await bridge.keypad.pending(incidentId))?.action, old.id);
    const saved = await second("workspace/requests", replacement);
    await enter(initial);
    assert.deepEqual(sent, []);
    assert.equal(await bridge.keypad.pending(incidentId), null);
    assert.equal((await bridge.ledger.incident(incidentId))?.stage, "diagnosing");
    await assert.rejects(
      bridge.keypad.propose({
        incidentId,
        callSid: line.setup.callSid,
        sessionId: line.setup.sessionId,
        role: "primary-oncall",
        fix: { id: old.id, name: action.name },
      }),
    );
    const removed = codeFrom(await ask(line, action.name));
    await second("workspace/remove", { service, kind: "request", id: saved.id });
    await enter(removed);
    assert.deepEqual(sent, []);
    assert.equal((await bridge.ledger.incident(incidentId))?.stage, "diagnosing");
    const latest = { ...action, url: "https://dispatch.example/final" };
    editing = (await second("workspace/requests", latest)).id;
    await enter(codeFrom(await ask(line, action.name)));
    assert.deepEqual(sent, [latest.url]);
    assert.ok(blocked);
    assert.ok((await bridge.ledger.incident(incidentId))?.resolvedAt);
  } finally {
    await line.close();
  }
});
