import { readFileSync } from "node:fs";
import pg from "pg";
import { GOOD_RELEASE } from "../checkout/releases.ts";
import { requireEnv } from "../shared/env.ts";

export const SEED_ORDERS = 2_000_000;

export async function databaseSeeded(adminUrl: string): Promise<boolean> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    const seed = await client.query(
      `SELECT 1 FROM shop.release_state WHERE service = 'checkout-service'
       AND (SELECT count(*) FROM shop.orders) >= $1`,
      [SEED_ORDERS],
    );
    return seed.rowCount === 1;
  } catch (error) {
    if ((error as pg.DatabaseError).code === "42P01") return false;
    throw error;
  } finally {
    await client.end();
  }
}

export async function resetDatabase(adminUrl: string, passwords: { checkout: string; bridge: string }): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename IN ('checkout_app','pageout_app')`);
    await client.query(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
    await client.query(`ALTER ROLE checkout_app PASSWORD '${passwords.checkout.replaceAll("'", "''")}'`);
    await client.query(`ALTER ROLE pageout_app PASSWORD '${passwords.bridge.replaceAll("'", "''")}'`);
    await client.query(`SET ROLE checkout_app`);
    await client.query(`
      INSERT INTO shop.products (sku, name, price_cents, stock)
      SELECT 'SKU-' || g, 'Product ' || g, 500 + (g * 37) % 9000, 1000000000 FROM generate_series(0, 399) g`);
    await client.query(`
      INSERT INTO shop.orders (sku, qty, amount_cents, customer_id)
      SELECT 'SKU-' || (g % 400), 1 + (g % 3), 500 + (g % 9000), ((g::bigint * 7919) % 250000)::int
      FROM generate_series(1, ${SEED_ORDERS}) g`);
    await client.query(`ANALYZE shop.orders`);
    await client.query(`INSERT INTO shop.release_state (service, release) VALUES ('checkout-service', $1)`, [GOOD_RELEASE]);
    await client.query(`RESET ROLE`);
  } finally {
    await client.end();
  }
}

function passwordOf(url: string): string {
  return decodeURIComponent(new URL(url).password);
}

if (import.meta.main) {
  const started = Date.now();
  await resetDatabase(requireEnv("DATABASE_ADMIN_URL"), {
    checkout: passwordOf(requireEnv("CHECKOUT_DATABASE_URL")),
    bridge: passwordOf(requireEnv("BRIDGE_DATABASE_URL")),
  });
  console.log(`database reset with ${SEED_ORDERS} seeded orders in ${Date.now() - started} ms`);
}
