import type { View } from "../view.ts";

const GATE = "Keypad confirm";
const STAGES = ["Ingest", "Diagnose", "Propose", GATE, "Apply", "Verify", "Handoff"];

export function Beacon({ steady }: { steady: boolean }) {
  return (
    <svg className={`beacon${steady ? " steady" : ""}`} viewBox="0 0 20 20" aria-hidden="true">
      <circle className="ring" cx="10" cy="10" r="4" />
      <circle className="ring late" cx="10" cy="10" r="4" />
      <circle className="core" cx="10" cy="10" r="3.2" />
    </svg>
  );
}

export function Hero({ view }: { view: View }) {
  const { hero } = view;
  return (
    <section className="hero">
      <div className="fig">
        <div>
          <span data-testid="hero-number">{hero.big}</span>
          <sup>%</sup>
        </div>
        <small>{hero.caption}</small>
      </div>
      <div className="say">
        <p className="kick">
          <Beacon steady={view.applied} />
          <span data-testid="hero-kicker">{hero.kicker}</span>
        </p>
        <h1>{hero.title}</h1>
        <p className="sub">{hero.sub}</p>
      </div>
      <dl className="stats">
        <div>
          <dt>Failed</dt>
          <dd data-testid="hero-failed">{hero.failed}</dd>
        </div>
        <div>
          <dt data-testid="hero-p99-label">{hero.p99Label}</dt>
          <dd>{hero.p99}</dd>
        </div>
        <div>
          <dt>Release on /version</dt>
          <dd className="rel" data-testid="live-release">
            {hero.release}
          </dd>
        </div>
      </dl>
    </section>
  );
}

export function Stages({ view }: { view: View }) {
  return (
    <ol className="stages" aria-label="Incident stages">
      {STAGES.map((name, i) => (
        <li key={name} className={`${i < view.stageIndex ? "done" : i === view.stageIndex ? "on" : ""}${name === GATE ? " gate" : ""}`} aria-current={i === view.stageIndex ? "step" : undefined}>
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
