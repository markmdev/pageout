import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { codeFrom, placeCall, startStack } from "./harness.ts";
import type { RunReceipt } from "../src/probe/runs.ts";

await test("after idle eviction, rollback has eight configured checkout connections before the first verification window", async (t) => {
  const stack = await startStack({ trafficRps: 0, checkoutIdleTimeoutMs: 2500, tokenDelayMs: 1, probeRps: 55 });
  t.after(() => stack.stop());
  stack.probeThresholds.maxP99Ms = 150;
  const connections = async () => (await stack.bridge.db.query<{ pid: number; state: string; query: string }>(
    "SELECT pid, state, query FROM pg_stat_activity WHERE application_name = 'checkout-service'",
  )).rows;

  assert.equal((await connections()).length, 8);
  await stack.injectFault();
  const { incidentId } = (await stack.fireAlert()).body;
  await stack.bridge.settle();
  const primary = await placeCall(stack, "primary-oncall", "tell me what to check first.");
  const code = codeFrom(await primary.ask("roll back", "Saying it won't count."));
  const deadline = Date.now() + 10_000;
  while ((await connections()).length && Date.now() < deadline) await delay(50);
  assert.deepEqual(await connections(), [], "the baseline's checkout connections must really have been evicted");

  let before: Awaited<ReturnType<typeof connections>> = [];
  let firstWindow: ReturnType<typeof connections> | undefined;
  const run = stack.bridge.probe.run.bind(stack.bridge.probe);
  stack.bridge.probe.run = async (kind, release, onWindow, progress) => {
    before = await connections();
    return run(kind, release, (window) => {
      if (window.index === 1) firstWindow = connections();
      onWindow(window);
    }, progress);
  };
  await primary.key(code + "#", /Say hand off|Say verify/);
  await primary.hangUp();
  assert.deepEqual(await stack.bridge.actuator.tally(incidentId), { attempts: 1, completed: 1 });
  assert.equal(before.length, 8, "connections ready before Window 1");
  for (const client of before) {
    assert.equal(client.state, "idle");
    assert.match(client.query, /SET lock_timeout = '800ms'/i);
    assert.match(client.query, /SET statement_timeout = '3000ms'/i);
  }
  const verify = (await stack.bridge.ledger.probeReceipts(incidentId)).find((r) => r.kind === "verify")!.receipt as RunReceipt;
  assert.deepEqual(verify.windows.map((w) => w.ok), [110, 110, 110]);
  const used = (await firstWindow)!.filter((client) => client.query.includes("INSERT INTO shop.orders"));
  assert.ok(used.some(({ pid }) => before.some((client) => client.pid === pid)), "Window 1 used a prepared connection");
});
