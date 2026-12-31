import { randomUUID } from "node:crypto";
import { BAD_RELEASE } from "../checkout/releases.ts";
import { HttpError } from "../shared/http.ts";
import type { Admissions } from "./admission.ts";
import { CHECKOUT_ALERT_FINGERPRINT, checkoutAlert, signAlert, SIGNATURE_HEADER } from "./alerts.ts";
import type { Ledger } from "./ledger.ts";
import { canRestage } from "./standing.ts";

export type FaultStager = {
  checkoutUrl: string;
  checkoutAdminSecret: string;
  alertSecret: string;
  ledger: Ledger;
  admissions: Admissions;
  visitor?: string;
  ingestUrl: () => string;
};

export async function withCheckout<T>(
  stager: FaultStager,
  use: (stage: (expectedId?: string) => Promise<{ incidentId: string }>, checkoutUntil: string) => Promise<T>,
) {
  const db = stager.ledger.pool;
  const claim = await db.query<{ deadline: string }>(
    `UPDATE pageout.budget_pools SET checkout_until = clock_timestamp() + interval '30 seconds'
     WHERE pool = 'public' AND (checkout_until IS NULL OR checkout_until <= clock_timestamp())
     RETURNING checkout_until::text AS deadline`,
  );
  const deadline = claim.rows[0]?.deadline;
  if (!deadline) throw new HttpError(409, "incident_in_progress");
  try {
    return await use((expectedId) => deployFault(stager, expectedId), deadline);
  } finally {
    await db.query("UPDATE pageout.budget_pools SET checkout_until = NULL WHERE pool = 'public' AND checkout_until = $1", [deadline]);
  }
}

export function stageFault(stager: FaultStager, expectedId?: string) {
  return withCheckout(stager, (stage) => stage(expectedId));
}

async function deployFault(stager: FaultStager, expectedId?: string): Promise<{ incidentId: string }> {
  const current = await stager.ledger.latestIncident();
  if (expectedId !== undefined && expectedId !== current?.id) throw new HttpError(409, "not_current_checkout");
  if (current && stager.visitor && !canRestage(current.stage)) {
    const row = (
      await stager.ledger.pool.query(
        `SELECT visitor,opened_at>now()-interval '30 seconds' AS fresh,
      EXISTS(SELECT FROM pageout.admissions WHERE incident_id=$1 AND status='ended') OR
      EXISTS(SELECT FROM pageout.dials WHERE incident=$1 AND state NOT IN ('ringing','waiting','answered')) AS finished,
      EXISTS(SELECT FROM pageout.dials WHERE incident=$1 AND state IN ('ringing','waiting') AND deadline>now()) AS ringing
      FROM pageout.incidents WHERE id=$1`,
        [current.id],
      )
    ).rows[0];
    if (row.visitor === stager.visitor && !["confirmed", "applying", "verifying"].includes(current.stage)) return { incidentId: current.id };
    if (row.visitor && ((row.fresh && !row.finished) || row.ringing || ["confirmed", "applying", "verifying"].includes(current.stage)))
      throw new HttpError(409, "incident_in_progress");
  }
  if (current && !stager.visitor && !canRestage(current.stage)) throw new HttpError(409, "incident_in_progress");
  if (current && (await stager.admissions.liveCount(current.id)) > 0) throw new HttpError(409, "call_in_progress");
  const deploy = await fetch(`${stager.checkoutUrl}/admin/release`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-admin-secret": stager.checkoutAdminSecret },
    body: JSON.stringify({ release: BAD_RELEASE, idempotencyKey: `stage-${randomUUID()}` }),
    signal: AbortSignal.timeout(5000),
  });
  if (!deploy.ok) throw new Error(`deploying ${BAD_RELEASE} answered ${deploy.status}`);
  const startsAt = new Date().toISOString();
  const body = JSON.stringify({
    ...checkoutAlert(BAD_RELEASE, startsAt, current ? `${CHECKOUT_ALERT_FINGERPRINT}/${startsAt}` : CHECKOUT_ALERT_FINGERPRINT),
    visitor: stager.visitor,
  });
  const alert = await fetch(stager.ingestUrl(), {
    method: "POST",
    headers: { "content-type": "application/json", [SIGNATURE_HEADER]: signAlert(stager.alertSecret, body, Math.floor(Date.now() / 1000)) },
    body,
    signal: AbortSignal.timeout(5000),
  });
  const ingested = (await alert.json()) as { incidentId?: string; error?: string };
  if (!alert.ok || !ingested.incidentId) throw new Error(`alert intake answered ${alert.status}: ${ingested.error ?? "no incident"}`);
  await stager.ledger.record(
    ingested.incidentId,
    "fault_staged",
    "sandbox",
    `Sandbox fault staged: ${BAD_RELEASE} deployed to the isolated checkout-service.`,
    { release: BAD_RELEASE },
  );
  return { incidentId: ingested.incidentId };
}
