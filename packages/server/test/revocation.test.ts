import { test } from "node:test";
import assert from "node:assert/strict";
import { setupTeam } from "./team.ts";

test("removing a responder disconnects live input and refuses reconnection even when the provider cannot hang up", async (t) => {
  const { signup, first, second, bridge, calls, answer, ask, phones } = await setupTeam(t, false);
  await signup(first, 0, "create");
  const { invite } = await first("workspace/invite", {});
  const team = await signup(second, 1, "join", invite);
  const service = await second("workspace/services", { name: "Dispatch", health: "https://dispatch.example/health" });
  await second("workspace/requests", {
    service: service.id,
    kind: "fix",
    name: "Restart worker",
    url: "https://dispatch.example/restore",
    description: "Restart the queue.",
  });
  const { incidentId } = await second("workspace/test", { service: service.id });
  const line = await answer();
  const sid = line.setup.callSid;
  const session = bridge.relay.bySid(sid)!;
  try {
    await ask(line, "Restart worker");
    assert.ok(await bridge.keypad.pending(incidentId));
    let attempted = false;
    bridge.phones.control.complete = async () => {
      attempted = true;
      throw new Error("provider unavailable");
    };
    await second("workspace/remove", { kind: "member", id: team.order[0] });
    assert.ok(attempted);
    assert.equal((await bridge.admissions.byCallSid(sid))?.status, "ended");
    assert.equal(await bridge.keypad.pending(incidentId), null);
    assert.equal(bridge.relay.bySid(sid), undefined);
    assert.equal(calls.at(-1)!.params.get("To"), phones[1]);
    if (line.socketOpen) {
      const start = line.received.length;
      line.prompt("Close the incident");
      await line.waitFor(() => !line.socketOpen || line.received.length > start, 2000, "revocation");
    }
    assert.equal((await bridge.ledger.incident(incidentId))?.resolvedAt, null);
    assert.ok(session.ended);
    assert.equal(await line.waitForClose(), 1000);
    await line.reconnect();
    assert.equal(await line.waitForClose(), 1008);
  } finally {
    await line.close();
  }
});
