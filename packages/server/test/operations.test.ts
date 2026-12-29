import { test } from "node:test";
import assert from "node:assert/strict";
import { codeFrom } from "./harness.ts";
import { setupTeam } from "./team.ts";
import { reserveMicrosFor } from "../src/bridge/admission.ts";
import { sid } from "../src/mock-relay/client.ts";
import { privateText } from "../src/bridge/services.ts";

test("ordinary metrics survive credential filtering", () => {
  const text = privateText("1250 ms, port 5432, workers: 1842. Passcode is 7296. OTP: 3571. +1 (415) 555-0117. token=hidden");
  assert.match(text, /1250 ms.*5432.*1842/);
  assert.doesNotMatch(text, /7296|3571|415|hidden/);
});
test("operating a team pager", async (t) => {
  const { first, second, stranger, signup, bridge, config, calls, hook, answer, ask, stub, sim, phones } = await setupTeam(t);
  const { db, ledger, admissions, services } = bridge;
  await signup(first, 0, "create");
  const { invite } = await first("workspace/invite", {});
  const team = await signup(second, 1, "join", invite);
  const service = await first("workspace/services", {
    name: "Dispatch",
    health: "https://dispatch.example/health",
    runbook: "If port 5432 fails restart worker 1207.",
  });
  const createRequest = (kind: string, name: string) =>
    first("workspace/requests", { service: service.id, kind, name, url: "https://dispatch.example/" + kind, description: "Check the queue." });
  const fix = await createRequest("fix", "Restart worker");
  const check = await createRequest("check", "Queue depth");
  const send = (names: string[], status = "firing", expected = 201) =>
    first(
      "hooks/" + service.id + "/alerts",
      { status, alerts: names.map((fingerprint) => ({ fingerprint, status, labels: { alertname: "Dispatch lag is 1250 ms" } })) },
      expected,
      service.token,
    );
  const open = async (name: string) => (await send([name])).incidents[0]!.incidentId;
  async function disconnect(line: Awaited<ReturnType<typeof answer>>) {
    await line.close();
    await sim.connectAction(line.setup.callSid, line.setup.sessionId, "completed");
  }
  await t.test("legacy checkout pages stay out of new visitors’ workspaces", async () => {
    await ledger.openIncident({ service: "checkout-service", fingerprint: "legacy", title: "Old checkout", severity: "sev2", suspectRelease: null });
    assert.equal((await stranger("workspace")).incidents.length, 0);
  });
  await t.test("resolved alerts close only the matching incident and allow another page", async () => {
    const a = await open("monitor"),
      b = await open("other");
    await send(["monitor"], "resolved", 200);
    assert.ok((await ledger.incident(a))?.resolvedAt);
    assert.equal((await ledger.incident(b))?.resolvedAt, null);
    const before = calls.length;
    assert.notEqual(await open("monitor"), a);
    assert.equal(calls.length, before + 1);
  });
  await t.test("teammates can close a hand fix from the workspace", async () => {
    const id = await open("manual");
    await stranger("workspace/resolve", { id }, 401);
    await second("workspace/resolve", { id });
    assert.ok((await ledger.incident(id))?.resolvedAt);
    assert.notEqual(await open("manual"), id);
  });
  await t.test("spoken resolution cancels pending approval and permits a fresh alert", async () => {
    const id = await open("voice");
    const line = await answer();
    try {
      await ask(line, "restart worker");
      assert.ok(await bridge.keypad.pending(id));
      await ask(line, "I fixed it, close the incident");
      assert.ok((await ledger.incident(id))?.resolvedAt);
      assert.equal(await bridge.keypad.pending(id), null);
      assert.notEqual(await open("voice"), id);
    } finally {
      await disconnect(line);
    }
  });
  await t.test("an alert group records every firing and calls each person once", async () => {
    const before = calls.length;
    const batch = Array.from({ length: 8 }, (_, i) => "group-" + i);
    assert.equal((await send(batch)).incidents.length, 8);
    await send(batch, "firing", 200);
    assert.equal(calls.length, before + 1);
    await hook(-1, "", { AnsweredBy: "machine_start" });
    await hook(-1, "/status", { CallStatus: "busy" });
    assert.deepEqual(
      calls.slice(before).map((c) => c.params.get("To")),
      phones.slice(0, 2),
    );
  });
  config.limits.number = 100;
  config.limits.visitor = 100;
  config.limits.dailyMicros = 100_000_000;
  const age = () => db.query("UPDATE pageout.dials SET placed=now()-interval '2 days'");
  await t.test("three rounds fit even when every attempt misses", async () => {
    await age();
    config.limits.dailyMicros = 500_000;
    const before = calls.length;
    await open("rounds");
    for (const reason of ["busy", "failed", "no-answer", "voicemail", "no-answer", "busy"]) {
      if (reason === "voicemail") await hook(-1, "", { AnsweredBy: "machine_start" });
      else await hook(-1, "/status", { CallStatus: reason });
    }
    assert.equal(calls.length - before, 6);
  });
  await t.test("refused samples never stage checkout, and anonymous spend cannot block team alerts", async () => {
    await age();
    const before = (await ledger.latestIncident())?.id;
    config.limits.dailyMicros = 0;
    await stranger("workspace/call", { purpose: "sample", phone: phones[0] }, 429);
    assert.equal((await ledger.latestIncident())?.id, before);
  });
  await t.test("customer pages have an independent dial budget", async () => {
    await age();
    config.limits.dailyMicros = 500_000;
    await stranger("workspace/call", { purpose: "sample", phone: phones[0] });
    const before = calls.length;
    await open("protected");
    assert.equal(calls.length, before + 1);
  });
  config.limits.dailyMicros = 100_000_000;
  await t.test("yesterday’s settled calls expire from admission pools, unexpired holds still count", async () => {
    const incidentId = await open("pool");
    const reserve = reserveMicrosFor("pstn", config.maxCallSeconds);
    await db.query("UPDATE pageout.admissions SET ended_at=now()-interval '2 days',admitted_at=now()-interval '2 days' WHERE status='ended'");
    const pools = config.pools;
    try {
      await admissions.configurePools([{ pool: "reserved", capMicros: reserve, maxConcurrent: 3 }]);
      const dial = () => admissions.admit({ incidentId, role: "primary-oncall", callSid: sid("CA"), pool: "reserved", route: "pstn" });
      const a = await dial();
      assert.ok(a.admitted);
      await admissions.end(a.admission.callSid!, "completed");
      assert.equal((await dial()).admitted, false);
      await db.query("UPDATE pageout.admissions SET ended_at=now()-interval '25 hours',admitted_at=now()-interval '25 hours' WHERE call_sid=$1", [
        a.admission.callSid,
      ]);
      const b = await dial();
      assert.ok(b.admitted);
      await admissions.end(b.admission.callSid!, "completed");
    } finally {
      await admissions.configurePools(pools);
    }
  });
  for (const baseline of [200, 503])
    await t.test(
      baseline === 200 ? "steady green does not prove a recovery" : "recovery requires spaced consecutive passes after startup",
      async () => {
        let start = 0;
        const probes: number[] = [];
        services.send = async (op) => {
          if (op.method === "POST") {
            start = Date.now();
            return { status: 202, text: "" };
          }
          if (!start) return { status: baseline, text: "" };
          probes.push(Date.now() - start);
          return { status: baseline === 503 && probes.length <= 2 ? 503 : 200, text: "" };
        };
        const id = await open("recovery" + baseline);
        const line = await answer();
        try {
          const code = codeFrom(await ask(line, "restart worker"));
          const n = line.received.length;
          line.dtmf(code + "#");
          await line.waitForReplyEnd(n);
          await bridge.relay.bySid(line.setup.callSid)!.idle();
          const resolved = Boolean((await ledger.incident(id))?.resolvedAt);
          assert.equal(resolved, baseline === 503);
          if (baseline === 503) {
            assert.equal(probes.length, 5);
            assert.ok(probes.every((v, i) => v - (probes[i - 1] ?? 0) >= 25));
          } else assert.doesNotMatch(line.texts(n), /is back|recovered/i);
        } finally {
          await disconnect(line);
        }
      },
    );
  await t.test("greeting, saved check and model context retain measurements without disclosing active digits", async () => {
    let active = "";
    services.send = async () => ({ status: 200, text: JSON.stringify({ depth: active === "1842" ? 1843 : 1842, active }) });
    await open("numbers");
    const line = await answer();
    try {
      assert.match(line.texts(), /1250 ms/);
      active = codeFrom(await ask(line, "restart worker"));
      const response = await ask(line, "queue depth");
      assert.ok(response.includes(active === "1842" ? "1843" : "1842"));
      assert.ok(!response.includes(active));
      await ask(line, "what does the runbook recommend?");
      const raw = stub.requests.at(-1)!.raw;
      for (const value of ["5432", "1207"]) if (value !== active) assert.ok(raw.includes(value));
      assert.ok(!raw.includes(active));
    } finally {
      await disconnect(line);
    }
  });
  await t.test("malformed workspace IDs fail without server errors", async () => {
    await first("workspace/call?id=broken", undefined, 400);
    await first("workspace/switch", { team: "broken" }, 400);
    await first("workspace/test", { service: "broken" }, 400);
    await first("workspace/services", { id: "broken" }, 400);
    await first("workspace/remove", { kind: "member", id: "broken" }, 400);
  });
  await t.test("goodbye ends a team call without paging a teammate", async () => {
    for (const words of ["Goodbye", "I got it, thanks"]) {
      await open("end-" + words);
      const n = calls.length;
      const line = await answer();
      try {
        line.prompt(words);
        await line.waitForEnd();
        assert.equal(calls.length, n);
      } finally {
        await disconnect(line);
      }
    }
  });
  await t.test("removal revokes team sessions, old hook access and saved operations", async () => {
    await first("workspace/remove", { kind: "member", id: team.order[1] });
    assert.equal((await second("workspace")).team, undefined);
    assert.equal((await first("workspace")).order.length, 1);
    for (const id of [check.id, fix.id]) await first("workspace/remove", { kind: "request", id, service: service.id });
    assert.equal((await services.get(service.id)).requests.length, 0);
    await first("workspace/remove", { kind: "service", id: service.id });
    assert.equal((await first("workspace")).services.length, 0);
    await send(["retired"], "firing", 401);
  });
});
