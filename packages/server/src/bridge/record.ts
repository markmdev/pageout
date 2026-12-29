import type { Incident, Ledger, TimelineEntry } from "./ledger.ts";
import type { KeypadConfirmations } from "./keypad.ts";
import type { RelayServer } from "./relay/server.ts";
import type { Phones } from "./phones.ts";
import type { RunReceipt } from "../probe/runs.ts";

const sentence = (value: string) => value.trim().replace(/([^.!?])$/, "$1.");
export function facts(history: TimelineEntry[]) {
  return history
    .filter((t) => ["fix", "check", "verify_failed", "health", "rollback_failed", "verified"].includes(t.kind))
    .slice(-4)
    .map((t) => sentence(t.summary))
    .join(" ");
}

export async function incidentRecord(incident: Incident, ledger: Ledger, keypad: KeypadConfirmations, relay: RelayServer, phones: Phones) {
  const [history, pending, runs] = await Promise.all([ledger.timeline(incident.id), keypad.pending(incident.id), ledger.probeReceipts(incident.id)]);
  const sample = incident.source === "public" && incident.service === "checkout-service";

  const service = sample ? "Checkout" : incident.service;
  const released = incident.suspectRelease?.replace(/^v/, "");
  const calls = [...relay.sessions.values()].filter((s) => !s.ended && s.incidentId === incident.id);
  const names = new Map(history.filter((t) => t.kind === "answered").map((t) => [t.callSid, t.actor]));
  if (!sample)
    for (const t of history) if (t.kind === "call_started" && t.callSid && !names.has(t.callSid)) names.set(t.callSid, await phones.name(t.callSid));
  const name = (t: TimelineEntry) => names.get(t.callSid) ?? (t.actor === "secondary-responder" ? "Priya" : sample ? "Sam" : "A teammate");
  const transcript = history.filter((t) => t.kind === "transcript").map(({ at, actor, summary }) => ({ at, actor, text: summary }));
  const last = history.findLast((t) => ["answered", "missed", "dial", "exhausted", "call_ended"].includes(t.kind));
  const offer = history.findLast((t) => t.kind === "proposal_created");
  const refused = history.findLast((t) => t.kind === "keypad_rejected");
  const before = (runs.find((r) => r.kind === "baseline")?.receipt as RunReceipt | undefined)?.windows[0];
  const verify = history.findLast((t) => t.kind === "verified");
  const after = (runs.find((r) => r.id === verify?.detail.receiptId)?.receipt as RunReceipt | undefined)?.windows;
  const orders = after?.reduce((a, w) => ({ errors: a.errors + w.errors, requests: a.requests + w.requests }), { errors: 0, requests: 0 });
  const checks = history
    .slice(history.findLastIndex((t) => ["fix", "rollback_applied", "verify_restarted"].includes(t.kind)) + 1)
    .filter((t) => t.kind === "probe_window" || (t.kind === "health" && t.detail.index))
    .slice(-3);
  const count = checks.filter((t) => t.detail.passed || (t.detail.window as { passed: boolean } | undefined)?.passed).length;
  const recovered = Boolean(incident.resolvedAt && (sample ? after?.length === 3 && after.every((w) => w.passed) : count === 3) && verify);
  const title = sample ? (recovered ? "Checkout returned errors" : "Checkout is returning errors") : incident.title;
  const cause = history.findLast((t) => t.kind === "diagnostic" || t.kind === "check");
  const locks = cause?.detail.snapshot as { blockers: unknown[]; waitingTotal: number } | undefined;
  const finding = locks?.blockers.length
    ? "A job locked the products table. " + locks.waitingTotal + (locks.waitingTotal === 1 ? " order was waiting." : " orders were waiting.")
    : cause?.kind === "check"
      ? cause.summary
      : null;
  const phone = calls.find((call) => call.route === "pstn");
  const active = phone ?? calls.at(-1);
  const current = active ? (active.role === "secondary-responder" ? "Priya" : await phones.name(active.callSid)) : null;
  const handoff = incident.response === "handoff_prepared";
  const stage = incident.stage;
  const slow = checks.some((t) => ((t.detail.window as { failures?: string[] })?.failures ?? []).some((f) => f.includes("p99")));
  const closed = history.findLast((t) => t.kind === "closed");
  const status = recovered
    ? "Recovered"
    : closed
      ? "Resolved"
      : incident.superseded
        ? "Call ended"
        : stage === "verifying"
          ? "Checking"
          : stage === "verify_failed"
            ? slow
              ? "Still slow"
              : history.findLast((t) => t.kind === "verify_failed")?.detail.uncertain || !checks.length || checks.at(-1)?.detail.passed === null
                ? "Can’t tell yet"
                : "Still failing"
            : stage === "apply_failed"
              ? "Fix incomplete"
              : stage === "applying" || stage === "confirmed"
                ? sample
                  ? "Rolling back"
                  : "Running fix"
                : pending
                  ? "Waiting for the code"
                  : current
                    ? current + " is on the call"
                    : last?.kind === "dial" || last?.kind === "exhausted"
                      ? last.summary
                      : handoff
                        ? "Ready for handoff"
                        : "Open";
  const timeline = history.flatMap((t) => {
    let text = "";
    switch (t.kind) {
      case "alert_ingested":
        text = "Alert received";
        break;
      case "diagnostic":
        text = t === cause && finding ? finding : "Checked the database";
        break;
      case "proposal_created":
        text = "Requested keypad approval";
        break;
      case "keypad_confirmed":
        text = name(t) + " approved the fix on the keypad";
        break;
      case "keypad_rejected":
        text = "Keypad entry refused";
        break;
      case "approval_refused":
        text = "Approval refused. A keypad code is required.";
        break;
      case "call_started":
        if (!names.has(t.callSid)) text = name(t) + " joined the call";
        break;
      case "call_ended":
        text = "Call ended";
        break;
      case "rollback_applied":
        text = "Rolled checkout back to 2.14.1";
        break;
      case "rollback_failed":
        text = sample ? "Couldn’t confirm the rollback." : t.summary;
        break;
      case "handoff_prepared":
        text = name(t) + " requested a handoff";
        break;
      case "verified":
        text = "Three checks passed";
        break;
      case "verify_failed":
        text = "Couldn’t confirm recovery";
        break;
      case "closed":
      case "dial":
      case "answered":
      case "missed":
      case "health":
      case "check":
      case "fix":
      case "exhausted":
        text = t.summary;
        break;
    }
    return text ? [{ at: t.at, text }] : [];
  });
  const time = (at: string) => at.slice(11, 16) + " UTC";
  const approval = history.findLast((t) => t.kind === "keypad_confirmed");
  const applied = history.findLast((t) => t.kind === "rollback_applied" || t.kind === "fix");
  const summary = [
    service + " alert at " + time(incident.openedAt) + ".",
    before ? before.errors + " of " + before.requests + " orders failed." : title.replace(/[.!?]?$/, "."),
    released ? "Latest release " + released + "." : "",
    finding ? sentence(finding) : "",
    approval ? name(approval) + " approved the fix at " + time(approval.at) + "." : "",
    applied?.kind === "rollback_applied"
      ? "Checkout rolled back to " + String(applied.detail.targetRelease).replace(/^v/, "") + "."
      : applied?.summary,
    recovered && verify
      ? service + " recovered at " + time(verify.at) + " after three passing checks."
      : closed
        ? closed.summary.replace(/[.]$/, "") + " at " + time(closed.at) + "."
        : sentence(status),
    orders ? orders.errors + " of " + orders.requests + " orders failed after the rollback." : "",
  ]
    .filter(Boolean)
    .join(" ");
  return {
    title,
    service,
    released,
    summary,
    finding,
    transcript,
    timeline,
    current,
    onPhone: Boolean(phone),
    status,
    stage,
    recovered,
    handoff,
    count,
    pending: pending
      ? {
          name: sample ? "Roll checkout back to 2.14.1" : pending.targetRelease,
          expires: pending.expiresAt,
          rejected: refused && offer && refused.id > offer.id,
        }
      : null,
    before: before ? { errors: before.errors, requests: before.requests } : null,
    after: orders,
  };
}
