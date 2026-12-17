import { useCallback, useRef, useState } from "react";
import { api, ApiError, type Config, type Role, type Route, type Snapshot } from "./api.ts";
import { redactSid } from "./format.ts";
import type { CallView } from "./model.ts";

export const BARGE_IN_LINE = "Hold on — check the Postgres locks before rolling back";

export type CallControls = {
  simulated: boolean;
  mine: boolean;
  starting: boolean;
  error: string | null;
  start(role: Role, route: Route): void;
  say(text: string): void;
  bargeIn(): void;
  press(key: string): void;
  hangup(): void;
};

type BrowserCall = { sendDigits(digits: string): void; disconnect(): void };

const REJECTED: Record<string, string> = {
  over_budget: "The bridge's spend reservation is full, so this call was rejected before it was answered.",
  over_concurrency: "Every line on the bridge is in use, so this call was rejected before it was answered.",
  twiml_reject: "The bridge answered <Reject/> before picking up: no room for another call right now.",
  no_live_call: "That call has already ended.",
};

function explain(error: unknown): string {
  if (error instanceof ApiError) return REJECTED[error.code] ?? `The bridge refused: ${error.code}.`;
  return error instanceof Error ? error.message : "The call could not start.";
}

export function useCall(config: Config, snapshot: Snapshot, activeCall: CallView | null, onChange: () => void): CallControls {
  const simulated = config.transport === "local";
  const [startedSid, setStartedSid] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [browserLive, setBrowserLive] = useState(false);
  const browserCall = useRef<BrowserCall | null>(null);

  const recovered = activeCall ? snapshot.localCalls.find((c) => redactSid(c.callSid) === activeCall.callSid)?.callSid : undefined;
  const localSid = simulated ? (recovered ?? (activeCall && startedSid && redactSid(startedSid) === activeCall.callSid ? startedSid : null)) : null;
  const sidRef = useRef<string | null>(null);
  sidRef.current = localSid ?? startedSid;

  if (!starting && !activeCall && startedSid) setStartedSid(null);

  const guard = useCallback(
    (work: Promise<unknown>) => {
      work.then(
        () => onChange(),
        (failure: unknown) => setError(explain(failure)),
      );
    },
    [onChange],
  );

  const start = useCallback(
    (role: Role, route: Route) => {
      setError(null);
      setStarting(true);
      const dial = simulated
        ? api.local.start(role, route).then(({ callSid }) => setStartedSid(callSid))
        : (async () => {
            const [{ Device }, { token }] = await Promise.all([import("@twilio/voice-sdk"), api.voiceToken(role, new URLSearchParams(location.search).get("judge"))]);
            const device = new Device(token, { closeProtection: true });
            const call = await device.connect();
            call.on("disconnect", () => {
              browserCall.current = null;
              setBrowserLive(false);
              device.destroy();
            });
            call.on("error", (failure: Error) => setError(failure.message));
            browserCall.current = call;
            setBrowserLive(true);
          })();
      dial.then(onChange, (failure: unknown) => setError(explain(failure))).finally(() => setStarting(false));
    },
    [simulated, onChange],
  );

  const say = useCallback(
    (text: string) => {
      const sid = sidRef.current;
      if (sid && text.trim()) guard(api.local.say(sid, text.trim()));
    },
    [guard],
  );

  const bargeIn = useCallback(() => {
    const sid = sidRef.current;
    if (sid) guard(api.local.interrupt(sid).then(() => api.local.say(sid, BARGE_IN_LINE)));
  }, [guard]);

  const press = useCallback(
    (key: string) => {
      if (simulated) {
        const sid = sidRef.current;
        if (sid) guard(api.local.dtmf(sid, key));
      } else browserCall.current?.sendDigits(key);
    },
    [simulated, guard],
  );

  const hangup = useCallback(() => {
    if (simulated) {
      const sid = sidRef.current;
      if (sid) guard(api.local.hangup(sid));
    } else browserCall.current?.disconnect();
  }, [simulated, guard]);

  return { simulated, mine: simulated ? localSid !== null : browserLive, starting, error, start, say, bargeIn, press, hangup };
}
