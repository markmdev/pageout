import { useState, useSyncExternalStore, type CSSProperties, type MouseEvent } from "react";
import { api, type Config, type Snapshot } from "./api.ts";
import { CallPanel } from "./components/CallPanel.tsx";
import { Field } from "./components/Field.tsx";
import { Handset, TRANSPORT_LABEL } from "./components/Handset.tsx";
import { Hero, Stages } from "./components/Hero.tsx";
import { Inspector } from "./components/Inspector.tsx";
import { Results } from "./components/Results.tsx";
import { Scope } from "./components/Scope.tsx";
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

const INSPECT_HASH = "#inspect";

const hashListeners = new Set<() => void>();
const inspectLinked = (): boolean => location.hash === INSPECT_HASH;

function watchHash(listener: () => void): () => void {
  hashListeners.add(listener);
  window.addEventListener("hashchange", listener);
  return () => {
    hashListeners.delete(listener);
    window.removeEventListener("hashchange", listener);
  };
}

function useInspector(): [boolean, (open: boolean) => void] {
  const open = useSyncExternalStore(watchHash, inspectLinked);
  const set = (next: boolean) => {
    if (next === inspectLinked()) return;
    history.replaceState(null, "", location.pathname + location.search + (next ? INSPECT_HASH : ""));
    for (const listener of hashListeners) listener();
  };
  return [open, set];
}

type BridgeScreenProps = { bridge: Bridge; config: Config; snapshot: Snapshot; view: View; now: number; inspecting: boolean; inspect(open: boolean): void };

function BridgeScreen({ bridge, config, snapshot, view, now, inspecting, inspect }: BridgeScreenProps) {
  const controls = useCall(config, snapshot, view.activeCall, bridge.refresh);
  const callerLabel = view.call === "secondary" ? "Secondary" : "Caller";
  const [dockPx, setDockPx] = useState(0);
  const dock: CSSProperties & { "--dock": string } = { "--dock": `${dockPx}px` };
  return (
    <main className="bridge" style={dock}>
      <div className="left">
        <Hero view={view} />
        <Stages view={view} />
        <Scope feed={bridge.feed} ticks={bridge.ticks} skewMs={bridge.clockSkewMs} trafficRps={config.trafficRps} callerLabel={callerLabel} />
        {bridge.feed.lines.length > 0 && <CallPanel feed={bridge.feed} view={view} controls={controls} keypadDocked={dockPx > 0} />}
        <p className="foot">Sandbox · one isolated checkout-service and Postgres 16 · no production systems</p>
      </div>
      <Handset view={view} feed={bridge.feed} snapshot={snapshot} config={config} controls={controls} now={now} inspecting={inspecting} onRestaged={bridge.refresh} onInspect={() => inspect(true)} onKeypadDock={setDockPx} />
      <Inspector open={inspecting} onClose={() => inspect(false)} view={view} snapshot={snapshot} config={config} feed={bridge.feed} controls={controls} />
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
  const [inspecting, inspect] = useInspector();
  const bridge = useBridge();
  const now = useNow(250, bridge.clockSkewMs);
  const { config, snapshot } = bridge;
  const incident = snapshot?.incident ?? null;
  const view = config && snapshot && incident ? deriveView(snapshot, bridge.feed, config, now) : null;

  const title = page === "results" ? "PageOut · Receipts" : `PageOut · ${incident ? `${incident.id} · ${incident.service}` : "Incident Bridge"}`;

  return (
    <div className="app" {...rootState(page, view)}>
      <title>{title}</title>
      {page === "bridge" && view && snapshot && (
        <Field turbulence={view.verified ? 0 : view.applied ? 0.2 : snapshot.traffic.errorRate} voiceAt={view.activeCall ? (bridge.feed.toks.at(-1)?.at ?? 0) - bridge.clockSkewMs : null} />
      )}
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
        {config && (
          <p className={`via${config.transport === "twilio" ? " live" : ""}`}>
            <svg viewBox="0 0 16 12" aria-hidden="true">
              <path d="M1 6h2.2l1.6-4 2.4 8 2.2-6 1.4 2H15" />
            </svg>
            <span data-testid="transport-badge">{TRANSPORT_LABEL[config.transport]}</span>
          </p>
        )}
        {page === "bridge" && view && (
          <button className="inspect" onClick={() => inspect(true)} aria-haspopup="dialog" data-testid="inspect">
            <svg viewBox="0 0 14 14" aria-hidden="true">
              <path d="M1.5 3.5h11M1.5 7h11M1.5 10.5h11" />
              <circle cx="9.5" cy="3.5" r="1.6" />
              <circle cx="4.5" cy="7" r="1.6" />
              <circle cx="8" cy="10.5" r="1.6" />
            </svg>
            Inspect
          </button>
        )}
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
        <BridgeScreen bridge={bridge} config={config} snapshot={snapshot} view={view} now={now} inspecting={inspecting} inspect={inspect} />
      ) : snapshot && !incident ? (
        <NoIncident onStaged={bridge.refresh} />
      ) : (
        <main className="blank" aria-busy="true" />
      )}
    </div>
  );
}
