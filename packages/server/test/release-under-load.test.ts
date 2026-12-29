import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { startStack, freshDatabase } from "./harness.ts";
import { BAD_RELEASE } from "../src/checkout/releases.ts";
import { requireEnv } from "../src/shared/env.ts";

const STUCK_CHECKOUTS = 100;
const CHECKOUT_CONNECTIONS = 20;

async function waitForBlockedCheckouts(db: pg.Pool, expected: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = (
      await db.query<{ blocked: string }>(
        `SELECT count(*)::text AS blocked
         FROM pg_stat_activity
         WHERE wait_event_type = 'Lock' AND state = 'active' AND query ILIKE '%shop.products%'`,
      )
    ).rows[0];
    if (Number(row?.blocked ?? 0) >= expected) return;
  }
  throw new Error(`expected ${expected} checkout queries blocked on shop.products lock`);
}

await freshDatabase();
const stack = await startStack({ trafficRps: 0 });

await test("a release switch does not wait behind checkouts that are stuck on the table lock", async () => {
  const locker = new pg.Client({ connectionString: requireEnv("DATABASE_ADMIN_URL"), application_name: "release-under-load-test" });
  await locker.connect();
  await locker.query("BEGIN");
  await locker.query("LOCK TABLE shop.products IN SHARE ROW EXCLUSIVE MODE");

  let answered = 0;
  const checkouts = Array.from({ length: STUCK_CHECKOUTS }, () =>
    fetch(`${stack.checkoutUrl}/checkout`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).then((res) => {
      answered++;
      return res.status;
    }),
  );
  await waitForBlockedCheckouts(stack.bridge.db, CHECKOUT_CONNECTIONS);
  assert.equal(answered, 0, "every checkout is still waiting on the lock when the release switch is asked for");

  const release = await fetch(`${stack.checkoutUrl}/admin/release`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-admin-secret": requireEnv("CHECKOUT_ADMIN_SECRET") },
    body: JSON.stringify({ release: BAD_RELEASE, idempotencyKey: `under-load-${Date.now()}` }),
  });
  await stack.bridge.actuator.warmCheckoutPool();
  const answeredFirst = answered;
  await locker.query("ROLLBACK");
  await locker.end();

  assert.equal(release.status, 200);
  assert.ok(answeredFirst < CHECKOUT_CONNECTIONS, `${answeredFirst} of ${STUCK_CHECKOUTS} stuck checkouts were answered before release and warm-up`);
  assert.equal(((await (await fetch(`${stack.checkoutUrl}/version`)).json()) as { release: string }).release, BAD_RELEASE);
  assert.equal((await Promise.all(checkouts)).length, STUCK_CHECKOUTS);
});

await stack.stop();
