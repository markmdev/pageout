import type { Config, Snapshot } from "../api.ts";
import { ms, pct, plural } from "../format.ts";
import type { View } from "../view.ts";
import { Strip } from "./Strip.tsx";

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
        <em>{view.applied ? (view.terminatedPids.length ? `PID ${view.terminatedPids.join(", ")} terminated` : "reconciler stopped") : "read live · blocking"}</em>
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

export function Proposal({ view, snapshot, config }: { view: View; snapshot: Snapshot; config: Config }) {
  const target = view.proposalView?.targetRelease ?? snapshot.incident?.targetRelease ?? config.rollbackTarget;
  const pid = view.terminatedPids[0] ?? view.locks?.blocker.pid;
  return (
    <section className="ev prop">
      <div className="eh">
        <span>The one allowed change</span>
        <em data-tone={view.card.tone}>{view.card.tag}</em>
      </div>
      <div className="gbox" data-tone={view.card.tone} data-testid="proposal-card">
        <div className="propline">
          <p>
            <code>rollback_checkout</code>
            <span>→</span>
            <b>{target}</b>
            <span>{pid ? `+ terminate PID ${pid}` : "+ terminate the blocking reconciler"}</span>
          </p>
          {view.proposal === "pending" && <Countdown ttlMs={view.ttlMs} totalMs={config.proposalTtlMs} testId="ttl" />}
        </div>
        <Leaders rows={view.card.rows} />
      </div>
    </section>
  );
}

export function Verification({ view, config }: { view: View; config: Config }) {
  const total = Math.round((config.probe.windowMs / 1000) * config.probe.rps);
  const base = view.baseline;
  return (
    <section className="ev probe" data-testid="verification">
      <div className="eh">
        <span>Independent probe</span>
        <em>
          {view.windows.length} × {Math.round(config.probe.windowMs / 1000)} s · from outside
        </em>
      </div>
      <div className="prow base">
        <span className="pl">No action</span>
        <Strip total={total} sequence={base?.sequence ?? ""} count={base?.requests ?? 0} good={false} />
        <b>{base ? `${base.errors}/${base.requests}` : "—"}</b>
        <span>{base ? ms(base.p99Ms) : "not measured"}</span>
      </div>
      {view.windows.map((w) => (
        <div key={w.index} className={`prow ${w.state}`} data-testid={`window-${w.index}`}>
          <span className="pl">Window {w.index}</span>
          <Strip total={total} sequence={w.sequence} count={w.requests} good={w.state === "clean"} />
          <b>{w.state === "waiting" ? "—" : `${w.errors}/${w.requests}`}</b>
          <span>{w.p99Ms !== null ? ms(w.p99Ms) : w.state}</span>
        </div>
      ))}
      {view.verifyFailed && (
        <Leaders
          rows={[
            {
              label: "Verdict",
              value: `${plural(view.windows.filter((w) => w.state === "failed").length, "window")} missed the bar · p99 must stay under ${config.probe.thresholds.maxP99Ms} ms`,
              kind: "bad",
            },
          ]}
        />
      )}
    </section>
  );
}

export function Handoff({ view, snapshot }: { view: View; snapshot: Snapshot }) {
  const base = view.baseline;
  const totals = view.verifyTotals;
  const open = snapshot.incident?.openQuestions ?? [];
  return (
    <section className="ev hand" data-testid="handoff">
      <div className="eh">
        <span>Handoff</span>
        <em>{view.handoff === 2 ? "briefed on a fresh call · no repeated triage" : view.handoff === 1 ? "briefing ready · waiting for the next responder" : "ready when the caller hands off"}</em>
      </div>
      <Leaders
        rows={[
          { label: "Before", value: base ? `${base.errors}/${base.requests} failed (${pct(base.errorRate)}%) · p99 ${ms(base.p99Ms)}` : "not measured · rollback confirmed before the baseline window finished" },
          { label: "After", value: `${totals.errors}/${totals.requests} failed · ${view.windows.length}/${view.windows.length} windows clean${totals.worstP99Ms !== null ? ` · worst p99 ${ms(totals.worstP99Ms)}` : ""}` },
          ...open.map((question) => ({ label: "Still open", value: question, kind: "open" })),
        ]}
      />
    </section>
  );
}
