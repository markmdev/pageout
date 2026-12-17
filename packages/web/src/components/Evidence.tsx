import type { Config, Snapshot } from "../api.ts";
import { ms, pct, plural, seconds } from "../format.ts";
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

function Locks({ view }: { view: View }) {
  const locks = view.locks;
  return (
    <div className="ev locks">
      <div className="eh">
        <span>Postgres locks</span>
        <em>{view.applied ? (view.terminatedPids.length ? `PID ${view.terminatedPids.join(", ")} terminated` : "reconciler stopped · nothing left to terminate") : locks ? "read live · blocking" : "not read yet"}</em>
      </div>
      {locks ? (
        <div className="lockbody" data-testid="locks">
          <div className="lockline">
            <b>PID {locks.blocker.pid}</b>
            <span>{locks.blocker.locks[0]?.mode}</span>
            <i>on</i>
            <span>{locks.blocker.locks[0]?.relation}</span>
          </div>
          <div className="queue">
            <span>
              {locks.blocker.applicationName} · held {seconds(locks.blocker.heldMs)}
            </span>
            <span className="w">
              {Array.from({ length: Math.min(locks.waiting, 12) }, (_, i) => (
                <i key={i} />
              ))}
              <span>{plural(locks.waiting, "checkout")} waiting</span>
            </span>
          </div>
          <code className="q">{locks.blocker.query}</code>
        </div>
      ) : (
        <p className="empty">
          Not read yet. When the caller asks, the bridge reads <code>pg_stat_activity</code>, <code>pg_locks</code> and <code>pg_blocking_pids()</code> live.
        </p>
      )}
    </div>
  );
}

function Proposal({ view, snapshot, config }: { view: View; snapshot: Snapshot; config: Config }) {
  const target = view.proposalView?.targetRelease ?? snapshot.incident?.targetRelease ?? config.rollbackTarget;
  const pid = view.terminatedPids[0] ?? view.locks?.blocker.pid;
  return (
    <div className="ev prop">
      <div className="eh">
        <span>The one allowed change</span>
        <em data-tone={view.card.tone}>{view.card.tag}</em>
      </div>
      <div className="gbox" data-tone={view.card.tone} data-testid="proposal-card">
        <div className="propline">
          <code>rollback_checkout</code>
          <span>→</span>
          <b>{target}</b>
          <span>{pid ? `+ terminate PID ${pid}` : "+ terminate the blocking reconciler"}</span>
        </div>
        <Leaders rows={view.card.rows} />
        {view.proposal === "pending" && (
          <div className="ttlb" role="progressbar" aria-label="Time left to confirm" aria-valuemin={0} aria-valuemax={config.proposalTtlMs / 1000} aria-valuenow={Math.ceil(view.ttlMs / 1000)}>
            <i style={{ transform: `scaleX(${Math.min(1, view.ttlMs / config.proposalTtlMs)})` }} />
          </div>
        )}
      </div>
    </div>
  );
}

function Probe({ view, config }: { view: View; config: Config }) {
  const total = Math.round((config.probe.windowMs / 1000) * config.probe.rps);
  const base = view.baseline;
  return (
    <div className="ev probe">
      <div className="eh">
        <span>Independent probe</span>
        <em>
          POST /checkout · {config.probe.rps} / s · uncached
        </em>
      </div>
      <div className="prow base">
        <span className="pl">No action</span>
        <Strip total={total} sequence={base?.sequence ?? ""} count={base?.requests ?? view.baselineProgress?.requests ?? 0} good={false} />
        <b>{base ? `${base.errors}/${base.requests}` : view.baselineProgress ? `${view.baselineProgress.errors}/${view.baselineProgress.requests}` : "—"}</b>
        <span>{base ? ms(base.p99Ms) : view.applied ? "not measured" : "measuring"}</span>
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
    </div>
  );
}

function Handoff({ view, snapshot }: { view: View; snapshot: Snapshot }) {
  const base = view.baseline;
  const totals = view.verifyTotals;
  const open = snapshot.incident?.openQuestions ?? [];
  return (
    <div className="ev hand" data-testid="handoff">
      <div className="eh">
        <span>Handoff</span>
        <em>{view.handoff === 2 ? "briefed on a fresh call · no repeated triage" : view.handoff === 1 ? "briefing ready · waiting for the next responder" : "ready when the caller hands off"}</em>
      </div>
      <Leaders
        rows={[
          { label: "Briefs", value: "Secondary Responder · fresh CallSid · from the ledger" },
          { label: "Before", value: base ? `${base.errors}/${base.requests} failed (${pct(base.errorRate)}%) · p99 ${ms(base.p99Ms)}` : view.applied ? "not measured · rollback confirmed before the baseline window finished" : "—" },
          { label: "After", value: `${totals.errors}/${totals.requests} failed · ${view.windows.length}/${view.windows.length} windows clean${totals.worstP99Ms !== null ? ` · worst p99 ${ms(totals.worstP99Ms)}` : ""}` },
          ...open.map((question) => ({ label: "Still open", value: question, kind: "open" })),
        ]}
      />
    </div>
  );
}

export function Evidence({ view, snapshot, config }: { view: View; snapshot: Snapshot; config: Config }) {
  return (
    <section className="panel evi" aria-label="Evidence">
      <Locks view={view} />
      <Proposal view={view} snapshot={snapshot} config={config} />
      <Probe view={view} config={config} />
      {view.verified && <Handoff view={view} snapshot={snapshot} />}
    </section>
  );
}
