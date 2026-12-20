import { useState, useSyncExternalStore, type CSSProperties, type MouseEvent } from "react";
import { api, type Config, type Snapshot } from "./api.ts";
import { CallPanel } from "./components/CallPanel.tsx";
import { Foot } from "./components/Foot.tsx";
import { Handset } from "./components/Handset.tsx";
import { Hero, Stages } from "./components/Hero.tsx";
import { Inspector } from "./components/Inspector.tsx";
import { Results } from "./components/Results.tsx";
import { Scope } from "./components/Scope.tsx";
import { mmss } from "./format.ts";
import { ROLE_NAME } from "./model.ts";
import { useBridge, useNow, useTraffic, type Bridge } from "./useBridge.ts";
import { useCall, type CallControls } from "./useCall.ts";
import { deriveView, type View } from "./view.ts";

const TRANSPORT_LABEL = { local: "Local Sandbox Bridge · Simulated Voice Transport", twilio: "Voice by Twilio Conversation Relay" } as const;
const NO_LOCAL_CALLS: Snapshot["localCalls"] = [];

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

type BridgeScreenProps = { bridge: Bridge; config: Config; snapshot: Snapshot; view: View; controls: CallControls; now: number; inspecting: boolean; inspect(open: boolean): void };

function BridgeScreen({ bridge, config, snapshot, view, controls, now, inspecting, inspect }: BridgeScreenProps) {
  const ticks = useTraffic();
  const callerLabel = view.call === "secondary" ? "Secondary" : "Caller";
  const [dockPx, setDockPx] = useState(0);
  const dock: CSSProperties & { "--dock": string } = { "--dock": `${dockPx}px` };
  return (
    <main className="bridge" style={dock}>
      <div className="left">
        <Hero view={view} />
        <Stages view={view} />
        <Scope feed={bridge.feed} ticks={ticks} skewMs={bridge.clockSkewMs} trafficRps={config.trafficRps} callerLabel={callerLabel} />
        {bridge.feed.lines.length > 0 && <CallPanel feed={bridge.feed} view={view} controls={controls} keypadDocked={dockPx > 0} />}
        <Foot />
      </div>
      <Handset view={view} feed={bridge.feed} snapshot={snapshot} config={config} controls={controls} now={now} inspecting={inspecting} onRestaged={bridge.refresh} onInspect={() => inspect(true)} onKeypadDock={setDockPx} />
      <Inspector open={inspecting} onClose={() => inspect(false)} view={view} snapshot={snapshot} config={config} feed={bridge.feed} controls={controls} />
    </main>
  );
}

function CallBar({ view, controls, now, back }: { view: View; controls: CallControls; now: number; back(event: MouseEvent<HTMLAnchorElement>): void }) {
  const call = view.activeCall;
  if (!call) return null;
  return (
    <aside className="callbar" aria-label="Live call" data-testid="call-bar">
      <p>
        <b>{controls.mine ? "You are on the call" : "A call is live on the bridge"}</b>
        <span>
          {ROLE_NAME[call.role]} · {mmss((now - call.startedAt) / 1000)}
          {view.proposal === "pending" ? ` · keypad code waiting, ${Math.ceil(view.ttlMs / 1000)} s left` : ""}
        </span>
      </p>
      <a className="chip" href="/" onClick={back}>
        Back to the call
      </a>
      {controls.mine && (
        <button className="chip end" onClick={controls.hangup}>
          Hang up
        </button>
      )}
    </aside>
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
  const controls = useCall(config?.transport ?? null, incident && snapshot ? snapshot.localCalls : NO_LOCAL_CALLS, bridge.feed.calls, bridge.refresh);
  const view = config && snapshot && incident ? deriveView(snapshot, bridge.feed, config, now, controls.callSid) : null;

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
            {page === "results" && <small>On the bridge now</small>}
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
        <>
          {view && <CallBar view={view} controls={controls} now={now} back={go} />}
          <Results />
        </>
      ) : config && snapshot && view ? (
        <BridgeScreen bridge={bridge} config={config} snapshot={snapshot} view={view} controls={controls} now={now} inspecting={inspecting} inspect={inspect} />
      ) : snapshot && !incident ? (
        <NoIncident onStaged={bridge.refresh} />
      ) : (
        <main className="blank" aria-busy="true" />
      )}
    </div>
  );
}
