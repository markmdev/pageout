import type { MouseEvent } from "react";
import { clock, stamp } from "../format.ts";
import {
  alertStatus,
  hasNoRunbook,
  LIVE_RELEASE,
  noRunbookLine,
  openFor,
  plainHeroCopy,
  recordedRun,
  resolvedStory,
  runbookOf,
  runbookRows,
  UNMEASURED,
  type AnySnapshot,
  type PlainSnapshot,
  type ResolvedStory,
  type RunbookRow,
} from "../incidentCopy.ts";
import { useNow } from "../useBridge.ts";
import type { View } from "../view.ts";
import { Strip } from "./Strip.tsx";

const GATE = "Keypad confirm";
const STAGES = ["Ingest", "Diagnose", "Propose", GATE, "Apply", "Verify", "Handoff"];
const ACKNOWLEDGE = "Acknowledge";
const ALERT_STAGES = ["Alert", ACKNOWLEDGE, "Handoff"];
const AGE_TICK_MS = 30_000;

type Navigate = (event: MouseEvent<HTMLAnchorElement>) => void;
type Subject = { view: View; snapshot?: AnySnapshot } | { view?: undefined; snapshot: PlainSnapshot };
type HeroProps = Subject & { rollbackTarget?: string; receiptsHref?: string; onNavigate?: Navigate };

export function Beacon({ steady }: { steady: boolean }) {
  return (
    <svg className={`beacon${steady ? " steady" : ""}`} viewBox="0 0 20 20" aria-hidden="true">
      <circle className="ring" cx="10" cy="10" r="4" />
      <circle className="ring late" cx="10" cy="10" r="4" />
      <circle className="core" cx="10" cy="10" r="3.2" />
    </svg>
  );
}

function Runbook({ name, rows }: { name: string; rows: RunbookRow[] }) {
  return (
    <section className="runbook" aria-label={`${name} runbook`} data-testid="runbook">
      <h2>
        <code>{name}</code> runbook
      </h2>
      <dl>
        {rows.map((row) => (
          <div key={row.label}>
            <dt>{row.label}</dt>
            <dd>
              <span>
                {row.text}
                {row.value && (
                  <>
                    {" "}
                    <code>{row.value}</code>
                  </>
                )}
              </span>
              {row.note && <small data-tone={row.note.tone}>{row.note.text}</small>}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function Resolved({ story, receiptsHref, onNavigate }: { story: ResolvedStory; receiptsHref: string; onNavigate?: Navigate }) {
  return (
    <div className="resolved" data-testid="resolved-story">
      <div className="proof">
        {story.before && (
          <div className="was" data-testid="resolved-before">
            <p>
              <b>
                {story.before.errors}/{story.before.requests}
              </b>{" "}
              failed
            </p>
            <Strip total={story.before.requests} sequence={story.before.sequence} count={story.before.requests} good={false} />
            <small>
              Before, on <code>{story.before.release}</code>
            </small>
          </div>
        )}
        {story.after && (
          <div className="now" data-testid="resolved-after">
            <p>
              <b>
                {story.after.errors}/{story.after.requests}
              </b>{" "}
              failed
            </p>
            <Strip total={story.after.requests} sequence={story.after.sequence} count={story.after.requests} good />
            <small>
              After
              {story.after.release && (
                <>
                  , on <code>{story.after.release}</code>
                </>
              )}
            </small>
          </div>
        )}
        {story.recoveredIn && (
          <div className="took" data-testid="resolved-recovery">
            <p>
              <b>{story.recoveredIn}</b>
            </p>
            <small>From keypad code to verified recovery</small>
          </div>
        )}
      </div>
      {story.lines.length > 0 && (
        <section className="story" aria-label="Recorded call">
          <h2>From the recorded call</h2>
          <ol>
            {story.lines.map((line) => (
              <li key={`${line.at} ${line.note}`} data-tone={line.tone}>
                <time dateTime={new Date(line.at).toISOString()}>{clock(new Date(line.at).toISOString())}</time>
                <b>{line.who}</b>
                <p>
                  {line.said && <q>{line.said}</q>} {line.note}
                </p>
              </li>
            ))}
          </ol>
        </section>
      )}
      {story.handoff && (
        <section className="note" aria-label="Handoff note" data-testid="resolved-handoff">
          <h2>Handoff note</h2>
          <blockquote>{story.handoff.spoken}</blockquote>
          <small>Spoken to the next responder on a fresh call</small>
        </section>
      )}
      <a className="receipts-link" href={receiptsHref} onClick={onNavigate} data-testid="resolved-receipts">
        Open the full receipts
        <svg viewBox="0 0 14 14" aria-hidden="true">
          <path d="M3 7h8M7.5 3.5 11 7l-3.5 3.5" />
        </svg>
      </a>
    </div>
  );
}

export function Hero({ view, snapshot, rollbackTarget, receiptsHref = "/results", onNavigate }: HeroProps) {
  const hero = view ? view.hero : plainHeroCopy(snapshot);
  const now = useNow(AGE_TICK_MS, 0);
  const recorded = recordedRun(snapshot);
  const story = recorded && resolvedStory(recorded);
  const runbook = runbookOf(snapshot);
  const alertOnly = hasNoRunbook(snapshot);
  const figures = !story && hero.measured;
  return (
    <section className="hero">
      <header className="hero-head">
        <h1>{hero.title}</h1>
        <p className="meta">
          <code>{hero.id}</code>
          <code>{hero.service}</code>
          <b data-resolved={hero.resolved || undefined}>{hero.severity}</b>
          {hero.resolvedAt ? (
            <time dateTime={hero.resolvedAt}>{stamp(hero.resolvedAt)}</time>
          ) : (
            hero.openedAt &&
            !hero.resolved && !snapshot?.incident?.superseded && (
              <time dateTime={hero.openedAt} title={`Opened ${stamp(hero.openedAt)}`}>
                {openFor(hero.openedAt, now)}
              </time>
            )
          )}
        </p>
      </header>
      {!story && hero.kicker && (
        <p className="kick">
          <Beacon steady={view?.applied ?? true} />
          <span data-testid="hero-kicker">{hero.kicker}</span>
        </p>
      )}
      {figures && (
        <p className="lead">
          {hero.big !== UNMEASURED && (
            <>
              <b data-testid="hero-number">{hero.big}</b>%{" "}
            </>
          )}
          {hero.caption}
          {hero.failed !== UNMEASURED && <span data-testid="hero-failed">{hero.failed}</span>}
        </p>
      )}
      <p className="sub">{story ? (story.summary ?? hero.sub) : alertOnly ? alertStatus(snapshot, view?.handoff ?? 0) : hero.sub}</p>
      {figures && (
        <dl className="stats">
          <div>
            <dt data-testid="hero-p99-label">{hero.p99Label}</dt>
            <dd>{hero.p99}</dd>
          </div>
          <div>
            <dt>{snapshot?.liveRelease ? LIVE_RELEASE : "Final release"}</dt>
            <dd className="rel" data-testid="live-release">
              {hero.release}
            </dd>
          </div>
        </dl>
      )}
      {story ? (
        <Resolved story={story} receiptsHref={receiptsHref} onNavigate={onNavigate} />
      ) : alertOnly ? (
        <p className="norunbook" data-testid="no-runbook">
          <span>{snapshot.briefing?.context ? "Attached notes" : noRunbookLine(hero.service)}</span>
          {snapshot.briefing?.context && <span className="reference-notes">{snapshot.briefing.context}</span>}
        </p>
      ) : (
        runbook && snapshot && !view?.activeCall && <Runbook name={runbook} rows={runbookRows(runbook, snapshot.incident?.targetRelease ?? rollbackTarget ?? null, snapshot.standing.state)} />
      )}
    </section>
  );
}

export function Stages({ view, snapshot }: Subject) {
  const alertOnly = hasNoRunbook(snapshot);
  if (!view && !alertOnly) return null;
  const unacknowledged = alertOnly && !snapshot.briefing?.acknowledgedBy;
  const names = alertOnly ? ALERT_STAGES : STAGES;
  const current = alertOnly ? (view?.handoff === 2 ? 3 : view?.handoff === 1 || snapshot.briefing?.acknowledgedBy ? 2 : 1) : (view?.stageIndex ?? 0);
  return (
    <ol className="stages" aria-label="Incident stages">
      {names.map((name, i) => (
        <li key={name} className={`${i < current && !(unacknowledged && name === ACKNOWLEDGE) ? "done" : i === current ? "on" : ""}${name === GATE ? " gate" : ""}`} aria-current={i === current ? "step" : undefined}>
          <svg viewBox="0 0 14 14" aria-hidden="true">
            <circle className="halo" cx="7" cy="7" r="6" />
            {name === GATE ? (
              <>
                <rect className="cap" x="1.5" y="1" width="11" height="12" rx="2.5" />
                <path className="hash" d="M5.5 4.2v5.6M8.5 4.2v5.6M4.2 5.6h5.6M4.2 8.4h5.6" />
              </>
            ) : (
              <circle className="dot" cx="7" cy="7" r="3" />
            )}
          </svg>
          <span>{name}</span>
        </li>
      ))}
    </ol>
  );
}
