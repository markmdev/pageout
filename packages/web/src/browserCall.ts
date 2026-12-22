import { ApiError, BridgeUnreachable } from "./api.ts";

type Listens = { on(event: string, listener: (failure: Error) => void): unknown };

export type VolumeListener = (inputVolume: number, outputVolume: number) => void;

export type VoiceCall = Listens & {
  on(event: "volume", listener: VolumeListener): unknown;
  removeListener(event: "volume", listener: VolumeListener): unknown;
  parameters: { CallSid?: string };
  sendDigits(digits: string): void;
  disconnect(): void;
};
export type VoiceDevice = Listens & { connect(): Promise<VoiceCall>; destroy(): void };

export type BrowserCallHooks = { live(call: VoiceCall): void; ended(): void; failed(failure: Error): void; onVolume?: VolumeListener };

// WHY: the Voice SDK ends a call with exactly one of disconnect, cancel or reject (only an accepted call emits disconnect), and reports token and signaling faults on the Device instead of the Call.
const CALL_OVER = ["disconnect", "cancel", "reject"];

export async function placeBrowserCall(device: VoiceDevice, hooks: BrowserCallHooks, signal?: AbortSignal): Promise<void> {
  let released = false;
  let call: VoiceCall | undefined;
  const stop = () => {
    call?.disconnect();
    cleanup();
  };
  const cleanup = () => {
    if (released) return;
    released = true;
    signal?.removeEventListener("abort", stop);
    if (hooks.onVolume && call) {
      call.removeListener("volume", hooks.onVolume);
      hooks.onVolume(0, 0);
    }
    hooks.ended();
    device.destroy();
  };
  const failed = (failure: Error) => {
    if (released) return;
    hooks.failed(failure);
    cleanup();
  };
  if (signal?.aborted) return cleanup();
  signal?.addEventListener("abort", stop);
  device.on("error", failed);
  try {
    call = await device.connect();
    for (const over of CALL_OVER) call.on(over, cleanup);
    call.on("error", failed);
    if (released) return call.disconnect();
    if (hooks.onVolume) call.on("volume", hooks.onVolume);
    hooks.live(call);
  } catch (failure) {
    cleanup();
    throw failure;
  }
}

const REJECTED: Record<string, string> = {
  over_budget: "The bridge's spend reservation is full, so this call was rejected before it was answered.",
  over_concurrency: "Every line on the bridge is in use, so this call was rejected before it was answered.",
  twiml_reject: "The bridge answered <Reject/> before picking up: no room for another call right now.",
  no_live_call: "That call has already ended.",
};

const SDK_MICROPHONE_BLOCKED = 31401;
const SDK_MICROPHONE_UNAVAILABLE = 31402;
const MICROPHONE: Record<number, string> = {
  [SDK_MICROPHONE_BLOCKED]: "The browser blocked the microphone. Allow microphone access for this page, then call again.",
  [SDK_MICROPHONE_UNAVAILABLE]: "No microphone could be opened. Connect or free up a microphone, then call again.",
};

export function callFailure(failure: unknown, when: "start" | "during" | "hangup"): string {
  if (when === "hangup" && !(failure instanceof ApiError && failure.status < 500)) {
    return `Hang up did not go through${failure instanceof ApiError ? ` (HTTP ${failure.status})` : ""}. You are still on the call. Try again.`;
  }
  if (failure instanceof BridgeUnreachable) return `Could not reach the voice bridge${when === "start" ? " to start the call" : ""}. Check your connection and try again.`;
  if (failure instanceof ApiError) {
    if (failure.status >= 500) return `The voice bridge is not ready yet (HTTP ${failure.status}). Give it a moment and try again.`;
    return REJECTED[failure.code] ?? `The bridge refused the call (${failure.code}).`;
  }
  const reason = failure instanceof Error ? ` (${failure.message})` : "";
  const microphone = failure instanceof Error ? MICROPHONE[(failure as { code?: number }).code ?? 0] : undefined;
  return microphone ?? (when === "start" ? `The call did not connect${reason}. Try again in a moment.` : `The call dropped${reason}. Call again to rejoin the bridge.`);
}
