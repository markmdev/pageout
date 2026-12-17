import type { View } from "../view.ts";

const STAGES = ["Ingest", "Diagnose", "Propose", "Keypad confirm", "Apply", "Verify", "Handoff"];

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
      <div>
        <p className="kick">
          <i className="lamp" />
          <span>{hero.kicker}</span>
        </p>
        <h1>{hero.title}</h1>
        <p className="sub">{hero.sub}</p>
      </div>
      <dl className="stats">
        <div>
          <dt>Failed</dt>
          <dd>{hero.failed}</dd>
        </div>
        <div>
          <dt>p99</dt>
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
        <li key={name} className={i < view.stageIndex ? "done" : i === view.stageIndex ? "on" : ""} aria-current={i === view.stageIndex ? "step" : undefined}>
          <i />
          {name}
        </li>
      ))}
    </ol>
  );
}
