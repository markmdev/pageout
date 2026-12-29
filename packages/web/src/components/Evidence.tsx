import type { Config, IncidentSnapshot, ProbeSettings } from "../api.ts";
import { clock, ms, pct, plural } from "../format.ts";
import { KEYPAD_RULE } from "../incidentCopy.ts";
import type { View } from "../view.ts";
import { Strip } from "./Strip.tsx";

export function FinalChart({ view }: { view: View }) {
  const after = view.windows.filter((row) => row.p99Ms !== null);
  const samples = after.length ? after : view.baseline ? [view.baseline] : [];
  if (!samples.length) return null;
  return (
    <section className="final-chart" aria-label="Saved probe samples">
      <p>{after.length ? "After rollback" : "Before rollback"} <span>· {view.hero.failed} failed</span></p>
      {samples.map((row) => <Strip key={row.index} count={row.requests} total={row.requests} sequence={row.sequence} good={view.verified} />)}
    </section>
  );
}

const ACTIVITY: Record<string, string> = {
  alert_ingested: "Alert opened",
  fault_staged: "Checkout release deployed",
  baseline_recorded: "Opening failure rate measured",
  acknowledged: "Alert acknowledged",
  call_started: "Call answered",
  call_ended: "Call ended",
  diagnostic: "Postgres locks checked",
  keypad_confirmed: "Rollback approved on the keypad",
  rollback_applied: "Release rolled back",
  rollback_failed: "Rollback did not complete",
  verify_restarted: "Verification restarted",
  verified: "Recovery verified",
  verify_failed: "Recovery unverified",
  handoff_prepared: "Handoff prepared",
  handoff_briefed: "Secondary responder briefed",
};

export function Activity({ snapshot }: { snapshot: IncidentSnapshot }) {
  const events = snapshot.timeline.filter((entry) => ACTIVITY[entry.kind]).slice(-5).reverse();
  if (!events.length) return null;
  return (
    <section className="activity">
      <h2>Recent activity</h2>
      <ol>{events.map((entry) => (
        <li key={entry.id}>
          <time dateTime={entry.at}>{clock(entry.at)}</time>
          <span>{ACTIVITY[entry.kind]}</span>
          <small>{entry.actor === "primary-oncall" ? "Primary" : entry.actor === "secondary-responder" ? "Secondary" : entry.actor === "probe" ? "Probe" : "PageOut"}</small>
        </li>
      ))}</ol>
    </section>
  );
}

export function Leaders({ rows, className }: { rows: { label: string; value: string; kind?: string }[]; className?: string }) {
  return (
    <dl className={`dl${className ? ` ${className}` : ""}`}>
      {rows.map((row) => (
        <div key={row.label}>
          <dt>{row.label}</dt>
          <i />
          <dd className={row.kind}>{row.value}</dd>
        </div>
      ))}
    </dl>
  );
}

const RING_RADIUS = 15;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;

export function Countdown({ ttlMs, totalMs, testId }: { ttlMs: number; totalMs: number; testId: string }) {
  const left = Math.ceil(ttlMs / 1000);
  return (
    <span className="ttl" role="timer" aria-label={`Expires in ${left} s`} data-testid={testId}>
      <svg viewBox="0 0 40 40" aria-hidden="true">
        <circle className="trk" cx="20" cy="20" r={RING_RADIUS} />
        <circle className="arc" cx="20" cy="20" r={RING_RADIUS} strokeDasharray={RING_LENGTH} strokeDashoffset={RING_LENGTH * (1 - Math.min(1, ttlMs / totalMs))} transform="rotate(-90 20 20)" />
      </svg>
      <b>{left}</b>
    </span>
  );
}

export function Diagnosis({ view, onInspect }: { view: View; onInspect(): void }) {
  const locks = view.locks;
  if (!locks || view.verified) return null;
  const lock = locks.blocker.locks[0];
  return (
    <section className="ev locks" data-testid="locks">
      <div className="eh">
        <span>Postgres locks</span>
        <em>{view.applied ? "Released" : "Blocking checkouts"}</em>
      </div>
      <p className="lockline">
        <b>PID {locks.blocker.pid}</b>
        <span>{lock?.mode}</span>
        <i>on</i>
        <span>{lock?.relation}</span>
      </p>
      <p className="queue">
        <span className="w" aria-hidden="true">
          {Array.from({ length: Math.min(locks.waiting, 12) }, (_, i) => (
            <i key={i} />
          ))}
        </span>
        <span>
          {plural(locks.waiting, "checkout")} {view.applied ? "had been waiting" : "waiting behind it"}
        </span>
        <button className="more" onClick={onInspect}>
          Inspect
        </button>
      </p>
    </section>
  );
}

export function Proposal({ view, snapshot, config, canKey }: { view: View; snapshot: IncidentSnapshot; config: Config; canKey: boolean }) {
  const target = view.proposalView?.targetRelease ?? snapshot.incident?.targetRelease ?? config.rollbackTarget;
  const pid = view.terminatedPids[0] ?? view.locks?.blocker.pid;
  const pending = view.proposal === "pending";
  return (
    <section className="ev prop" data-tone={view.card.tone} data-testid="proposal-card" aria-label="Proposed fix">
      <div className="propline">
        <div>
          <h2>
            {view.applied ? "Rolled back to" : "Roll back to"} <b>{target}</b>
          </h2>
          <p className="also">
            {view.applied ? "Stopped" : "Also stops"} the blocking process{pid ? <>, <code>PID {pid}</code></> : ""}.
          </p>
        </div>
        {pending && <Countdown ttlMs={view.ttlMs} totalMs={config.proposalTtlMs} testId="ttl" />}
      </div>
      {pending && (
        <p className="rule" data-testid="keypad-rule">
          {canKey ? KEYPAD_RULE : "Waiting for the caller to confirm on their keypad."}
        </p>
      )}
      <p className="approval" data-testid="approval">
        {pending && !canKey ? "Only the active caller can approve this rollback." : view.approval}
      </p>
    </section>
  );
}

export function Verification({ view, probe }: { view: View; probe: ProbeSettings }) {
  const total = Math.round((probe.windowMs / 1000) * probe.rps);
  const base = view.baseline;
  return (
    <section className="ev probe" data-testid="verification">
      <div className="eh">
        <span>Independent probe</span>
        <em>
          {view.windows.length} windows of {Math.round(probe.windowMs / 1000)} s
        </em>
      </div>
      <div className="prow base">
        <span className="pl">Before</span>
        <Strip total={total} sequence={base?.sequence ?? ""} count={base?.requests ?? 0} good={false} />
        <b>{base ? `${base.errors}/${base.requests}` : "—"}</b>
        <span>{base ? ms(base.p99Ms) : "skipped"}</span>
      </div>
      {view.windows.map((w) => (
        <div key={w.index} className={`prow ${w.state}`} data-testid={`window-${w.index}`}>
          <span className="pl">Window {w.index}</span>
          <Strip total={total} sequence={w.sequence} count={w.requests} good={w.state === "clean"} />
          <b>{w.state === "waiting" || w.state === "unmeasured" ? "—" : `${w.errors}/${w.requests}`}</b>
          <span>{w.p99Ms !== null ? ms(w.p99Ms) : w.state === "unmeasured" ? "not run" : w.state}</span>
        </div>
      ))}
      {view.verdict && <p className="verdict">{view.verdict}</p>}
    </section>
  );
}

export function Handoff({ view, snapshot }: { view: View; snapshot: IncidentSnapshot }) {
  const base = view.baseline;
  const totals = view.verifyTotals;
  const open = snapshot.incident?.openQuestions ?? [];
  return (
    <section className="ev hand" data-testid="handoff">
      <div className="eh">
        <span>Handoff</span>
        <em>{snapshot.incident.superseded && view.handoff !== 2 ? "No completed handoff" : view.handoff === 2 ? "Next responder briefed" : view.handoff === 1 ? "Ready for the next responder" : "Ready when the caller hands off"}</em>
      </div>
      <Leaders
        rows={[
          { label: "Before", value: base ? `${base.errors}/${base.requests} failed (${pct(base.errorRate)}%) · p99 ${ms(base.p99Ms)}` : "Not measured. The rollback was approved before the first measurement finished." },
          { label: "After", value: `${totals.errors}/${totals.requests} failed · ${view.windows.length}/${view.windows.length} windows clean${totals.worstP99Ms !== null ? ` · worst p99 ${ms(totals.worstP99Ms)}` : ""}` },
          ...open.map((question) => ({ label: "Still open", value: question, kind: "open" })),
        ]}
      />
    </section>
  );
}
