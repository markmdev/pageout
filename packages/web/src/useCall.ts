import { useCallback, useRef, useState } from "react";
import { api, type Role, type Route, type Snapshot, type TransportKind } from "./api.ts";
import { callFailure, placeBrowserCall, type VoiceCall, type VolumeListener } from "./browserCall.ts";
import { redactSid } from "./format.ts";
import type { CallView } from "./model.ts";

type LiveCalls = readonly Pick<CallView, "callSid" | "endedAt">[];
type Placed = { callSid: string; at: number };
type CallError = { text: string; callSid: string | null };

export const BARGE_IN_LINE = "Hold on — check the Postgres locks before rolling back";

// WHY: a call this page placed counts as connecting until the stream or a later snapshot reports it, so pickup is never offered twice.
export function stillConnecting(placed: Placed | null, calls: LiveCalls, snapshotAskedAt: number): boolean {
  return placed !== null && snapshotAskedAt <= placed.at && !calls.some((call) => call.callSid === redactSid(placed.callSid));
}

export type CallControls = {
  simulated: boolean;
  mine: boolean;
  callSid: string | null;
  starting: boolean;
  error: string | null;
  start(role: Role, route: Route): void;
  say(text: string): void;
  bargeIn(): void;
  press(key: string): void;
  hangup(): void;
};

export function useCall(
  transport: TransportKind | null,
  localCalls: Snapshot["localCalls"],
  calls: LiveCalls,
  snapshotAskedAt: number,
  onChange: () => void,
  incidentId?: string | null,
  onVolume?: VolumeListener,
): CallControls {
  const simulated = transport === "local";
  const [prevIncidentId, setPrevIncidentId] = useState(incidentId);
  const [placed, setPlaced] = useState<Placed | null>(null);
  const [dialing, setDialing] = useState(false);
  const [failed, setFailed] = useState<CallError | null>(null);
  const [browserLive, setBrowserLive] = useState(false);
  const browserCall = useRef<VoiceCall | null>(null);
  const dial = useRef<AbortController | null>(null);
  const volume = useRef(onVolume);
  const id = incidentId ?? undefined;

  volume.current = onVolume;

  if (prevIncidentId !== incidentId) {
    setPrevIncidentId(incidentId);
    setPlaced(null);
    setBrowserLive(false);
    setDialing(false);
    setFailed(null);
    dial.current?.abort();
    dial.current = null;
    browserCall.current = null;
  }

  const live = (sid: string) => calls.some((call) => call.endedAt === null && call.callSid === redactSid(sid));
  const recovered = localCalls.findLast((c) => live(c.callSid))?.callSid;
  const localSid = simulated ? (recovered ?? (placed && live(placed.callSid) ? placed.callSid : null)) : null;
  const browserSid = browserLive ? (browserCall.current?.parameters.CallSid ?? null) : null;
  const ownSid = simulated ? localSid : browserSid;
  const starting = dialing || stillConnecting(placed, calls, snapshotAskedAt);
  const error = failed && (failed.callSid === null || failed.callSid === ownSid) ? failed.text : null;

  const guard = useCallback(
    (callSid: string, work: Promise<unknown>, when: "during" | "hangup" = "during") => {
      const current = dial.current;
      setFailed(null);
      work.then(
        () => current === dial.current && onChange(),
        (failure: unknown) => {
          if (current !== dial.current) return;
          setFailed({ text: callFailure(failure, when), callSid });
          onChange();
        },
      );
    },
    [onChange],
  );

  const start = useCallback(
    (role: Role, route: Route) => {
      if (!transport || incidentId === null || starting || browserLive || localSid) return;
      const controller = new AbortController();
      dial.current = controller;
      const { signal } = controller;
      setFailed(null);
      setDialing(true);
      const connect = async () => {
        if (simulated) {
          const { callSid } = await api.local.start(role, route, id);
          if (signal.aborted) return api.local.hangup(callSid, id);
          setPlaced({ callSid, at: Date.now() });
          return;
        }
        const [{ Device }, { token }] = await Promise.all([import("@twilio/voice-sdk"), api.voiceToken(role, new URLSearchParams(location.search).get("judge"), id)]);
        if (signal.aborted) return;
        await placeBrowserCall(new Device(token, { closeProtection: true }), {
          live(call) {
            browserCall.current = call;
            setBrowserLive(true);
          },
          ended() {
            browserCall.current = null;
            setBrowserLive(false);
          },
          failed: (failure) => setFailed({ text: callFailure(failure, browserCall.current ? "during" : "start"), callSid: null }),
          onVolume: (input, output) => volume.current?.(input, output),
        }, signal);
      };
      connect().then(
        () => !signal.aborted && onChange(),
        (failure: unknown) => !signal.aborted && setFailed({ text: callFailure(failure, "start"), callSid: null }),
      ).finally(() => {
        if (!signal.aborted) setDialing(false);
      });
    },
    [transport, incidentId, id, starting, browserLive, localSid, simulated, onChange],
  );

  const say = useCallback(
    (text: string) => {
      if (localSid && text.trim()) guard(localSid, api.local.say(localSid, text.trim(), id));
    },
    [localSid, guard, id],
  );

  const bargeIn = useCallback(() => {
    if (localSid) guard(localSid, api.local.interrupt(localSid, id).then(() => api.local.say(localSid, BARGE_IN_LINE, id)));
  }, [localSid, guard, id]);

  const press = useCallback(
    (key: string) => {
      if (simulated) {
        if (localSid) guard(localSid, api.local.dtmf(localSid, key, id));
      } else browserCall.current?.sendDigits(key);
    },
    [simulated, localSid, guard, id],
  );

  const hangup = useCallback(() => {
    if (simulated) {
      if (localSid) guard(localSid, api.local.hangup(localSid, id), "hangup");
    } else browserCall.current?.disconnect();
  }, [simulated, localSid, guard, id]);

  return { simulated, mine: simulated ? localSid !== null : browserLive, callSid: ownSid ? redactSid(ownSid) : null, starting, error, start, say, bargeIn, press, hangup };
}
