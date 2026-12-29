import { useSyncExternalStore, type MouseEvent } from "react";
import { api, listIncidents, type IncidentSummary } from "../api.ts";
import { liveStore } from "../liveStore.ts";
import { orderedReads } from "../reads.ts";
import { isClosed, stageLabel } from "../queue.ts";
import { PasteAlert } from "./Connect.tsx";
import { stamp } from "../format.ts";

const QUEUE_EVERY_MS = 4000;

type Proof = { incidentId: string; verifiedMs: number };
type QueueState = { incidents: IncidentSummary[] | null; stale: boolean; proof: Proof | null };
export type Queue = QueueState & { refresh(): void };

let reload = () => {};

export const queueStore = liveStore<QueueState>({ incidents: null, stale: false, proof: null }, (store) => {
  let closed = false;
  let proofRead = false;
  const loadProof = () => {
    proofRead = true;
    api.receipts().then(
      (receipts) => {
        const run = receipts.recorded?.receipt;
        const verifiedMs = run?.rollback?.keypadToVerifiedMs;
        if (!closed && run && typeof verifiedMs === "number") store.set({ ...store.get(), proof: { incidentId: run.incident.id, verifiedMs } });
      },
      () => {
        proofRead = false;
      },
    );
  };
  const incidents = orderedReads(listIncidents, (answer) => {
    if (closed) return;
    store.set(answer.ok ? { ...store.get(), incidents: answer.value, stale: false } : { ...store.get(), stale: true });
  });
  reload = () => {
    if (!proofRead) loadProof();
    void incidents.read();
  };
  reload();
  const timer = window.setInterval(() => {
    if (!proofRead) loadProof();
    incidents.poll();
  }, QUEUE_EVERY_MS);
  return () => {
    closed = true;
    window.clearInterval(timer);
    reload = () => {};
  };
});

const refresh = () => reload();

export function refreshIfMoved(seen: Pick<IncidentSummary, "id" | "stage">): void {
  const listed = queueStore.get().incidents?.find((incident) => incident.id === seen.id);
  if (listed && listed.stage !== seen.stage) reload();
}

export function useQueue(): Queue {
  return { ...useSyncExternalStore(queueStore.subscribe, queueStore.get), refresh };
}

function outcome(incident: IncidentSummary, proof: Proof | null): string {
  if (incident.stage === "verify_failed") return "Rolled back · unverified";
  if (incident.stage === "apply_failed") return "Rollback incomplete";
  if (incident.stage === "handed_off") {
    if (proof?.incidentId === incident.id) return `Handed off · verified in ${Math.round(proof.verifiedMs / 1000)} s`;
    return incident.resolvedAt ? "Handed off · verified" : "Handed off";
  }
  if (incident.stage !== "resolved") {
    if (incident.response === "handoff_prepared") return "Awaiting handoff";
    if (incident.response === "acknowledged") return "Acknowledged";
    return stageLabel(incident.stage);
  }
  return incident.targetRelease ? `Verified on ${incident.targetRelease}` : "Recovered";
}

type RowProps = { incident: IncidentSummary; proof: Proof | null; current: boolean; href: string; onOpen(event: MouseEvent<HTMLAnchorElement>): void };

function Row({ incident, proof, current, href, onOpen }: RowProps) {
  const closed = isClosed(incident);
  const recovered = Boolean(incident.resolvedAt);
  const missed = incident.stage === "verify_failed" || incident.stage === "apply_failed";
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(incident.openedAt)) / 60000));
  const age = minutes < 1 ? "now" : minutes < 60 ? `${minutes} min` : minutes < 1440 ? `${Math.floor(minutes / 60)} h` : `${Math.floor(minutes / 1440)} d`;
  return (
    <li>
      <a className={`incidents-row${closed ? " done" : ""}${recovered ? " recovered" : missed ? " missed" : ""}`} href={href} onClick={onOpen} aria-current={current ? "true" : undefined} data-testid={`incident-row-${incident.id}`}>
        <svg className="incidents-state" viewBox="0 0 14 14" aria-hidden="true">
          {recovered ? <path d="M2.8 7.4l2.8 2.8 5.6-6.2" /> : <circle cx="7" cy="7" r="3.4" />}
        </svg>
        <span className="incidents-id">{incident.id}</span>
        <span className="incidents-service" title={incident.service}>
          {incident.service}
        </span>
        <span className="incidents-sev">
          {incident.severity.toUpperCase()}
        </span>
        {!closed && <span className="incidents-line">{incident.title}</span>}
        <span className="incidents-outcome">
          <span>{outcome(incident, proof)}{!closed && incident.source === "public" && incident.service === "checkout-service" && incident.stage === "ingested" && " · Example"}</span>
          <time dateTime={incident.openedAt} title={`Opened ${stamp(incident.openedAt)}`}>{age}</time>
        </span>
      </a>
    </li>
  );
}

type IncidentListProps = {
  queue: Queue;
  selectedId: string | null;
  hrefFor(incidentId: string): string;
  onOpen(event: MouseEvent<HTMLAnchorElement>): void;
  onSendTest(): void;
  onCreated(id: string): void;
};

export function IncidentList({ queue, selectedId, hrefFor, onOpen, onSendTest, onCreated }: IncidentListProps) {
  const { incidents, stale, proof } = queue;
  const open = incidents?.filter((incident) => !isClosed(incident)) ?? [];
  const history = incidents?.filter(isClosed) ?? [];
  const previous = history.filter((incident) => incident.superseded && incident.source === "public");
  const earlier = previous.slice(1);
  const missed = earlier.filter((incident) => !incident.resolvedAt).length;
  const visible = history.filter((incident) => !incident.superseded || incident.source === "recorded" || incident === previous[0]);
  const group = (name: string, rows: IncidentSummary[], none: string) => (
    <section className="incidents-group" aria-labelledby={`incidents-${name}`}>
      <h2 id={`incidents-${name}`}>
        {name}
        <span>{rows.length}</span>
      </h2>
      {rows.length === 0 ? (
        <p className="incidents-none">{none}</p>
      ) : (
        <ul>
          {rows.map((incident) => (
            <Row key={incident.id} incident={incident} proof={proof} current={incident.id === selectedId} href={hrefFor(incident.id)} onOpen={onOpen} />
          ))}
        </ul>
      )}
    </section>
  );

  return (
    <nav className="incidents" aria-label="Incidents" aria-busy={incidents === null && !stale} data-testid="incident-list">
      <div className="incidents-scroll">
        <PasteAlert onCreated={onCreated} />
        {stale && (
          <p className="incidents-stale" role="status">
            {incidents ? "This list is not refreshing. Retrying." : "The incident list did not load. Retrying."}
          </p>
        )}
        {incidents && (
          <>
            {group("Open", open, "Nothing is open.")}
            {visible.length > 0 && group("History", visible, "")}
            {earlier.length > 0 && (
              <details className="earlier" open={earlier.some((row) => row.id === selectedId) || undefined}>
                <summary>Earlier checkout runs · {earlier.length}{missed > 0 && <span>{missed} unverified</span>}</summary>
                <ul>
                  {earlier.map((incident) => (
                    <Row key={incident.id} incident={incident} proof={proof} current={incident.id === selectedId} href={hrefFor(incident.id)} onOpen={onOpen} />
                  ))}
                </ul>
              </details>
            )}
          </>
        )}
      </div>
      <button className="incidents-add" onClick={onSendTest} aria-haspopup="dialog" data-testid="send-test-alert">
        <svg viewBox="0 0 14 14" aria-hidden="true">
          <path d="M7 2.5v9M2.5 7h9" />
        </svg>
        Send a test alert
      </button>
    </nav>
  );
}
