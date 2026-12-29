import { useState } from "react";
import { api, type IncidentSummary, type ProbeWindow, type Receipt, type Receipts, type RunReceipt, type Standing } from "../api.ts";
import { clock, day, median, ms, pct, plural, seconds, unfinishedAttempts, usd } from "../format.ts";
import { liveStore, useLiveStore } from "../liveStore.ts";
import { stageLabel } from "../queue.ts";
import { orderedReads } from "../reads.ts";
import { firstTokenRow, hasRunbookEvidence, interruptValue, ledgerTab, openQuestionRows, pastRunKind, refusalRows, releaseRow, voiceLoopBasis, type Source } from "../receipts.ts";
import { Leaders } from "./Evidence.tsx";
import { Foot } from "./Foot.tsx";
import { Strip } from "./Strip.tsx";

const RATE_NOTE = "Published rates: Voice $0.0085 / min on the phone line or $0.0040 / min in the browser, plus Conversation Relay $0.07 / min, per started minute.";

const AFTER_NOTE: Record<Standing["state"], string | null> = {
  open: "no keypad confirmation yet, so nothing has changed",
  applying: "the keypad code was accepted and the rollback is being applied",
  apply_failed: "the keypad code was accepted once, but the rollback did not complete",
  verifying: "the probe windows are still running",
  not_verified: null,
  recovered: null,
};

const PLANNER_BOUNDARY = "5 read or propose tools · none can confirm or execute";

function plannerRows(receipt: Receipt, evidence: boolean): { label: string; value: string }[] {
  const planner = receipt.planner;
  if (planner.mode === "deterministic") {
    const router = { label: "Planner", value: `Deterministic router · ${receipt.transport === "local" ? "$0 local mode" : "$0 model spend"}` };
    if (!evidence) return [router, { label: "Language model", value: "none in this run" }];
    return [
      router,
      { label: "Language model", value: "none · ANTHROPIC_API_KEY is not set" },
      { label: "Refusals", value: "decided in code · logged in the ledger" },
      { label: "Approval", value: "keypad digits on the live call only" },
    ];
  }
  const settled = planner.requests - planner.interrupted - planner.failed;
  return [
    { label: "Planner", value: evidence ? "LLM tool calling · refusals decided in code first" : "Questions about attached notes" },
    { label: "Language model", value: planner.model },
    { label: "Model endpoint", value: planner.endpoint },
    { label: "Time to first token", value: planner.ttftMs.length ? `median ${ms(median(planner.ttftMs))} · worst ${ms(Math.max(...planner.ttftMs))} · ${plural(planner.ttftMs.length, "request")}` : "no request yet" },
    { label: "Tokens", value: `${planner.inputTokens.toLocaleString("en-US")} in · ${planner.outputTokens.toLocaleString("en-US")} out · ${plural(planner.requests, "request")}` },
    { label: "Model spend", value: `${usd(planner.costMicros)} this incident · ${usd(planner.committedMicros)} of the ${usd(planner.capMicros)} cap used` },
    { label: "Requests", value: `${settled} completed · ${planner.interrupted} cut by an interrupt · ${planner.failed} failed` },
    { label: "Fell back to the router", value: `${plural(planner.turnsOverCap, "turn")} at the cap · ${plural(planner.failed, "turn")} on a failed request` },
    { label: "Model tools", value: evidence ? PLANNER_BOUNDARY : "None" },
  ];
}

function WindowRows({ label, run, bad }: { label(w: ProbeWindow): string; run: RunReceipt; bad?: boolean }) {
  return (
    <>
      {run.windows.map((w) => (
        <tr key={`${run.id}-${w.index}`} className={bad ? "bad" : ""}>
          <td>{label(w)}</td>
          <td className="xs">{w.releaseAfter}</td>
          <td>
            {w.errors}/{w.requests}
            {w.errors ? ` (${pct(w.errorRate)}%)` : ""}
          </td>
          <td className="xs">{ms(w.p50Ms)}</td>
          <td>{ms(w.p99Ms)}</td>
          <td className="xs">{ms(w.maxMs)}</td>
          <td>
            <span className={`tag ${w.passed ? "ok" : "no"}`}>{w.passed ? "clean" : "fails bar"}</span>
          </td>
        </tr>
      ))}
    </>
  );
}

function Measured({ receipt, calibration, source, standing, actuated }: { receipt: Receipt; calibration: RunReceipt | null; source: Source; standing: Standing | null; actuated: string | null }) {
  const base = receipt.baseline?.windows[0] ?? null;
  const verify = receipt.verify;
  const state = standing?.state ?? (verify ? (verify.passed ? "recovered" : "not_verified") : receipt.rollback ? "verifying" : "open");
  const note = standing?.verification?.outcome === "interrupted" ? "the probe stopped before it finished, so recovery is unknown" : AFTER_NOTE[state];
  const measured = note ? null : verify;
  const after = measured?.windows ?? [];
  const afterRequests = after.reduce((n, w) => n + w.requests, 0);
  const afterErrors = after.reduce((n, w) => n + w.errors, 0);
  const clean = after.filter((w) => w.passed).length;
  const probe = receipt.probe;
  const bar = (receipt.baseline ?? verify)?.thresholds ?? probe?.thresholds ?? null;
  const total = probe ? Math.round((probe.windowMs / 1000) * probe.rps) : (base?.requests ?? 0);
  const blocker = receipt.diagnosis?.snapshot.blockers[0];

  return (
    <>
      <section className="rs">
        <h2 className="rh">Checkout before and after the keypad-confirmed rollback</h2>
        <p className="rd">
          The probe sends uncached checkout requests {probe ? `at ${probe.rps} per second` : "at a fixed rate"} and checks the release before and after each window.
        </p>
        <div className="ba">
          <div className="b">
            <span>No action · {base?.releaseBefore ?? receipt.incident.suspectRelease}</span>
            <b>{base ? `${base.errors}/${base.requests} failed` : receipt.rollback ? "not measured" : "measuring"}</b>
            <em>{base ? `${pct(base.errorRate)}% · p99 ${ms(base.p99Ms)}` : receipt.rollback ? "the rollback was confirmed before the baseline window finished, so it was discarded" : "the baseline window is still running"}</em>
            <Strip total={total} sequence={base?.sequence ?? ""} count={base?.requests ?? 0} good={false} />
          </div>
          <i className="to">→</i>
          <div className={`a${state === "not_verified" || state === "apply_failed" ? " unverified" : measured ? "" : " waiting"}`} data-testid="after-rollback">
            <span>After rollback · {receipt.rollback?.targetRelease ?? (state === "apply_failed" ? "rollback did not complete" : "not rolled back yet")}</span>
            <b>{measured ? `${afterErrors}/${afterRequests} failed` : "—"}</b>
            <em>{measured ? `${clean}/${after.length} windows clean · worst p99 ${ms(Math.max(...after.map((w) => w.p99Ms)))}` : (note ?? "no probe result recorded")}</em>
            <Strip total={total * 3} sequence={after.map((w) => w.sequence).join("")} count={afterRequests} good={Boolean(measured?.passed)} />
          </div>
        </div>
      </section>

      <section className="rs">
        <h3 className="rh">Probe windows</h3>
        <p className="rd">
          {bar ? `Bar fixed before the run: at least ${bar.minRequestsPerWindow} requests per window, under ${pct(bar.maxErrorRate)}% errors, p99 under ${bar.maxP99Ms} ms, and the expected release on ` : "The probe has not told this bridge its bar yet. It checks the expected release on "}
          <code>/version</code> at both ends.
          {calibration ? " Calibration ran on the good release first." : ""}
        </p>
        <div className="scroll">
          <table className="rt">
            <thead>
              <tr>
                <th>Run</th>
                <th className="xs">Release</th>
                <th>Failed</th>
                <th className="xs">p50</th>
                <th>p99</th>
                <th className="xs">Max</th>
                <th>Verdict</th>
              </tr>
            </thead>
            <tbody>
              {calibration && <WindowRows run={calibration} label={() => "Calibration"} />}
              {receipt.baseline && <WindowRows run={receipt.baseline} label={() => "No-action baseline"} bad />}
              {verify && <WindowRows run={verify} label={(w) => `Window ${w.index}`} />}
            </tbody>
          </table>
        </div>
      </section>

      <div className="two">
        <section className="rs">
          <h3 className="rh">What Postgres showed</h3>
          <p className="rd">
            Read live from <code>pg_stat_activity</code>, <code>pg_locks</code> and <code>pg_blocking_pids()</code> when the caller asked.
          </p>
          {blocker ? (
            <Leaders
              rows={[
                { label: "Blocking PID", value: String(blocker.pid) },
                { label: "Process", value: blocker.applicationName },
                { label: "Lock", value: `${blocker.locks[0]?.mode} on ${blocker.locks[0]?.relation}` },
                { label: "Held", value: seconds(blocker.heldMs) },
                { label: "Waiting", value: plural(receipt.diagnosis!.snapshot.waitingTotal, "checkout backend") },
                { label: "Query", value: blocker.query },
                ...openQuestionRows(receipt.openQuestions),
              ]}
            />
          ) : (
            <p className="none">The caller has not asked for the locks in this incident.</p>
          )}
        </section>
        <section className="rs" data-testid="allowed-change">
          <h3 className="rh">The one allowed change</h3>
          <p className="rd">
            Allowlisted <code>rollback_checkout</code>, single-use idempotency key, confirmed only by out-of-band keypad digits on the bound call.
          </p>
          {receipt.rollback ? (
            <Leaders
              rows={[
                { label: "Release", value: `${receipt.incident.suspectRelease} → ${receipt.rollback.targetRelease}` },
                { label: "Terminated", value: receipt.rollback.terminatedPids.length ? `PID ${receipt.rollback.terminatedPids.join(", ")} · pg_terminate_backend` : "nothing · the reconciler was between lock cycles" },
                { label: "Keypad # → applied", value: receipt.rollback.keypadToAppliedMs === null ? "—" : `${receipt.rollback.keypadToAppliedMs} ms` },
                { label: "Keypad # → verified", value: receipt.rollback.keypadToVerifiedMs === null ? "not verified" : `${seconds(receipt.rollback.keypadToVerifiedMs)} · ${after.length} windows` },
                { label: "Actuations", value: `${receipt.rollback.actuations} · ${plural(receipt.acceptedConfirmations, "accepted confirmation")}` },
                releaseRow(source, receipt),
              ]}
            />
          ) : state === "apply_failed" ? (
            <Leaders
              rows={[
                { label: "Confirmation", value: "accepted once · rollback did not complete" },
                ...(actuated ? [{ label: "Actuations", value: actuated }] : []),
                releaseRow(source, receipt),
                { label: "Verification", value: "not run · nothing is verified" },
              ]}
            />
          ) : (
            <p className="none">{state === "applying" ? "Keypad code accepted. The rollback is being applied." : "Not applied. Only keypad digits on the primary on-call's live call can apply it."}</p>
          )}
        </section>
      </div>
    </>
  );
}

function Report({ receipt, calibration, receipts, source }: { receipt: Receipt; calibration: RunReceipt | null; receipts: Receipts; source: Source }) {
  const standing = source === "live" ? receipts.standing : null;
  const actuations = source === "live" ? receipts.actuations : receipt.rollback ? { attempts: receipt.rollback.actuations, completed: receipt.rollback.actuations } : null;
  const actuated = actuations ? `${plural(actuations.completed, "actuation")}${unfinishedAttempts(actuations)}` : null;
  const turns = receipt.voice.turns.map((t) => t.firstTokenMs);
  const interrupt = receipt.voice.interrupts.find((i) => i.activeReply);
  const simulated = receipt.transport === "local";
  const reserved = receipt.calls.reduce((n, c) => n + c.reservedMicros, 0);
  const atRates = receipt.calls.reduce((n, c) => n + (c.publishedRateMicros ?? 0), 0);
  const tests = receipts.tests;
  const refused = refusalRows(receipt.refusals);
  const intake = source === "recorded" ? receipts.recorded?.intake : undefined;
  const evidence = hasRunbookEvidence(receipt);

  return (
    <>
      {evidence ? (
        <Measured receipt={receipt} calibration={calibration} source={source} standing={standing} actuated={actuated} />
      ) : (
        <section className="rs" data-testid="no-runbook">
          <h2 className="rh">{receipt.incident.title}</h2>
          <p className="rd">Nothing has been measured or changed on {receipt.incident.service} for this incident: no probe run, no checks, no fix. An incident on a service without a runbook is briefed, acknowledged and handed off.</p>
        </section>
      )}

      {(evidence || refused.length > 0) && (
      <section className="rs" data-testid="refusals">
        <h3 className="rh">
          Refused approvals · {plural(receipt.refusals.length, "refusal")} in this run{actuated ? ` · ${actuated}` : ""}
        </h3>
        <p className="rd">
          Every attempt listed here was made in this run and left the stage, the proposal, the actuation count and the release on /version untouched. Out-of-band keypad confirmation is a signal on one call for one proposal. It is not identity and not a second factor.
        </p>
        {refused.length ? (
          <div className="scroll">
            <table className="rt rm">
              <thead>
                <tr>
                  <th>Attempt</th>
                  <th className="xs">Channel</th>
                  <th>Result</th>
                  <th>This run</th>
                </tr>
              </thead>
              <tbody>
                {refused.map((c) => (
                  <tr key={c.attempt}>
                    <td>{c.attempt}</td>
                    <td className="xs">{c.channel}</td>
                    <td>
                      <span className="tag rf">{c.result}</span>
                    </td>
                    <td>
                      <span className="tag ok">refused {c.seen}×</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="none">No approval attempt was refused in this run.</p>
        )}
      </section>
      )}

      <div className="two">
        <section className="rs" data-testid="voice-loop">
          <h3 className="rh">Voice loop, measured in the bridge</h3>
          <p className="rd">Timings inside the bridge only. Not what a caller hears: speech-to-text, text-to-speech and the phone network come on top.</p>
          <Leaders
            rows={[
              { label: "Measured on", value: voiceLoopBasis(receipt) },
              { label: "Interrupt → reply cancelled", value: interruptValue(interrupt) },
              { label: "Tokens sent before the cut", value: interrupt ? String(interrupt.tokensSentBefore) : "—" },
              firstTokenRow(turns),
              { label: "Caller-heard latency", value: "not measured by the bridge" },
            ]}
          />
        </section>
        <section className="rs">
          <h3 className="rh">Admission and call control</h3>
          <p className="rd">Each call reserves its full time limit plus a $0.15 model allowance before it is answered. Calls with an invite code draw on their own capacity. {RATE_NOTE}</p>
          <Leaders
            rows={[
              ...receipt.pools.map((p) => ({ label: p.pool, value: `${usd(p.reservedMicros)} reserved of ${usd(p.capMicros)} · ${p.active}/${p.maxConcurrent} lines in use` })),
              {
                label: "Calls in this incident",
                value: receipt.calls.length
                  ? `${plural(receipt.calls.length, "call")} · ${receipt.calls.reduce((n, c) => n + (c.seconds ?? 0), 0)} s · ${usd(reserved)} reserved · ${usd(atRates)} at published rates${simulated ? " · simulated, nothing billed" : ""}`
                  : "none answered yet",
              },
              { label: "Over budget", value: "<Reject reason=\"busy\"/> as the first verb" },
              { label: "Signatures", value: "X-Twilio-Signature on webhooks and the WSS upgrade" },
              ...(intake ? [{ label: "Tampered alert", value: `HTTP ${intake.tamperedAlertStatus}` }] : []),
              { label: "Test suite", value: tests ? `${tests.passed}/${tests.passed + tests.failed} passed on real Postgres · ${day(tests.generatedAt)}` : "not run on this checkout" },
            ]}
          />
        </section>
      </div>

      <section className="rs" data-testid="planner">
        <h3 className="rh">Conversation planner</h3>
        <p className="rd">
          {receipt.planner.mode === "llm"
            ? !evidence ? "The model answers questions from the alert notes. It has no tools to inspect or change services." : "A language model words the answers and picks which read to run. Spoken digits, a spoken approval, caller ID and prompt injection are refused in code before it is called, and it never receives the keypad code."
            : evidence
              ? "Every turn is routed by fixed rules in code. Setting ANTHROPIC_API_KEY adds a language model for freeform questions, under a hard spend cap, with the same keypad-only approval."
              : "Every turn is routed by fixed rules in code."}
        </p>
        <Leaders rows={plannerRows(receipt, evidence)} />
      </section>

      <section className="rs np">
        <h3 className="rh">Not proven yet</h3>
        <ul>
          {simulated && <li>Phone network: in this run the Relay frames came from the local call simulator over a real WebSocket. Real audio, speech recognition and a handset keypad need the Twilio transport.</li>}
          <li>Caller-heard greeting, turn latency and interrupt cut time are unmeasured.</li>
          <li>
            {receipt.planner.mode === "llm"
              ? receipt.planner.requests > 0
                ? "The language model only reads and proposes. Approvals never depend on it, and only the calls in this receipt were tested against the live model."
                : "The language model only reads and proposes. No model request ran in this incident; approvals never depend on it."
              : "The planner in this run is deterministic intent routing with no language model. Approvals never depend on it."}
          </li>
          {evidence && <li>Sandbox scope: one isolated checkout service and one Postgres. No customer systems, no claim of production safety.</li>}
        </ul>
      </section>
    </>
  );
}

const RECEIPTS_EVERY_MS = 4000;

export const receiptsStore = (incidentId?: string | null) => liveStore<{ receipts: Receipts | null; failed: boolean }>({ receipts: null, failed: false }, (store) => {
  let closed = false;
  const reads = orderedReads(
    () => api.receipts(incidentId ?? undefined),
    (answer) => {
      if (!closed) store.set(answer.ok ? { receipts: answer.value, failed: false } : { ...store.get(), failed: true });
    },
  );
  void reads.read();
  const timer = window.setInterval(reads.poll, RECEIPTS_EVERY_MS);
  return () => {
    closed = true;
    window.clearInterval(timer);
  };
});

type ResultsProps = { incidentId?: string; incidents: IncidentSummary[] | null; onShow(incidentId: string): void };

export function Results({ incidentId, incidents, onShow }: ResultsProps) {
  const { receipts, failed } = useLiveStore(receiptsStore, incidentId);
  const [choice, setChoice] = useState<Source | null>(null);

  if (!receipts) return <main className="results">{failed ? <p className="none">The bridge is not answering.</p> : null}</main>;
  const proven = receipts.recorded?.receipt ?? null;
  const answered = receipts.live !== null && (receipts.live.rollback !== null || receipts.live.calls.length > 0);
  const source: Source = proven && (!receipts.live || (choice ?? (answered ? "live" : "recorded")) === "recorded") ? "recorded" : "live";
  const receipt = source === "live" ? receipts.live : proven;
  const ledger = ledgerTab(receipts.live?.incident ?? null, incidents, failed);
  const showLedger = () => {
    setChoice("live");
    if (ledger.incidentId && ledger.incidentId !== receipts.live?.incident.id) onShow(ledger.incidentId);
  };

  return (
    <main className="results" data-testid="results">
      <section className="rs lead">
        <div className="src" role="tablist" aria-label="Which incident to show">
          <button role="tab" aria-selected={source === "live"} className={source === "live" ? "cur" : ""} disabled={ledger.incidentId === null} onClick={showLedger} data-testid="ledger-tab">
            {ledger.label}
          </button>
          <button role="tab" aria-selected={source === "recorded"} className={source === "recorded" ? "cur" : ""} disabled={!proven} onClick={() => setChoice("recorded")} data-testid="recorded-tab">
            {proven ? `${proven.incident.id} · ${stageLabel(proven.incident.stage)}` : "No past run"}
          </button>
        </div>
        <p className="rd" data-testid="receipt-source">
          {!receipt ? (
            "No incident yet."
          ) : source === "live" ? (
            `${receipt.incident.id} · ${receipt.incident.service} · ${stageLabel(receipt.incident.stage)} · read from the incident ledger at ${clock(receipt.generatedAt)}. ${receipt.transport === "local" ? "Simulated call." : ""}`
          ) : (
            <>
              <b>
                Recorded run · {receipt.incident.id} · {receipt.incident.service} · ended {day(receipt.incident.resolvedAt ?? receipts.recorded!.generatedAt)}.
              </b>{" "}
              {pastRunKind(receipt.transport)}.
            </>
          )}
        </p>
        {failed ? (
          <p className="callnote" role="alert" data-testid="receipts-stale">
            Receipts could not refresh. {receipts.live ? `This is the incident ledger as read at ${clock(receipts.live.generatedAt)}, and it may be out of date.` : "What is shown may be out of date."}
          </p>
        ) : (
          receipts.live &&
          hasRunbookEvidence(receipts.live) &&
          receipts.probeReachable === false && (
            <p className="rd" role="status" data-testid="probe-status">
              The independent probe is not answering right now. Everything here is read from the saved incident ledger.
            </p>
          )
        )}
      </section>
      {receipt && <Report receipt={receipt} calibration={source === "recorded" ? (receipts.recorded?.calibration ?? null) : null} receipts={receipts} source={source} />}
      {receipt && <section className="rs" data-testid="transport">
        <h3 className="rh">Call connection</h3>
        <p className="rd">{source === "recorded" ? receipts.recorded?.scope : receipt.transport === "local" ? "Local call simulator · typed Conversation Relay messages" : "Twilio Conversation Relay"}</p>
      </section>}
      <Foot />
    </main>
  );
}
