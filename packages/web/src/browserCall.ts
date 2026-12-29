type Listens = { on(event: string, listener: (failure: Error) => void): unknown };

export type VolumeListener = (inputVolume: number, outputVolume: number) => void;

export type VoiceCall = Listens & {
  on(event: "volume", listener: VolumeListener): unknown;
  removeListener(event: "volume", listener: VolumeListener): unknown;
  parameters: { CallSid?: string };
  mute?(value: boolean): void;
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
