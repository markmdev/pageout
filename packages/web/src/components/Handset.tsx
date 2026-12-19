import { useCallback, useRef, useState } from "react";
import { api, type Config, type Role, type Snapshot } from "../api.ts";
import { mmss, phone } from "../format.ts";
import type { Feed } from "../model.ts";
import type { CallControls } from "../useCall.ts";
import { handOpenedKeypadKey, type View } from "../view.ts";
import { Countdown, Diagnosis, Handoff, Proposal, Verification } from "./Evidence.tsx";

const KEYS: [string, string][] = [["1", ""], ["2", "ABC"], ["3", "DEF"], ["4", "GHI"], ["5", "JKL"], ["6", "MNO"], ["7", "PQRS"], ["8", "TUV"], ["9", "WXYZ"], ["*", ""], ["0", "+"], ["#", ""]];
const NO_CALL_NOTE = "No live call from this browser · the keypad only counts on the call";
export const TRANSPORT_LABEL = { local: "Local Sandbox Bridge · Simulated Voice Transport", twilio: "Voice by Twilio Conversation Relay" } as const;

type HandsetProps = {
  view: View;
  feed: Feed;
  snapshot: Snapshot;
  config: Config;
  controls: CallControls;
  now: number;
  inspecting: boolean;
  onRestaged(): void;
  onInspect(): void;
  onKeypadDock(heightPx: number): void;
};
type KeypadProps = Pick<HandsetProps, "view" | "feed" | "config" | "controls" | "now"> & { keyboard: boolean; onDock(heightPx: number): void; onClose: (() => void) | null };

function Keypad({ view, feed, config, controls, now, keyboard, onDock, onClose }: KeypadProps) {
  const [hit, setHit] = useState<string | null>(null);
  const [localNote, setLocalNote] = useState<{ text: string; at: number } | null>(null);
  const press = useRef((_key: string) => {});
  press.current = (key: string) => {
    setHit(key);
    window.setTimeout(() => setHit((current) => (current === key ? null : current)), 160);
    if (!controls.mine) return setLocalNote({ text: view.activeCall && !controls.simulated ? "This call is on a phone · key the code on that phone's keypad" : NO_CALL_NOTE, at: now });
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
      const report = () => onDock(getComputedStyle(pad).position === "fixed" ? Math.round(pad.getBoundingClientRect().height) : 0);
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
  const note = localNote && now - localNote.at < 6000 ? localNote.text : view.pad.note;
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
      </div>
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
  const [restageNote, setRestageNote] = useState<string | null>(null);
  const [padOpenFor, setPadOpenFor] = useState<string | null>(null);
  const live = view.activeCall;
  const callLine =
    view.call === "primary"
      ? `Primary On-Call · ${live!.callSid}`
      : view.call === "secondary"
        ? `Secondary · ${live!.callSid}`
        : view.call === "ended"
          ? view.handoff >= 1
            ? "Primary hung up · briefing in the ledger"
            : "Call ended"
          : "No one on the bridge";
  const role: Role = view.nextRole;
  const roleName = role === "primary-oncall" ? "Primary On-Call" : "Secondary Responder";
  const restage = () => {
    setRestageNote(null);
    api.restage().then(onRestaged, (error: Error) => setRestageNote(`The sandbox did not restage: ${error.message}`));
  };
  const armed = view.reveal.keypad === "armed";
  const handOpenKey = handOpenedKeypadKey(view);
  const padOpen = armed || (view.reveal.keypad === "on-demand" && padOpenFor === handOpenKey);

  return (
    <aside className="handset" aria-label="Handset">
      <div className="disp">
        <span data-testid="call-line">{callLine}</span>
        <b>{live ? mmss((now - live.startedAt) / 1000) : "--:--"}</b>
        <span className="via" data-testid="transport-label">
          {TRANSPORT_LABEL[config.transport]}
        </span>
      </div>
      {!live && (
        <div className="pickup">
          <button className="cta" disabled={controls.starting} onClick={() => controls.start(role, "voice_sdk")} data-testid="call-button">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2" />
            </svg>
            <span>{controls.starting ? "Connecting" : role === "secondary-responder" ? "Call in as Secondary Responder" : "Call from this browser"}</span>
            <small>
              {role === "secondary-responder"
                ? "Second-responder redial · fresh CallSid"
                : config.transport === "local"
                  ? `As ${roleName} · local call simulator · no audio`
                  : `As ${roleName} · Twilio Voice JS SDK · no install`}
            </small>
          </button>
          {config.transport === "twilio" && config.phoneNumber ? (
            <a className="dial" href={`tel:${config.phoneNumber}`}>
              <small>or dial from any phone</small>
              <b>{phone(config.phoneNumber)}</b>
            </a>
          ) : config.transport === "local" ? (
            <button className="dial" disabled={controls.starting} onClick={() => controls.start(role, "pstn")} data-testid="pstn-button">
              <small>or simulate the phone line</small>
              <b className="nonum">PSTN route · no number assigned</b>
            </button>
          ) : null}
          {view.canRestage && (
            <button className="restage" onClick={restage} data-testid="restage">
              <b>Restage the fault</b>
              new incident · bad release again
            </button>
          )}
          {(controls.error ?? restageNote) && (
            <p className="callnote" role="alert">
              {controls.error ?? restageNote}
            </p>
          )}
        </div>
      )}
      {view.call === "none" && (
        <p className="away">
          The primary on-call is away from the laptop. Pick up the way they would: by phone.
          {config.transport === "local" ? " Here the phone is simulated: typed Relay frames, no audio." : ""}
        </p>
      )}
      <Diagnosis view={view} onInspect={onInspect} />
      {view.reveal.proposal && <Proposal view={view} snapshot={snapshot} config={config} />}
      {padOpen && (
        <Keypad view={view} feed={feed} config={config} controls={controls} now={now} keyboard={!inspecting} onDock={onKeypadDock} onClose={armed ? null : () => setPadOpenFor(null)} />
      )}
      {view.reveal.verification && <Verification view={view} config={config} />}
      {view.reveal.handoff && <Handoff view={view} snapshot={snapshot} />}
      {view.reveal.keypad === "on-demand" && !padOpen && (
        <button className="padopen" onClick={() => setPadOpenFor(handOpenKey)} data-testid="keypad-open">
          <svg viewBox="0 0 14 14" aria-hidden="true">
            <path d="M2 2h2v2H2zM6 2h2v2H6zM10 2h2v2h-2zM2 6h2v2H2zM6 6h2v2H6zM10 6h2v2h-2zM2 10h2v2H2zM6 10h2v2H6zM10 10h2v2h-2z" />
          </svg>
          Open the phone keypad
        </button>
      )}
    </aside>
  );
}
