import { randomUUID } from "node:crypto";
import { HttpError } from "../src/shared/http.ts";
import type { AlertmanagerPayload } from "../src/bridge/alerts.ts";
import type { Stack } from "./harness.ts";
export async function fixture(stack: Stack, cookie: string, input: unknown) {
  try {
    const alert = testAlert(input).alerts[0]!;
    const owner = cookie.split("=")[1]!;
    const { incident } = await stack.bridge.ledger.openIncident({
      owner,
      fingerprint: alert.fingerprint,
      service: alert.labels.service!,
      title: alert.annotations.summary!,
      severity: alert.labels.severity!,
      suspectRelease: null,
    });
    await stack.bridge.ledger.record(
      incident.id,
      "alert_ingested",
      "alertmanager",
      alert.labels.alertname + " firing for " + alert.labels.service + ".",
      { alert },
    );
    stack.bridge.bus.emit({ type: "incident_opened", incidentId: incident.id, at: Date.now(), runbook: false });
    return Response.json({ incidentId: incident.id }, { status: 201 });
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    return Response.json({ error: error.message }, { status: error.status });
  }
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
    if (
      !fields ||
      typeof fields !== "object" ||
      Array.isArray(fields) ||
      Object.values(fields).some((v) => typeof v !== "string" || v.includes("\0"))
    ) {
      throw new HttpError(400, "invalid_alert_json");
    }
  }
  if (!labels.alertname && !annotations.summary) throw new HttpError(400, "invalid_alert_json");
  const severity = labels.severity?.toLowerCase();
  const notes = [labels, annotations, alert, envelope]
    .flatMap((fields) => Object.entries(fields).map(([name, value]) => name + ": " + (typeof value === "string" ? value : JSON.stringify(value))))
    .join("\n");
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
  const severity = pasted?.severity && /^sev[1-5]$/.test(pasted.severity) ? pasted.severity : (fields.severity ?? (context ? "sev3" : undefined));
  if (typeof serviceName !== "string" || (!pasted && !/^[a-z0-9][a-z0-9 ._-]{0,62}$/i.test(serviceName.trim())))
    throw new HttpError(400, "invalid_service_name");
  if (typeof summary !== "string" || !summary.trim() || summary.trim().length > 200 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(summary))
    throw new HttpError(400, "invalid_summary");
  if (typeof severity !== "string" || !/^sev[1-5]$/i.test(severity)) throw new HttpError(400, "invalid_severity");
  return {
    version: "4",
    status: "firing",
    receiver: "pageout",
    alerts: [
      {
        status: "firing",
        labels: { alertname: "TestAlert", service: serviceName.trim(), severity: severity.toLowerCase() },
        annotations: { summary: summary.trim(), ...(context ? { description: pasted?.notes ?? context } : {}) },
        startsAt: new Date().toISOString(),
        fingerprint: randomUUID(),
      },
    ],
  };
}
