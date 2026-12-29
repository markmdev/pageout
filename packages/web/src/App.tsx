import { useCallback, useRef, useState, useSyncExternalStore, type ComponentProps, type CSSProperties, type MouseEvent } from "react";
import { api, type Config, type IncidentSnapshot } from "./api.ts";
import { CallError, SimulatedCall } from "./components/CallError.tsx";
import { CallPanel } from "./components/CallPanel.tsx";
import { Connect, type ConnectIntent } from "./components/Connect.tsx";
import { Activity, FinalChart } from "./components/Evidence.tsx";
import { Foot } from "./components/Foot.tsx";
import { Handset } from "./components/Handset.tsx";
import { Hero, Stages } from "./components/Hero.tsx";
import { IncidentList, refreshIfMoved, useQueue } from "./components/IncidentList.tsx";
import { Inspector } from "./components/Inspector.tsx";
import { Mark } from "./components/Mark.tsx";
import { Results } from "./components/Results.tsx";
import { Scope } from "./components/Scope.tsx";
import { mmss } from "./format.ts";
import type { PlainSnapshot } from "./incidentCopy.ts";
import { outcomeRead, reconcileCalls, ROLE_NAME, type CallView, type Feed } from "./model.ts";
import { frontIncident } from "./queue.ts";
import type { Levels } from "./scope.ts";
import { useBridge, useNow, useTraffic } from "./useBridge.ts";
import { useCall, type CallControls } from "./useCall.ts";
import { deriveView, type View } from "./view.ts";

const NO_LOCAL_CALLS: IncidentSnapshot["localCalls"] = [];
const NO_CALLS: CallView[] = [];
const INSPECT_HASH = "#inspect";
const INCIDENT_PARAM = "incident";
const DESKTOP = "(min-width:1024px)";

type Page = "incidents" | "receipts" | "missing";
const PAGE_PATH = { incidents: "/", receipts: "/results" } as const;
const pageOf = (path: string): Page => (path === PAGE_PATH.incidents ? "incidents" : path === PAGE_PATH.receipts ? "receipts" : "missing");

const locationListeners = new Set<() => void>();
const here = (): string => location.pathname + location.search + location.hash;

function watchLocation(listener: () => void): () => void {
  locationListeners.add(listener);
  window.addEventListener("popstate", listener);
  window.addEventListener("hashchange", listener);
  return () => {
    locationListeners.delete(listener);
    window.removeEventListener("popstate", listener);
    window.removeEventListener("hashchange", listener);
  };
}

function navigate(to: string, mode: "push" | "replace" = "push"): void {
  if (to === here()) return;
  if (mode === "push") history.pushState(null, "", to);
  else history.replaceState(null, "", to);
  for (const listener of locationListeners) listener();
}

function hrefTo(path: string, incidentId: string | null): string {
  const query = new URLSearchParams(location.search);
  if (incidentId) query.set(INCIDENT_PARAM, incidentId);
  else query.delete(INCIDENT_PARAM);
  const text = query.toString();
  return text ? `${path}?${text}` : path;
}

function follow(event: MouseEvent<HTMLAnchorElement>): void {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
  event.preventDefault();
  navigate(event.currentTarget.getAttribute("href")!);
}

function useRoute() {
  useSyncExternalStore(watchLocation, here);
  return {
    page: pageOf(location.pathname),
    incidentParam: new URLSearchParams(location.search).get(INCIDENT_PARAM),
    inspecting: location.hash === INSPECT_HASH,
  };
}

const inspect = (open: boolean): void => navigate(location.pathname + location.search + (open ? INSPECT_HASH : ""), "replace");

function watchDesktop(listener: () => void): () => void {
  const query = window.matchMedia(DESKTOP);
  query.addEventListener("change", listener);
  return () => query.removeEventListener("change", listener);
}

const useDesktop = (): boolean => useSyncExternalStore(watchDesktop, () => window.matchMedia(DESKTOP).matches);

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

let heardLevels: Levels = { input: 0, output: 0 };
const levelListeners = new Set<() => void>();

function hearLevels(input: number, output: number): void {
  heardLevels = { input, output };
  for (const listener of levelListeners) listener();
}

function watchLevels(listener: () => void): () => void {
  levelListeners.add(listener);
  return () => levelListeners.delete(listener);
}

function LiveScope(props: Omit<ComponentProps<typeof Scope>, "levels">) {
  return <Scope {...props} levels={useSyncExternalStore(watchLevels, () => heardLevels)} />;
}

type BridgeScreenProps = { feed: Feed; skewMs: number; config: Config; snapshot: IncidentSnapshot; view: View; controls: CallControls; now: number; inspecting: boolean; receiptsHref: string; onRestaged(incidentId: string): void };

function BridgeScreen({ feed, skewMs, config, snapshot, view, controls, now, inspecting, receiptsHref, onRestaged }: BridgeScreenProps) {
  const measured = snapshot.runbook !== null;
  const ticks = useTraffic(snapshot.traffic ? snapshot.incident.id : null);
  const callerLabel = controls.mine ? "You" : "Responder";
  const [dockPx, setDockPx] = useState(0);
  const dock: CSSProperties & { "--dock": string } = { "--dock": `${dockPx}px` };
  return (
    <div className="bridge" style={dock}>
      <div className="left">
        <Hero view={view} snapshot={snapshot} rollbackTarget={config.rollbackTarget} receiptsHref={receiptsHref} onNavigate={follow} />
        <Stages view={view} snapshot={snapshot} />
        {snapshot.traffic || view.activeCall ? <LiveScope feed={feed} ticks={ticks} skewMs={skewMs} trafficRps={config.trafficRps ?? 0} callerLabel={callerLabel} live={view.activeCall !== null} simulated={controls.simulated} runbook={snapshot.traffic ? snapshot.runbook : null} /> : measured && <FinalChart view={view} />}
        {!view.activeCall && <Activity snapshot={snapshot} />}
        {(feed.lines.length > 0 || view.activeCall) && <CallPanel feed={feed} view={view} controls={controls} keypadDocked={dockPx > 0} />}
        <Foot />
      </div>
      <Handset view={view} feed={feed} snapshot={snapshot} config={config} controls={controls} now={now} inspecting={measured && inspecting} onRestaged={onRestaged} onInspect={() => inspect(true)} onKeypadDock={setDockPx} />
      {measured && config.probe && <Inspector open={inspecting} onClose={() => inspect(false)} view={view} snapshot={snapshot} config={config} feed={feed} controls={controls} />}
    </div>
  );
}

function RecordedIncident({ snapshot, receiptsHref }: { snapshot: PlainSnapshot; receiptsHref: string }) {
  return (
    <div className="bridge recorded" data-testid="recorded-incident">
      <div className="left">
        <Hero snapshot={snapshot} receiptsHref={receiptsHref} onNavigate={follow} />
        <Stages snapshot={snapshot} />
        <Foot />
      </div>
    </div>
  );
}

function CallBar({ view, controls, now, href }: { view: View; controls: CallControls; now: number; href: string }) {
  const call = view.activeCall;
  if (!call) return null;
  return (
    <aside className="callbar" aria-label="Live call" data-testid="call-bar">
      <p>
        <b>{controls.mine ? "You are on the call" : "A call is live on this incident"}</b>
        <span>
          {ROLE_NAME[call.role]} · {mmss((now - call.startedAt) / 1000)}
          {view.proposal === "pending" ? ` · keypad code waiting, ${Math.ceil(view.ttlMs / 1000)} s left` : ""}
        </span>
        <SimulatedCall controls={controls} />
      </p>
      <a className="chip" href={href} onClick={follow}>
        Back to the call
      </a>
      {controls.mine && (
        <button className="chip end" onClick={controls.hangup}>
          Hang up
        </button>
      )}
      <CallError controls={controls} />
    </aside>
  );
}

const NOT_READY: Record<string, string> = {
  probe_unreachable: "The independent probe is not answering, so this checkout cannot be measured or rolled back from here yet. Retrying.",
  traffic_unreachable: "The storefront traffic feed is not answering, so this checkout cannot be measured or rolled back from here yet. Retrying.",
};

function NotReady({ snapshot, reason }: { snapshot: IncidentSnapshot; reason: string }) {
  const { id, service, severity, title } = snapshot.incident;
  return (
    <div className="blank" data-testid="not-ready">
      <h1>{title}</h1>
      <p>
        <code>{id}</code> {service} · {severity.toUpperCase()}
      </p>
      <p role="status">{NOT_READY[reason] ?? "The call settings did not load. Retrying."}</p>
    </div>
  );
}

function NoIncidents({ onSendTest, onStaged }: { onSendTest(): void; onStaged(incidentId: string): void }) {
  const [note, setNote] = useState<string | null>(null);
  const stage = () => api.restage().then(({ incidentId }) => onStaged(incidentId), (error: Error) => setNote(`The sample incident did not open: ${error.message}`));
  return (
    <div className="blank" data-testid="no-incidents">
      <h1>No incidents</h1>
      <p>Send a test alert for one of your services, or open the sample checkout incident.</p>
      <div className="blank-actions">
        <button className="go" onClick={onSendTest} aria-haspopup="dialog">
          Send a test alert
        </button>
        <button className="quiet" onClick={stage}>
          Open the sample incident
        </button>
      </div>
      {note && (
        <p className="callnote" role="alert">
          {note}
        </p>
      )}
    </div>
  );
}

function Missing({ incidentId }: { incidentId: string | null }) {
  return (
    <div className="blank missing" data-testid="not-found">
      <p className="missing-code">404</p>
      <h1>{incidentId ? "No incident here" : "Page not found"}</h1>
      <p>
        {incidentId ? (
          <>
            <code>{incidentId}</code> is not one of your incidents. Test alerts are only visible in the browser that sent them.
          </>
        ) : (
          <>
            Nothing lives at <code>{location.pathname}</code>.
          </>
        )}
      </p>
      <a className="go" href={hrefTo(PAGE_PATH.incidents, null)} onClick={follow}>
        Back to incidents
      </a>
    </div>
  );
}

export function App() {
  const { page, incidentParam, inspecting } = useRoute();
  const desktop = useDesktop();
  const queue = useQueue();
  const [connecting, setConnecting] = useState<ConnectIntent | null>(null);
  const listScroll = useRef(0);

  const front = frontIncident(queue.incidents ?? [])?.id ?? null;
  const incidentId = page === "missing" ? null : (incidentParam ?? (desktop || page === "receipts" ? front : null));
  const bridge = useBridge(incidentId);
  const now = useNow(250, bridge.clockSkewMs);
  const { config, configError, snapshot } = bridge;
  const calls = snapshot ? reconcileCalls(bridge.feed.calls, snapshot, now) : NO_CALLS;
  const controls = useCall(config?.transport ?? null, snapshot?.localCalls ?? NO_LOCAL_CALLS, calls, bridge.snapshotAskedAt, bridge.refresh, incidentId, hearLevels);
  const recorded = snapshot?.runbook === null && snapshot.recorded ? snapshot : null;
  const view = config && snapshot && !recorded ? deriveView(snapshot, bridge.feed, config, now, controls.callSid, outcomeRead(bridge.feed.calls, snapshot.timeline, bridge.callEndHeardAt, bridge.snapshotAskedAt)) : null;

  const shownId = snapshot?.incident?.id;
  const shownStage = snapshot?.incident?.stage;
  const empty = queue.incidents?.length === 0;
  const listing = page === "incidents" && !desktop && incidentParam === null && !empty;
  const lastMoved = useRef("");
  const lastScrollKey = useRef("");
  const syncApp = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) return;
      if (shownId && shownStage) {
        const key = `${shownId}:${shownStage}`;
        if (lastMoved.current !== key) {
          lastMoved.current = key;
          refreshIfMoved({ id: shownId, stage: shownStage });
        }
      }
      const scrollKey = `${listing ? 1 : 0}:${page}:${incidentParam ?? ""}`;
      if (lastScrollKey.current !== scrollKey) {
        lastScrollKey.current = scrollKey;
        window.scrollTo(0, listing ? listScroll.current : 0);
      }
      if (page === "incidents" && desktop && incidentParam === null && front) navigate(hrefTo(PAGE_PATH.incidents, front), "replace");
    },
    [shownId, shownStage, listing, page, incidentParam, desktop, front],
  );

  const open = (event: MouseEvent<HTMLAnchorElement>) => {
    if (listing) listScroll.current = window.scrollY;
    follow(event);
  };
  const created = (id: string) => {
    queue.refresh();
    setConnecting(null);
    navigate(hrefTo(PAGE_PATH.incidents, id));
  };

  const incident = snapshot?.incident ?? null;
  const receiptsHref = hrefTo(PAGE_PATH.receipts, incidentId);
  const title = page === "receipts" ? "PageOut · Receipts" : page === "missing" || bridge.notFound ? "PageOut · Not found" : `PageOut · ${incident ? `${incident.id} · ${incident.service}` : "Incidents"}`;
  const tab = (name: string, target: "incidents" | "receipts") => (
    <a href={hrefTo(PAGE_PATH[target], incidentParam)} onClick={follow} className={page === target ? "cur" : ""} aria-current={page === target ? "page" : undefined}>
      {name}
    </a>
  );

  return (
    <div className="app" ref={syncApp} {...rootState(page, view)} data-pane={listing ? "list" : "detail"}>
      <title>{title}</title>
      <header className="top">
        <a className="brand" href={hrefTo(PAGE_PATH.incidents, null)} onClick={follow}>
          <Mark />
          PageOut
        </a>
        <nav className="tabs" aria-label="Pages">
          {tab("Incidents", "incidents")}
          {tab("Receipts", "receipts")}
        </nav>
        {page === "incidents" && view && snapshot?.runbook && !listing && (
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
        <button className="connect-open" onClick={() => setConnecting("source")} aria-haspopup="dialog" data-testid="connect-open">
          Connect alert source
        </button>
      </header>
      {(bridge.offline || bridge.streamDown) && (
        <p className="offline" role="status">
          {bridge.offline ? "PageOut is not answering. Retrying." : "Live updates are interrupted. Reconnecting."}
        </p>
      )}
      {page === "missing" ? (
        <main className="solo">
          <Missing incidentId={null} />
        </main>
      ) : page === "receipts" ? (
        <>
          {view && <CallBar view={view} controls={controls} now={now} href={hrefTo(PAGE_PATH.incidents, incidentParam)} />}
          <Results incidentId={incidentId ?? undefined} incidents={queue.incidents} onShow={(id) => navigate(hrefTo(PAGE_PATH.receipts, id))} />
        </>
      ) : (
        <main className="desk">
          {(desktop || listing) && <IncidentList queue={queue} onCreated={created} selectedId={incidentId} hrefFor={(id) => hrefTo(PAGE_PATH.incidents, id)} onOpen={open} onSendTest={() => setConnecting("test")} />}
          {!listing && (
            <section className="pane" aria-label="Incident" aria-busy={incidentId !== null && !bridge.notFound && !recorded && !view && !(snapshot && configError)}>
              {!desktop && !empty && (
                <a className="back" href={hrefTo(PAGE_PATH.incidents, null)} onClick={follow} data-testid="back-to-incidents">
                  <svg viewBox="0 0 14 14" aria-hidden="true">
                    <path d="M8.5 2.5 4 7l4.5 4.5" />
                  </svg>
                  Incidents
                </a>
              )}
              {bridge.notFound ? (
                <Missing incidentId={incidentId} />
              ) : incidentId === null ? (
                empty && <NoIncidents onSendTest={() => setConnecting("test")} onStaged={created} />
              ) : recorded ? (
                <RecordedIncident snapshot={recorded} receiptsHref={receiptsHref} />
              ) : (
                config && snapshot && view && <BridgeScreen feed={bridge.feed} skewMs={bridge.clockSkewMs} config={config} snapshot={snapshot} view={view} controls={controls} now={now} inspecting={inspecting} receiptsHref={receiptsHref} onRestaged={created} />
              )}
              {snapshot && !recorded && !view && configError && <NotReady snapshot={snapshot} reason={configError} />}
            </section>
          )}
        </main>
      )}
      <Connect intent={connecting} transport={config?.transport ?? null} onClose={() => setConnecting(null)} onCreated={created} />
    </div>
  );
}
