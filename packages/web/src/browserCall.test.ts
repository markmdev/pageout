import { EventEmitter } from "node:events";
import { describe, expect, test } from "vitest";

import { placeBrowserCall, type VoiceCall, type VoiceDevice } from "./browserCall.ts";

function fakes(connect?: () => Promise<VoiceCall>) {
  const log: string[] = [];
  const call = Object.assign(new EventEmitter(), {
    parameters: {},
    sendDigits: () => {},
    disconnect: () => void log.push("call.disconnect"),
  }) as EventEmitter & VoiceCall;
  const device = Object.assign(new EventEmitter(), {
    connect: connect ?? (() => Promise.resolve(call)),
    destroy: () => void log.push("device.destroy"),
  }) as EventEmitter & VoiceDevice;
  let live: VoiceCall | null = null;
  const hooks = {
    live: (c: VoiceCall) => void ((live = c), log.push("live")),
    ended: () => void ((live = null), log.push("ended")),
    failed: (failure: Error) => void log.push(`failed: ${failure.message}`),
  };
  return { log, call, device, hooks, isLive: () => live !== null };
}

describe("a call placed from the browser", () => {
  test.each(["disconnect", "cancel", "reject"])("%s releases the device once and leaves no live call", async (over) => {
    const f = fakes();
    await placeBrowserCall(f.device, f.hooks);
    expect(f.isLive()).toBe(true);
    f.call.emit(over);
    f.call.emit("disconnect");
    expect(f.log).toEqual(["live", "ended", "device.destroy"]);
    expect(f.isLive()).toBe(false);
  });

  test("a call error is shown and releases the device once, even when a disconnect follows", async () => {
    const f = fakes();
    await placeBrowserCall(f.device, f.hooks);
    f.call.emit("error", new Error("ConnectionError (31005)"));
    f.call.emit("disconnect");
    expect(f.log).toEqual(["live", "failed: ConnectionError (31005)", "ended", "device.destroy"]);
  });

  test("a device error, such as a refused identity, releases the device and the call never goes live", async () => {
    const f = fakes();
    await placeBrowserCall(f.device, f.hooks);
    f.device.emit("error", new Error("InvalidClientNameError (31105)"));
    expect(f.log).toEqual(["live", "failed: InvalidClientNameError (31105)", "ended", "device.destroy"]);
    expect(f.isLive()).toBe(false);
  });

  test("a connect that rejects destroys the device and passes the failure on", async () => {
    const f = fakes(() => Promise.reject(new Error("AccessTokenInvalid (20101)")));
    await expect(placeBrowserCall(f.device, f.hooks)).rejects.toThrow("AccessTokenInvalid (20101)");
    expect(f.log).toEqual(["ended", "device.destroy"]);
  });

  test("a device error while still connecting hangs up the call that then arrives instead of leaving it live", async () => {
    let arrive: (call: VoiceCall) => void = () => {};
    const f = fakes(() => new Promise<VoiceCall>((resolve) => (arrive = resolve)));
    const placing = placeBrowserCall(f.device, f.hooks);
    f.device.emit("error", new Error("SignalingConnectionDisconnected (31000)"));
    arrive(f.call);
    await placing;
    expect(f.log).toEqual(["failed: SignalingConnectionDisconnected (31000)", "ended", "device.destroy", "call.disconnect"]);
    expect(f.isLive()).toBe(false);
  });
});
