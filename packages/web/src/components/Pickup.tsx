import { useState } from "react";
import { api, ApiError, type Config, type Route } from "../api.ts";
import { phone } from "../format.ts";
import { pickupCopy, recordedRun, type AnySnapshot } from "../incidentCopy.ts";
import type { CallControls } from "../useCall.ts";
import type { View } from "../view.ts";
import { CallError } from "./CallError.tsx";

type PickupProps = { view: View; config: Pick<Config, "transport" | "phoneNumber">; controls: CallControls; onRestaged(incidentId: string): void; snapshot: AnySnapshot };

const NOT_RESTAGED: Record<string, string> = {
  not_current_checkout: "A newer checkout incident is already open. Pick it from the list.",
  incident_in_progress: "A checkout incident is already in progress. Pick it from the list.",
  call_in_progress: "Someone is still on a call for this incident.",
};

export function restageFailure(failure: unknown): string {
  const known = failure instanceof ApiError ? NOT_RESTAGED[failure.code] : undefined;
  return known ?? `The new incident did not open${failure instanceof Error ? `: ${failure.message}` : ""}`;
}

export function Pickup({ view, config: { transport, phoneNumber }, controls, onRestaged, snapshot }: PickupProps) {
  const [restageNote, setRestageNote] = useState<string | null>(null);
  if (recordedRun(snapshot)) return null;
  if (snapshot.incident?.superseded) return <p className="archive">Past incident · Open the latest checkout to start a call.</p>;
  const role = view.nextRole;
  const connecting = controls.starting || controls.mine;
  const start = (route: Route) => role && controls.start(role, route);
  const copy = pickupCopy(role, transport, connecting, view.hero.resolved);
  const restage = () => {
    setRestageNote(null);
    api.restage(snapshot.incident?.id).then(
      ({ incidentId }) => onRestaged(incidentId),
      (failure: unknown) => setRestageNote(restageFailure(failure)),
    );
  };

  return (
    <div className="pickup">
      {view.handoff === 2 ? (
        <p className="closed" data-recovered={view.verified} data-testid="pickup-closed">
          <svg viewBox="0 0 14 14" aria-hidden="true">
            <path d="M2.8 7.4l2.8 2.8 5.6-6.2" />
          </svg>
          <b>{view.verified ? "Recovered and handed off" : "Handed off"}</b>
          <small>The secondary responder has the briefing.</small>
        </p>
      ) : (
        <>
          <button className="cta" disabled={connecting || !role} onClick={() => start("voice_sdk")} data-testid="call-button">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2" />
            </svg>
            <span>{copy.action}</span>
            <small>{copy.how}</small>
          </button>
          {view.runbook && transport === "twilio" && phoneNumber && (
            <a className="dial" href={`tel:${phoneNumber}`} data-testid="dial-in">
              <small>or dial from any phone</small>
              <b>{phone(phoneNumber)}</b>
            </a>
          )}
          {view.runbook && transport === "local" && (
            <button className="dial" disabled={connecting || !role} onClick={() => start("pstn")} data-testid="pstn-button">
              <small>or simulate a phone line</small>
              <b className="nonum">no number assigned</b>
            </button>
          )}
        </>
      )}
      {view.canRestage && (
        <button className="restage" onClick={restage} data-testid="restage">
          <b>Open a new incident</b>
          repeat checkout fault
        </button>
      )}
      <CallError controls={controls} />
      {restageNote && !controls.error && (
        <p className="callnote" role="alert" data-testid="restage-error">
          {restageNote}
        </p>
      )}
    </div>
  );
}
