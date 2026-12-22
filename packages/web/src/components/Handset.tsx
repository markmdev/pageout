import { useCallback, useRef, useState } from "react";
import type { Config, IncidentSnapshot } from "../api.ts";
import { mmss } from "../format.ts";
import type { Feed } from "../model.ts";
import type { CallControls } from "../useCall.ts";
import { handOpenedKeypadKey, type View } from "../view.ts";
import { CallError, SimulatedCall } from "./CallError.tsx";
import { Controls } from "./CallPanel.tsx";
import { Countdown, Diagnosis, Handoff, Proposal, Verification } from "./Evidence.tsx";
import { Pickup } from "./Pickup.tsx";

const KEYS: [string, string][] = [["1", ""], ["2", "ABC"], ["3", "DEF"], ["4", "GHI"], ["5", "JKL"], ["6", "MNO"], ["7", "PQRS"], ["8", "TUV"], ["9", "WXYZ"], ["*", ""], ["0", "+"], ["#", ""]];
const KEYPAD_GLYPH = "M2 2h2v2H2zM6 2h2v2H6zM10 2h2v2h-2zM2 6h2v2H2zM6 6h2v2H6zM10 6h2v2h-2zM2 10h2v2H2zM6 10h2v2H6zM10 10h2v2h-2z";
const NOT_ON_CALL = "You are not on this call, so these keys do nothing.";
const ON_A_PHONE = "This call is on a phone. Key the code on that phone.";

type HandsetProps = {
  view: View;
  feed: Feed;
  snapshot: IncidentSnapshot;
  config: Config;
  controls: CallControls;
  now: number;
  inspecting: boolean;
  onRestaged(incidentId: string): void;
  onInspect(): void;
  onKeypadDock(heightPx: number): void;
};
type KeypadProps = Pick<HandsetProps, "view" | "feed" | "config" | "controls" | "now"> & { keyboard: boolean; onDock(heightPx: number): void; onClose: (() => void) | null };

function Keypad({ view, feed, config, controls, now, keyboard, onDock, onClose }: KeypadProps) {
  const [hit, setHit] = useState<string | null>(null);
  const [localNote, setLocalNote] = useState<{ text: string; at: number } | null>(null);
  const [docked, setDocked] = useState(false);
  const press = useRef((_key: string) => {});
  press.current = (key: string) => {
    setHit(key);
    window.setTimeout(() => setHit((current) => (current === key ? null : current)), 160);
    if (!controls.mine) return setLocalNote({ text: view.activeCall && !controls.simulated ? ON_A_PHONE : NOT_ON_CALL, at: now });
    setLocalNote(null);
    controls.press(key);
  };

  const listenForKeys = useCallback(
    (keys: HTMLDivElement | null) => {
      if (!keys || !keyboard) return;
      const onKey = (event: KeyboardEvent) => {
        if (event.metaKey || event.ctrlKey || event.altKey) return;
        if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
        if (KEYS.some(([key]) => key === event.key)) press.current(event.key);
      };
      document.addEventListener("keydown", onKey);
      return () => document.removeEventListener("keydown", onKey);
    },
    [keyboard],
  );

  const mine = controls.mine;
  const settle = useCallback(
    (pad: HTMLElement | null) => {
      if (!pad) return;
      const report = () => {
        const fixed = getComputedStyle(pad).position === "fixed";
        setDocked(fixed);
        onDock(fixed ? Math.round(pad.getBoundingClientRect().height) : 0);
      };
      const observer = new ResizeObserver(report);
      observer.observe(pad);
      report();
      if (mine) pad.scrollIntoView({ block: "nearest" });
      return () => {
        observer.disconnect();
        onDock(0);
      };
    },
    [mine, onDock],
  );

  const accepted = view.proposal === "accepted";
  const cells = accepted ? [..."•".repeat(config.codeLength)] : [...feed.entry.padEnd(config.codeLength, " ")];
  const note = localNote && now - localNote.at < 6000 ? localNote.text : view.pad.hint;
  const refused = view.pad.refused || note === localNote?.text;
  return (
    <section className={`padwrap${mine ? " mine" : ""}`} ref={settle} data-testid="keypad" aria-label="Phone keypad">
      <div className="padhead">
        <span>{view.pad.head}</span>
        {view.proposal === "pending" && <Countdown ttlMs={view.ttlMs} totalMs={config.proposalTtlMs} testId="pad-ttl" />}
        {onClose && (
          <button className="more" onClick={onClose}>
            Hide keypad
          </button>
        )}
        {docked && mine && (
          <button className="chip end" onClick={controls.hangup}>
            Hang up
          </button>
        )}
      </div>
      {docked && mine && <CallError controls={controls} />}
      <div
        className={`entry${view.proposal === "pending" ? " pend" : ""}${accepted ? " acc" : ""}${refused ? " err" : ""}${view.pad.overflow ? " over" : ""}`}
        key={view.pad.overflow ? "over" : refused ? `err-${feed.keypad?.at ?? localNote?.at}` : "entry"}
        data-testid="entry"
        aria-label={`Digits keyed: ${view.pad.keyed}`}
      >
        {cells.map((c, i) => (
          <span key={i} className={c === " " ? "" : "f"}>
            {c === " " ? "" : <b key={c}>{c}</b>}
          </span>
        ))}
        <span className={`hash${accepted ? " f" : ""}`}>#</span>
      </div>
      <div className="pad" ref={listenForKeys}>
        {KEYS.map(([key, letters]) => (
          <button key={key} className={`key${hit === key ? " hit" : ""}`} data-k={key} aria-label={`Key ${key}`} onClick={() => press.current(key)}>
            <b>{key}</b>
            <i>{letters}</i>
          </button>
        ))}
      </div>
      <p className={`padnote${refused ? " err" : ""}`} data-testid="padnote">
        {note}
      </p>
    </section>
  );
}

export function Handset({ view, feed, snapshot, config, controls, now, inspecting, onRestaged, onInspect, onKeypadDock }: HandsetProps) {
  const [padOpenFor, setPadOpenFor] = useState<string | null>(null);
  const live = view.activeCall;
  const callLine =
    view.call === "primary"
      ? "Primary on-call is on the call"
      : view.call === "secondary"
        ? "Secondary responder is on the call"
        : view.handoff >= 1
          ? "Call ended. The briefing is saved."
          : "Call ended";
  const armed = view.reveal.keypad === "armed";
  const handOpenKey = handOpenedKeypadKey(view);
  const padOpen = armed || (view.reveal.keypad === "on-demand" && padOpenFor === handOpenKey);

  return (
    <aside className="handset" aria-label="Handset">
      {view.call !== "none" && (
        <div className="disp" data-testid="call-status">
          <span data-testid="call-line">{callLine}</span>
          {live && <b>{mmss((now - live.startedAt) / 1000)}</b>}
          {live && <SimulatedCall controls={controls} />}
        </div>
      )}
      {!live && <Pickup view={view} config={config} controls={controls} onRestaged={onRestaged} snapshot={snapshot} />}
      {live && !view.runbook && controls.mine && <Controls view={view} controls={controls} hangUp />}
      <Diagnosis view={view} onInspect={onInspect} />
      {view.reveal.proposal && <Proposal view={view} snapshot={snapshot} config={config} />}
      {padOpen && (
        <Keypad view={view} feed={feed} config={config} controls={controls} now={now} keyboard={!inspecting} onDock={onKeypadDock} onClose={armed ? null : () => setPadOpenFor(null)} />
      )}
      {config.probe && view.reveal.verification && <Verification view={view} probe={config.probe} />}
      {view.reveal.handoff && <Handoff view={view} snapshot={snapshot} />}
      {view.reveal.keypad === "on-demand" && !padOpen && (
        <button className="padopen" onClick={() => setPadOpenFor(handOpenKey)} data-testid="keypad-open">
          <svg viewBox="0 0 14 14" aria-hidden="true">
            <path d={KEYPAD_GLYPH} />
          </svg>
          Open the phone keypad
        </button>
      )}
    </aside>
  );
}
