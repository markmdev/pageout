type Listens = { on(event: string, listener: (failure: Error) => void): unknown };

export type VoiceCall = Listens & { parameters: { CallSid?: string }; sendDigits(digits: string): void; disconnect(): void };
export type VoiceDevice = Listens & { connect(): Promise<VoiceCall>; destroy(): void };

export type BrowserCallHooks = { live(call: VoiceCall): void; ended(): void; failed(message: string): void };

// WHY: the Voice SDK ends a call with exactly one of disconnect, cancel or reject (only an accepted call emits disconnect), and reports token and signaling faults on the Device instead of the Call.
const CALL_OVER = ["disconnect", "cancel", "reject"];

export async function placeBrowserCall(device: VoiceDevice, hooks: BrowserCallHooks): Promise<void> {
  let released = false;
  const cleanup = () => {
    if (released) return;
    released = true;
    hooks.ended();
    device.destroy();
  };
  const failed = (failure: Error) => {
    hooks.failed(failure.message);
    cleanup();
  };
  device.on("error", failed);
  try {
    const call = await device.connect();
    for (const over of CALL_OVER) call.on(over, cleanup);
    call.on("error", failed);
    if (released) return call.disconnect();
    hooks.live(call);
  } catch (failure) {
    cleanup();
    throw failure;
  }
}
