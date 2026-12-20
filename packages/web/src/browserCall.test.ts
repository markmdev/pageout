import { EventEmitter } from "node:events";
import { describe, expect, test } from "vitest";
import { ApiError, BridgeUnreachable } from "./api.ts";
import { callFailure, placeBrowserCall, type VoiceCall, type VoiceDevice } from "./browserCall.ts";

function fakes(connect?: () => Promise<VoiceCall>) {
  const log: string[] = [];
  const call = Object.assign(new EventEmitter(), { parameters: {}, sendDigits: () => {}, disconnect: () => void log.push("call.disconnect") }) as EventEmitter & VoiceCall;
  const device = Object.assign(new EventEmitter(), { connect: connect ?? (() => Promise.resolve(call)), destroy: () => void log.push("device.destroy") }) as EventEmitter & VoiceDevice;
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

describe("what the caller is told when a call does not start", () => {
  test("a bridge that cannot be reached says so and what to do, never the browser's raw fetch error", () => {
    expect(callFailure(new BridgeUnreachable(new TypeError("Failed to fetch")), "start")).toBe("Could not reach the voice bridge to start the call. Check your connection and try again.");
    expect(callFailure(new BridgeUnreachable(new TypeError("Failed to fetch")), "during")).toBe("Could not reach the voice bridge. Check your connection and try again.");
  });

  test("a bridge that is still waking up asks for a moment instead of showing a status code alone", () => {
    expect(callFailure(new ApiError(502, "request_failed"), "start")).toBe("The voice bridge is not ready yet (HTTP 502). Give it a moment and try again.");
  });

  test("a rejected call keeps its own reason", () => {
    expect(callFailure(new ApiError(429, "over_concurrency"), "start")).toBe("Every line on the bridge is in use, so this call was rejected before it was answered.");
    expect(callFailure(new ApiError(403, "judge_code_required"), "start")).toBe("The bridge refused the call (judge_code_required).");
  });

  test("a blocked or missing microphone names the microphone", () => {
    expect(callFailure(Object.assign(new Error("PermissionDeniedError (31401)"), { code: 31401 }), "start")).toBe("The browser blocked the microphone. Allow microphone access for this page, then call again.");
    expect(callFailure(Object.assign(new Error("AcquisitionFailedError (31402)"), { code: 31402 }), "start")).toBe("No microphone could be opened. Connect or free up a microphone, then call again.");
  });

  test("any other failure is a sentence that keeps the technical reason for whoever debugs it", () => {
    expect(callFailure(new Error("ConnectionError (31005)"), "start")).toBe("The call did not connect (ConnectionError (31005)). Try again in a moment.");
    expect(callFailure("boom", "start")).toBe("The call did not connect. Try again in a moment.");
  });

  test("a call that was already live reads as dropped, not as never connected", () => {
    expect(callFailure(new Error("ConnectionError (31005)"), "during")).toBe("The call dropped (ConnectionError (31005)). Call again to rejoin the bridge.");
  });
});
