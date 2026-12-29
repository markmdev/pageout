import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { HttpError } from "../shared/http.ts";

export type AlertmanagerPayload = {
  version: string;
  status: "firing" | "resolved";
  receiver?: string;
  groupKey?: string;
  alerts: {
    status: "firing" | "resolved";
    labels: Record<string, string>;
    annotations: Record<string, string>;
    startsAt: string;
    fingerprint: string;
  }[];
};

export const SIGNATURE_HEADER = "x-pageout-signature";
export const SIGNATURE_TOLERANCE_S = 300;

export function signAlert(secret: string, body: string, timestampS: number): string {
  const mac = createHmac("sha256", secret).update(`${timestampS}.${body}`).digest("hex");
  return `t=${timestampS},v1=${mac}`;
}

export type SignatureCheck = { ok: true } | { ok: false; reason: string };

export function verifyAlertSignature(secret: string, body: string, header: string | undefined, nowS: number): SignatureCheck {
  if (!header) return { ok: false, reason: "missing_signature" };
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=", 2) as [string, string]));
  const timestamp = Number(parts.t);
  if (!Number.isInteger(timestamp) || !parts.v1) return { ok: false, reason: "malformed_signature" };
  if (Math.abs(nowS - timestamp) > SIGNATURE_TOLERANCE_S) return { ok: false, reason: "stale_signature" };
  const expected = Buffer.from(createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex"));
  const provided = Buffer.from(parts.v1);
  if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) return { ok: false, reason: "bad_signature" };
  return { ok: true };
}

export function parseAlert(body: string): AlertmanagerPayload {
  const payload = JSON.parse(body) as AlertmanagerPayload;
  if (!Array.isArray(payload.alerts) || payload.alerts.length === 0) throw new Error("alert payload has no alerts");
  if (payload.status === "resolved") return { ...payload, alerts: [] };
  payload.alerts = payload.alerts.filter(alert => alert.status === "firing");
  for (const alert of payload.alerts) {
    alert.annotations ??= {};
    if (typeof alert.fingerprint !== "string" || !alert.fingerprint || !alert.labels?.alertname || [alert.labels,alert.annotations].some(fields => Object.values(fields).some(v => typeof v !== "string" || v.includes("\0")))) throw new Error("alert is missing fingerprint, service or alertname");
  }
  return payload;
}

export const CHECKOUT_ALERT_FINGERPRINT = "checkout-error-budget-burn";

export function checkoutAlert(release: string, startsAt = new Date().toISOString(), fingerprint = CHECKOUT_ALERT_FINGERPRINT): AlertmanagerPayload {
  return {
    version: "4",
    status: "firing",
    receiver: "pageout",
    groupKey: '{}:{alertname="CheckoutErrorBudgetBurn"}',
    alerts: [
      {
        status: "firing",
        labels: { alertname: "CheckoutErrorBudgetBurn", service: "checkout-service", severity: "sev2", release },
        annotations: {
          summary: "Checkout 5xx rate above 20% for 2 minutes",
          description: "POST /checkout is returning 503 inventory_lock_timeout after the latest deploy.",
        },
        startsAt,
        fingerprint,
      },
    ],
  };
}

function displayLine(value: string, limit: number): string {
  const line = value.replace(/[\s\p{Cc}]+/gu, " ").trim();
  if (line.length <= limit) return line;
  const prefix = line.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "");
  return prefix.replace(/\s+\S*$/, "") + "…";
}

function pastedAlert(text: string) {
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new HttpError(400, "invalid_alert_json");
  }
  const exported = Array.isArray(payload);
  if (exported) payload = { alerts: payload };
  if (!Array.isArray(payload?.alerts) || (payload.version != null && String(payload.version) !== "4")) throw new HttpError(400, "invalid_alert_json");
  if (payload.alerts.length !== 1 || payload.truncatedAlerts) throw new HttpError(400, "single_alert_required");
  const { alerts, ...envelope } = payload;
  const { labels, annotations = {}, ...alert } = alerts[0] ?? {};
  const active = exported && alert.status?.state === "active";
  if (payload.status === "resolved" || (alert.status && alert.status !== "firing" && !active)) throw new HttpError(400, "not_firing");
  for (const fields of [labels, annotations]) {
    if (!fields || typeof fields !== "object" || Array.isArray(fields) || Object.values(fields).some((v) => typeof v !== "string" || v.includes("\0"))) {
      throw new HttpError(400, "invalid_alert_json");
    }
  }
  if (!labels.alertname && !annotations.summary) throw new HttpError(400, "invalid_alert_json");
  const severity = labels.severity?.toLowerCase();
  const notes = [labels, annotations, alert, envelope].flatMap((fields) =>
    Object.entries(fields).map(([name, value]) => name + ": " + (typeof value === "string" ? value : JSON.stringify(value))),
  ).join("\n");
  if (notes.includes("\0")) throw new HttpError(400, "invalid_alert_json");
  return {
    serviceName: displayLine(labels.service || labels.job || labels.alertname || "", 63) || "On-call",
    summary: displayLine(annotations.summary?.trim() || labels.alertname || "", 200),
    severity: severity === "critical" ? "sev1" : severity === "warning" ? "sev3" : severity === "info" ? "sev5" : severity,
    notes,
  };
}

export function testAlert(input: unknown): AlertmanagerPayload {
  const fields = (input ?? {}) as Record<string, unknown>;
  if (fields.context != null && typeof fields.context !== "string") throw new HttpError(400, "invalid_context");
  const context = String(fields.context ?? "").trim();
  if (context.length > 8000 || context.includes("\0")) throw new HttpError(400, "invalid_context");
  const pasted = context.startsWith("{") || context.startsWith("[") ? pastedAlert(context) : null;
  const serviceName = pasted?.serviceName ?? fields.serviceName ?? (context ? "On-call" : undefined);
  const firstLine = context.split(/\r?\n/)[0]!.trim();
  const summary = pasted?.summary ?? fields.summary ?? (firstLine.length > 200 ? "Runbook notes" : firstLine);
  const severity = pasted?.severity && /^sev[1-5]$/.test(pasted.severity) ? pasted.severity : fields.severity ?? (context ? "sev3" : undefined);
  if (typeof serviceName !== "string" || (!pasted && !/^[a-z0-9][a-z0-9 ._-]{0,62}$/i.test(serviceName.trim()))) throw new HttpError(400, "invalid_service_name");
  if (typeof summary !== "string" || !summary.trim() || summary.trim().length > 200 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(summary)) throw new HttpError(400, "invalid_summary");
  if (typeof severity !== "string" || !/^sev[1-5]$/i.test(severity)) throw new HttpError(400, "invalid_severity");
  return {
    version: "4",
    status: "firing",
    receiver: "pageout",
    alerts: [{
      status: "firing",
      labels: { alertname: "TestAlert", service: serviceName.trim(), severity: severity.toLowerCase() },
      annotations: { summary: summary.trim(), ...(context ? { description: pasted?.notes ?? context } : {}) },
      startsAt: new Date().toISOString(),
      fingerprint: randomUUID(),
    }],
  };
}
