import { useState, useSyncExternalStore, type MouseEvent } from "react";
import { api, type Config, type Snapshot } from "./api.ts";
import { CallPanel } from "./components/CallPanel.tsx";
import { Evidence } from "./components/Evidence.tsx";
import { Handset, TRANSPORT_LABEL } from "./components/Handset.tsx";
import { Hero, Stages } from "./components/Hero.tsx";
import { Results } from "./components/Results.tsx";
import { Tape } from "./components/Tape.tsx";
import { useBridge, useNow, type Bridge } from "./useBridge.ts";
import { useCall } from "./useCall.ts";
import { deriveView, type View } from "./view.ts";

type Page = "bridge" | "results";
const pageOf = (path: string): Page => (path === "/results" ? "results" : "bridge");

const pageListeners = new Set<() => void>();

function watchPage(listener: () => void): () => void {
  pageListeners.add(listener);
  window.addEventListener("popstate", listener);
  return () => {
    pageListeners.delete(listener);
    window.removeEventListener("popstate", listener);
  };
}

function usePage(): [Page, (event: MouseEvent<HTMLAnchorElement>) => void] {
  const page = pageOf(useSyncExternalStore(watchPage, () => location.pathname));
  const go = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    event.preventDefault();
    history.pushState(null, "", event.currentTarget.getAttribute("href")! + location.search);
    for (const listener of pageListeners) listener();
    window.scrollTo(0, 0);
  };
  return [page, go];
}

function rootState(page: Page, view: View | null) {
  return {
    "data-view": page,
    "data-call": view?.call ?? "none",
    "data-applied": view?.applied ? "1" : "0",
    "data-verified": view?.verified ? "1" : "0",
    "data-proposal": view?.proposal ?? "none",
    "data-locks": view?.locks ? "1" : "0",
    "data-handoff": String(view?.handoff ?? 0),
  };
}

function BridgeScreen({ bridge, config, snapshot, view, now }: { bridge: Bridge; config: Config; snapshot: Snapshot; view: View; now: number }) {
  const controls = useCall(config, snapshot, view.activeCall, bridge.refresh);
  const callerLabel = view.call === "secondary" ? "Secondary" : "Caller";
  return (
    <main className="bridge">
      <div className="left">
        <Hero view={view} />
        <Stages view={view} />
        <Tape feed={bridge.feed} ticks={bridge.ticks} skewMs={bridge.clockSkewMs} trafficRps={config.trafficRps} callerLabel={callerLabel} />
        <div className="lower">
          <CallPanel feed={bridge.feed} view={view} config={config} controls={controls} />
          <Evidence view={view} snapshot={snapshot} config={config} />
        </div>
      </div>
      <Handset view={view} feed={bridge.feed} config={config} controls={controls} now={now} onRestaged={bridge.refresh} />
    </main>
  );
}

function NoIncident({ onStaged }: { onStaged(): void }) {
  const [note, setNote] = useState<string | null>(null);
  const stage = () => api.restage().then(onStaged, (error: Error) => setNote(`The sandbox did not stage the fault: ${error.message}`));
  return (
    <main className="blank">
      <h1>No incident on the bridge</h1>
      <p>Stage the sandbox fault: the isolated checkout-service gets the bad release, and its alert arrives by signed webhook.</p>
      <button className="go" onClick={stage}>
        Stage the fault
      </button>
      {note && (
        <p className="callnote" role="alert">
          {note}
        </p>
      )}
    </main>
  );
}

export function App() {
  const [page, go] = usePage();
  const bridge = useBridge();
  const now = useNow(250, bridge.clockSkewMs);
  const { config, snapshot } = bridge;
  const incident = snapshot?.incident ?? null;
  const view = config && snapshot && incident ? deriveView(snapshot, bridge.feed, config, now) : null;

  const title = page === "results" ? "PageOut · Receipts" : `PageOut · ${incident ? `${incident.id} · ${incident.service}` : "Incident Bridge"}`;

  return (
    <div className="app" {...rootState(page, view)}>
      <title>{title}</title>
      <header className="top">
        <a className="brand" href="/" onClick={go} aria-label="PageOut">
          Page<i />Out
        </a>
        {incident && (
          <div className="inc">
            <b>{incident.id}</b>
            <span>{incident.service}</span>
            <em className="sev">{view?.hero.severity}</em>
          </div>
        )}
        <p className="sbx">
          {config && (
            <span className={`badge${config.transport === "twilio" ? " live" : ""}`} data-testid="transport-badge">
              {TRANSPORT_LABEL[config.transport]}
            </span>
          )}
          <span className="scope">One isolated checkout-service and Postgres 16 · no production systems</span>
        </p>
        <nav className="tabs" aria-label="Pages">
          <a href="/" onClick={go} className={page === "bridge" ? "cur" : ""} aria-current={page === "bridge" ? "page" : undefined}>
            Bridge
          </a>
          <a href="/results" onClick={go} className={page === "results" ? "cur" : ""} aria-current={page === "results" ? "page" : undefined}>
            Receipts
          </a>
        </nav>
      </header>
      {bridge.offline && <p className="offline" role="status">The bridge is not answering. Retrying.</p>}
      {page === "results" ? (
        <Results />
      ) : config && snapshot && view ? (
        <BridgeScreen bridge={bridge} config={config} snapshot={snapshot} view={view} now={now} />
      ) : snapshot && !incident ? (
        <NoIncident onStaged={bridge.refresh} />
      ) : (
        <main className="blank" aria-busy="true" />
      )}
    </div>
  );
}
