import { useContext, useEffect, useImperativeHandle, useRef, useState } from "react";
import type { PageProps } from "../Controls.tsx";
import { api, ApiError, problem, type RecordView } from "../api.ts";
import { applyEvent, callFor, emptyFeed, type BridgeEvent } from "../model.ts";
import { placeBrowserCall, type VoiceCall } from "../browserCall.ts";
import { orderedReads } from "../reads.ts";
import { CallGuard } from "./workspace.ts";
import { redactSid } from "../format.ts";
export function useCall({ data, initial, auto, reload }: PageProps & { initial?: string; auto: boolean }) {
  const [id, setId] = useState(initial),
    [record, set] = useState<RecordView>(),
    [error, fail] = useState(""),
    [offline, setOffline] = useState(false),
    [unavailable, setUnavailable] = useState(false);
  const [feed, update] = useState(emptyFeed),
    [connected, contact] = useState(false);
  const [sid, setSid] = useState(""),
    [busy, wait] = useState(false),
    [keypad, setKeypad] = useState<{ approval?: string; open: boolean }>(),
    [mute, muteCall] = useState(false);
  const voice = useRef<VoiceCall | null>(null),
    abort = useRef<AbortController | null>(null),
    started = useRef(false);
  const local = data.local;
  const guard = useContext(CallGuard);
  const [leaving, leave] = useState<() => void>();
  useImperativeHandle(sid && !unavailable ? guard : null, () => (proceed: () => void) => leave(() => proceed), [sid]);
  const approval = record?.pending?.expires;
  const pad = keypad && keypad.approval === approval ? keypad.open : !!approval;
  const toggle = (open: boolean) => setKeypad({ approval, open });

  const stage = async () => {
    wait(true);
    fail("");
    try {
      const r = await api<{ incidentId: string }>("workspace/sample", {});
      if (location.hash !== "#browser") return;
      setId(r.incidentId);
      window.history.replaceState(null, "", "#incident/" + r.incidentId);
      reload();
    } catch (e) {
      fail(problem(e));
    } finally {
      wait(false);
    }
  };
  useEffect(() => {
    if (auto) void stage();
  }, []);
  useEffect(() => {
    if (!id || unavailable) return;
    let alive = true,
      source: EventSource,
      retry: number;
    const reads = orderedReads(
      () => api<RecordView>("record?incidentId=" + encodeURIComponent(id)),
      (r) => {
        if (alive) {
          if (r.ok) set(r.value);
          else if (r.failure instanceof ApiError && r.failure.status === 404) {
            setUnavailable(true);
            set(undefined);
            return;
          }
          setOffline(!r.ok);
        }
      },
    );
    const open = () => {
      source = new EventSource("/api/events?incidentId=" + encodeURIComponent(id));
      const tape = emptyFeed();
      source.onopen = () => contact(true);
      source.onmessage = (e) => {
        if (!alive) return;
        const event = JSON.parse(e.data) as BridgeEvent;
        applyEvent(tape, event);
        update({ ...tape });
        if (event.type === "ledger") reads.poll();
      };
      source.onerror = () => {
        source.close();
        if (alive) {
          contact(false);
          retry = window.setTimeout(open, 2000);
        }
      };
    };
    open();
    reads.poll();
    const timer = setInterval(reads.poll, 2800);
    return () => {
      alive = false;
      source.close();
      clearTimeout(retry);
      clearInterval(timer);
      abort.current?.abort();
    };
  }, [id, unavailable]);
  const connectedId = redactSid(sid);
  const call = callFor(feed, connectedId);
  useEffect(() => {
    if (call?.endedAt) {
      setSid("");
      toggle(false);
      reload();
    }
  }, [call?.endedAt]);
  const start = async () => {
    if (!id || busy || sid) return;
    wait(true);
    fail("");
    leave(undefined);
    muteCall(false);
    toggle(false);
    const role = record?.handoff && !data.team ? "secondary-responder" : "primary-oncall";
    const controller = new AbortController();
    abort.current = controller;
    try {
      if (local) {
        const result = await api<{ callSid: string }>("local/calls", { incidentId: id, role });
        if (controller.signal.aborted) {
          await api("local/calls/" + result.callSid + "/hangup", {});
          return;
        }
        controller.signal.addEventListener(
          "abort",
          () => void api("local/calls/" + result.callSid + "/hangup", {}).catch((error) => fail(problem(error))),
          {
            once: true,
          },
        );
        setSid(result.callSid);
      } else {
        const { Device } = await import("@twilio/voice-sdk");
        const result = await api<{ token: string }>("voice-token", { incidentId: id, role });
        const device = new Device(result.token);
        await placeBrowserCall(
          device,
          {
            live(c) {
              voice.current = c;
              setSid(c.parameters.CallSid ?? "live");
              c.on("accept", () => {
                if (voice.current === c && c.parameters.CallSid) setSid(c.parameters.CallSid);
              });
            },
            ended() {
              setSid("");
              toggle(false);
              voice.current = null;
            },
            failed(e) {
              fail(problem(e));
            },
          },
          controller.signal,
        );
      }
    } catch (e) {
      fail(problem(e));
    } finally {
      wait(false);
    }
  };
  useEffect(() => {
    if (auto && id && record && connected && !started.current) {
      started.current = true;
      if (!record.onPhone) void start();
    }
  }, [id, record, connected]);
  const act = async (action: string, body: Record<string, string> = {}) => {
    fail("");
    try {
      if (local) await api("local/calls/" + sid + "/" + action, { ...body, incidentId: id });
      else if (action === "dtmf") voice.current?.sendDigits(body.digits!);
      else if (action === "hangup") abort.current?.abort();
      if (action === "hangup") {
        abort.current = null;
        setSid("");
        toggle(false);
        reload();
      }
      return true;
    } catch (e) {
      fail(problem(e));
      return false;
    }
  };
  const confirmLeave = async () => {
    if (!leaving || !(await act("hangup"))) return;
    if (guard) guard.current = null;
    leaving();
  };
  const toggleMute = () => {
    try {
      voice.current?.mute?.(!mute);
      muteCall(!mute);
    } catch (e) {
      fail(problem(e));
    }
  };
  const lines = feed.lines.filter((l) => l.callSid === connectedId);
  const log = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [feed, pad]);
  const speak = (text: string) => void act("say", { text });
  const onCall = Boolean(sid);

  return {
    id,
    record,
    error,
    offline,
    unavailable,
    connected,
    digitCount: call?.digitCount ?? 0,
    startedAt: call?.startedAt,
    busy,
    pad,
    toggle,
    mute,
    toggleMute,
    local,
    stage,
    start,
    act,
    lines,
    log,
    speak,
    onCall,
    leaving,
    confirmLeave,
    cancelLeave: () => leave(undefined),
    fail,
  };
}
