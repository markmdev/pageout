import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { timingSafeEqual } from "node:crypto";
import pg from "pg";
import { HttpError, readJson, sendJson } from "../shared/http.ts";
import { LedgerReconciler, type ReconcilerEvent } from "./reconciler.ts";
import { BAD_RELEASE, GOOD_RELEASE, isRelease, releaseName, type Release } from "./releases.ts";

export type CheckoutOptions = {
  databaseUrl: string;
  adminSecret: string;
  lockTimeoutMs?: number;
  idleTimeoutMillis?: number;
  reconcilerGapMs?: number;
  log?: (line: string) => void;
};

type ReleaseState = { release: Release; changedAt: string; idempotencyKey: string | null };

export type CheckoutService = {
  server: Server;
  current(): ReleaseState;
  stop(): Promise<void>;
  ready: Promise<void>;
};

const LOCK_ERRORS = new Set(["55P03", "57014"]);

export function createCheckoutService(options: CheckoutOptions): CheckoutService {
  const log = options.log ?? ((line: string) => console.log(line));
  const lockTimeoutMs = options.lockTimeoutMs ?? 800;
  const pool = new pg.Pool({
    connectionString: options.databaseUrl,
    max: 20,
    idleTimeoutMillis: options.idleTimeoutMillis ?? 300_000,
    keepAlive: true,
    application_name: "checkout-service",
    async onConnect(client) {
      await client.query(`SET lock_timeout = '${lockTimeoutMs}ms'; SET statement_timeout = '3000ms'`);
    },
  });
  pool.on("error", (error) => log(`checkout pool error: ${error.message}`));
  // WHY: the release switch is the rollback. On the checkout pool it queues behind every checkout stuck on the table lock and outlasts the actuator's timeout.
  const releaseDb = new pg.Pool({ connectionString: options.databaseUrl, max: 1, idleTimeoutMillis: 300_000, keepAlive: true, application_name: "checkout-release" });
  releaseDb.on("error", (error) => log(`release connection error: ${error.message}`));
  const reconciler = new LedgerReconciler(options.databaseUrl, options.reconcilerGapMs ?? 1500, (event: ReconcilerEvent) =>
    log(`reconciler ${JSON.stringify(event)}`),
  );
  let state: ReleaseState = { release: GOOD_RELEASE, changedAt: new Date().toISOString(), idempotencyKey: null };

  async function warmCheckoutPool() {
    const clients: pg.PoolClient[] = [];
    try {
      while (clients.length < 8) {
        if (pool.waitingCount || (pool.idleCount === 0 && pool.totalCount >= pool.options.max)) break;
        clients.push(await pool.connect());
      }
    } finally {
      for (const client of clients) client.release();
    }
  }

  const ready = (async () => {
    const row = (
      await releaseDb.query<{ release: string; changed_at: Date; idempotency_key: string | null }>(
        "SELECT release, changed_at, idempotency_key FROM shop.release_state WHERE service = 'checkout-service'",
      )
    ).rows[0];
    if (row) row.release = releaseName(row.release);
    if (!row || !isRelease(row.release)) throw new Error("shop.release_state has no valid checkout-service release");
    state = { release: row.release, changedAt: row.changed_at.toISOString(), idempotencyKey: row.idempotency_key };
    await warmCheckoutPool();
    if (state.release === BAD_RELEASE) reconciler.start();
  })();

  async function checkout(req: IncomingMessage, res: ServerResponse) {
    const body = await readJson<{ sku?: string; qty?: number; customerId?: number }>(req);
    const sku = body.sku ?? `SKU-${Math.floor(Math.random() * 400)}`;
    const qty = body.qty ?? 1;
    const customerId = body.customerId ?? Math.floor(Math.random() * 250_000);
    const release = state.release;
    const started = performance.now();
    const client = await pool.connect();
    try {
      const order = await client.query<{ id: string }>(
        `WITH updated AS (
           UPDATE shop.products SET stock = stock - $2 WHERE sku = $1 AND stock >= $2 RETURNING price_cents
         )
         INSERT INTO shop.orders (sku, qty, amount_cents, customer_id, release)
         SELECT $1, $2, price_cents * $2, $3, $4 FROM updated
         RETURNING id`,
        [sku, qty, customerId, release],
      );
      if (order.rows.length === 0) {
        sendJson(res, 409, { error: "out_of_stock", sku, release });
        return;
      }
      sendJson(res, 201, { orderId: order.rows[0]!.id, release, ms: Math.round(performance.now() - started) });
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code && LOCK_ERRORS.has(code)) {
        sendJson(res, 503, { error: "inventory_lock_timeout", pgCode: code, release, ms: Math.round(performance.now() - started) });
        return;
      }
      throw error;
    } finally {
      client.release();
    }
  }

  function requireAdmin(req: IncomingMessage) {
    const provided = Buffer.from(req.headers["x-admin-secret"]?.toString() ?? "");
    const expected = Buffer.from(options.adminSecret);
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) throw new HttpError(401, "admin_secret_mismatch");
  }

  async function setRelease(req: IncomingMessage, res: ServerResponse) {
    const body = await readJson<{ release?: unknown; idempotencyKey?: unknown }>(req);
    if (!isRelease(body.release)) throw new HttpError(400, "unknown_release");
    if (typeof body.idempotencyKey !== "string" || body.idempotencyKey.length < 8) throw new HttpError(400, "idempotency_key_required");
    if (state.idempotencyKey === body.idempotencyKey) {
      sendJson(res, 200, { ...state, replayed: true });
      return;
    }
    const updated = await releaseDb.query<{ changed_at: Date }>(
      "UPDATE shop.release_state SET release = $1, changed_at = now(), idempotency_key = $2 WHERE service = 'checkout-service' RETURNING changed_at",
      [body.release, body.idempotencyKey],
    );
    const previous = state.release;
    state = { release: body.release, changedAt: updated.rows[0]!.changed_at.toISOString(), idempotencyKey: body.idempotencyKey };
    if (state.release === BAD_RELEASE) reconciler.start();
    else reconciler.stop().catch((error: Error) => log(`reconciler stop failed: ${error.message}`));
    log(`release ${previous} -> ${state.release} (${body.idempotencyKey})`);
    sendJson(res, 200, { ...state, previous, replayed: false });
  }

  const server = createServer(async (req, res) => {
    try {
      await ready;
      const path = new URL(req.url ?? "/", "http://local").pathname;
      if (req.method === "GET" && path === "/version") {
        sendJson(res, 200, { service: "checkout-service", release: state.release, since: state.changedAt });
      } else if (req.method === "GET" && path === "/healthz") {
        sendJson(res, 200, { ok: true });
      } else if (req.method === "POST" && path === "/checkout") {
        await checkout(req, res);
      } else if (req.method === "POST" && path === "/admin/release") {
        requireAdmin(req);
        await setRelease(req, res);
      } else if (req.method === "POST" && path === "/admin/warm") {
        requireAdmin(req);
        await warmCheckoutPool();
        res.writeHead(204).end();
      } else {
        sendJson(res, 404, { error: "not_found" });
      }
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      if (status === 500) log(`checkout 500: ${(error as Error).stack}`);
      if (!res.headersSent) sendJson(res, status, { error: (error as Error).message });
    }
  });

  return {
    server,
    ready,
    current: () => state,
    async stop() {
      await reconciler.stop();
      await pool.end();
      await releaseDb.end();
    },
  };
}
