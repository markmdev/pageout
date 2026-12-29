import assert from "node:assert/strict";
import { once } from "node:events";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { codeFrom, freshDatabase, placeCall, startStack } from "./harness.ts";
import { createCheckoutService } from "../src/checkout/service.ts";
import type { RunReceipt } from "../src/probe/runs.ts";
import { requireEnv } from "../src/shared/env.ts";
import { close, listen } from "../src/shared/http.ts";
import { StorefrontTraffic } from "../src/traffic/generator.ts";

await test("storefront checkouts keep using healthy connections while the missing connections stall during warm-up", async (t) => {
  await freshDatabase();
  const database = new URL(requireEnv("CHECKOUT_DATABASE_URL"));
  const port = Number(database.port || 5432);
  const connected: Socket[] = [];
  const resume = Promise.withResolvers<void>();
  let stall = false;
  let pending = 0;
  const proxy = createServer(async (socket) => {
    if (stall) {
      pending++;
      await resume.promise;
    }
    connected.push(socket);
    const upstream = connect(port, database.hostname);
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
    socket.pipe(upstream).pipe(socket);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  database.port = String((proxy.address() as AddressInfo).port);
  const adminSecret = requireEnv("CHECKOUT_ADMIN_SECRET");
  const checkout = createCheckoutService({ databaseUrl: database.href, adminSecret, log: () => {} });
  t.after(async () => {
    resume.resolve();
    await close(checkout.server);
    await checkout.stop();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  });
  await checkout.ready;
  const url = `http://127.0.0.1:${await listen(checkout.server, 0)}`;
  await Promise.all(connected.slice(-3).map((socket) => once(socket.end(), "close")));

  stall = true;
  const opening = once(proxy, "connection", { signal: AbortSignal.timeout(5000) });
  const warm = fetch(url + "/admin/warm", { method: "POST", headers: { "x-admin-secret": adminSecret } });
  await opening;
  const traffic = new StorefrontTraffic(url, 5);
  const signal = AbortSignal.timeout(5000);
  traffic.start();
  try {
    for (let i = 0; i < 5; i++) await once(checkout.server, "request", { signal });
  } finally {
    await traffic.stop();
  }
  const samples = traffic.since(0);
  stall = false;
  resume.resolve();
  assert.equal((await warm).status, 204);
  assert.ok(samples.length >= 5);
  assert.equal(samples.filter((sample) => sample.ok).length, samples.length, "all storefront requests must succeed during the stall");
  assert.equal(pending, 3, "all missing connections should start in parallel");
});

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
