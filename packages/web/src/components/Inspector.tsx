import { useCallback, type ReactNode } from "react";
import type { CheckoutConfig, IncidentSnapshot, Role, Snapshot } from "../api.ts";
import { clock, mmss, plural, seconds, unfinishedAttempts, usd } from "../format.ts";
import { ROLE_NAME, type Feed } from "../model.ts";
import type { CallControls } from "../useCall.ts";
import type { View } from "../view.ts";
import { Leaders } from "./Evidence.tsx";

type InspectorProps = { open: boolean; onClose(): void; view: View; snapshot: Snapshot | IncidentSnapshot; config: CheckoutConfig; feed: Feed; controls: CallControls };

function Section({ title, state, open, children, testid }: { title: string; state: string; open?: boolean; children: ReactNode; testid: string }) {
  return (
    <details className="sec" open={open} data-testid={testid}>
      <summary>
        <svg viewBox="0 0 10 10" aria-hidden="true">
          <path d="M3 1.5 6.5 5 3 8.5" />
        </svg>
        <span>{title}</span>
        <em>{state}</em>
      </summary>
      <div className="secbody">{children}</div>
    </details>
  );
}

function Locks({ view }: { view: View }) {
  const locks = view.locks;
  if (!locks) {
    return (
      <p className="empty">
        Not read yet. When the caller asks, the bridge reads <code>pg_stat_activity</code>, <code>pg_locks</code> and <code>pg_blocking_pids()</code> live.
      </p>
    );
  }
  const blocker = locks.blocker;
  return (
    <>
      <Leaders
        rows={[
          { label: "Blocking PID", value: String(blocker.pid) },
          { label: "Application", value: blocker.applicationName },
          { label: "Held for", value: seconds(blocker.heldMs) },
          ...blocker.locks.map((lock, i) => ({ label: i === 0 ? "Lock" : `Lock ${i + 1}`, value: `${lock.mode} on ${lock.relation}` })),
          { label: "Waiting", value: `${plural(locks.waiting, "checkout")}${blocker.waitingPids.length ? ` · PID ${blocker.waitingPids.join(", ")}` : ""}` },
        ]}
      />
      <code className="q">{blocker.query}</code>
    </>
  );
}

function Lines({ view, controls, primaryEnded, runbook, onClose }: { view: View; controls: CallControls; primaryEnded: boolean; runbook: boolean; onClose(): void }) {
  const busy = view.activeCall !== null || controls.starting || view.handoff === 2;
  const start = (role: Role) => {
    onClose();
    controls.start(role, "voice_sdk");
  };
  const secondaryState = view.call === "secondary" ? "On call" : view.handoff === 2 ? "Briefed" : view.handoff === 1 ? "Briefing ready · call in" : "Joins on handoff";
  return (
    <div className="lines">
      <button className={`line${view.call === "primary" ? " on" : ""}`} disabled={busy} onClick={() => start("primary-oncall")}>
        <span>
          <b>{ROLE_NAME["primary-oncall"]}</b>
          <small>{runbook ? "Away from keyboard · holds the rollback approval" : "Away from keyboard · acknowledges the page"}</small>
        </span>
        <em>{view.call === "primary" ? "On call" : primaryEnded ? "Call ended" : "Not on a call"}</em>
      </button>
      <button className={`line${view.call === "secondary" ? " on" : view.handoff === 1 && !view.activeCall ? " ready" : ""}`} disabled={busy} onClick={() => start("secondary-responder")}>
        <span>
          <b>{ROLE_NAME["secondary-responder"]}</b>
          <small>{runbook ? "Joins later · gets the verified briefing" : "Joins later · gets the briefing"}</small>
        </span>
        <em>{secondaryState}</em>
      </button>
    </div>
  );
}

export function Inspector({ open, onClose, view, snapshot, config, feed, controls }: InspectorProps) {
  const sync = useCallback(
    (dialog: HTMLDialogElement | null) => {
      if (!dialog) return;
      if (open && !dialog.open) dialog.showModal();
      if (!open && dialog.open) dialog.close();
    },
    [open],
  );

  const proposal = view.proposalView;
  const thresholds = config.probe.thresholds;
  const notes = feed.lines.filter((line) => line.kind === "sys");
  const primaryEnded = feed.calls.some((c) => c.role === "primary-oncall" && c.endedAt !== null);
  const runbook = !("runbook" in snapshot) || snapshot.runbook !== null;

  return (
    <dialog className="sheet" ref={sync} onClose={(event) => open && !event.currentTarget.open && onClose()} onClick={(event) => event.target === event.currentTarget && onClose()} aria-label="Inspector" data-testid="inspector">
      {open && (
        <div className="sheetin">
          <header className="sheethead">
            <div>
              <h2>Inspector</h2>
              {snapshot.incident && (
                <p>
                  <code>{snapshot.incident.id}</code> {snapshot.incident.service}
                </p>
              )}
            </div>
            <button className="close" onClick={onClose} aria-label="Close the inspector" autoFocus>
              <svg viewBox="0 0 14 14" aria-hidden="true">
                <path d="M2.5 2.5l9 9M11.5 2.5l-9 9" />
              </svg>
            </button>
          </header>
          <div className="sheetbody">
            {runbook && (
              <>
                <Section title="Postgres locks" state={view.applied ? "released" : view.locks ? "read live · blocking" : "not read yet"} open testid="inspect-locks">
                  <Locks view={view} />
                </Section>
                <Section title="Rollback proposal" state={proposal ? proposal.status.replaceAll("_", " ") : "not proposed"} open={view.reveal.proposal} testid="inspect-proposal">
                  <Leaders
                    rows={[
                      { label: "Action", value: `${proposal?.action ?? "rollback_checkout"} → ${proposal?.targetRelease ?? config.rollbackTarget}` },
                      ...(proposal
                        ? [
                            { label: "Approver", value: ROLE_NAME[proposal.authorizedRole] },
                            { label: "Bound to", value: `${proposal.callSid} · single use` },
                            { label: "Deadline", value: `${clock(proposal.expiresAt)} · ${Math.round(config.proposalTtlMs / 1000)} s from when it was issued` },
                          ]
                        : []),
                      { label: "Applies only by", value: `${config.codeLength} keypad digits, then #, on the live call` },
                      { label: "Actuations", value: `${snapshot.actuations.completed}${unfinishedAttempts(snapshot.actuations)}` },
                    ]}
                  />
                </Section>
              </>
            )}
            <Section title="Bridge lines" state={view.activeCall ? "1 on call" : "idle"} testid="inspect-lines">
              <Lines view={view} controls={controls} primaryEnded={primaryEnded} runbook={runbook} onClose={onClose} />
            </Section>
            <Section title="Voice budget" state={plural(snapshot.pools.length, "pool")} testid="inspect-pools">
              <Leaders
                rows={[
                  ...snapshot.pools.map((pool) => ({ label: pool.pool, value: `${usd(pool.reservedMicros)} reserved of ${usd(pool.capMicros)} · ${pool.active}/${pool.maxConcurrent} lines` })),
                  { label: "Call limit", value: `${mmss(config.maxCallSeconds)} · reserved before the call is answered` },
                ]}
              />
            </Section>
            {runbook && (
              <Section title="Independent probe" state={`${config.probe.rps} / s · uncached`} testid="inspect-probe">
                <Leaders
                  rows={[
                    { label: "Request", value: "POST /checkout · GET /version before and after" },
                    { label: "Window", value: `${view.windows.length} × ${Math.round(config.probe.windowMs / 1000)} s at ${config.probe.rps} / s` },
                    { label: "Bar", value: `error rate under ${(thresholds.maxErrorRate * 100).toFixed(1)}% · p99 under ${thresholds.maxP99Ms} ms · ${thresholds.minRequestsPerWindow}+ requests` },
                  ]}
                />
              </Section>
            )}
            <Section title="Relay protocol" state={plural(notes.length, "note")} testid="inspect-relay">
              <p className="empty">{config.transport === "twilio" ? "Twilio Conversation Relay · interruptible" : "Simulated Relay frames over a real WebSocket · interruptible"}</p>
              {notes.length > 0 && (
                <ol className="notes">
                  {notes.map((line) => (
                    <li key={line.id} className={line.tone}>
                      {line.text}
                    </li>
                  ))}
                </ol>
              )}
            </Section>
            <Section title="Incident ledger" state={plural(snapshot.timeline.length, "entry", "entries")} open={!runbook} testid="inspect-ledger">
              <ol className="ledger">
                {snapshot.timeline.map((entry) => (
                  <li key={entry.id}>
                    <time>{clock(entry.at)}</time>
                    <b>{entry.kind.replaceAll("_", " ")}</b>
                    <span>{entry.actor}</span>
                  </li>
                ))}
              </ol>
            </Section>
          </div>
        </div>
      )}
    </dialog>
  );
}
