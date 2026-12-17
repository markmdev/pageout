import type { WindowProgress } from "../probe/load.ts";
import type { RunReceipt, Thresholds, WindowVerdict } from "../probe/runs.ts";

export type ProbeSettings = { windowMs: number; rps: number; thresholds: Thresholds };

export class ProbeSuperseded extends Error {}

export class ProbeClient {
  private readonly probeUrl: string;

  constructor(probeUrl: string) {
    this.probeUrl = probeUrl;
  }

  async run(
    kind: "calibration" | "baseline" | "verify",
    expectedRelease: string | null,
    onWindow: (window: WindowVerdict) => void,
    onProgress: (progress: WindowProgress) => void = () => {},
  ): Promise<RunReceipt> {
    const res = await fetch(`${this.probeUrl}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind, expectedRelease }),
    });
    if (!res.ok || !res.body) throw new Error(`probe /runs answered ${res.status}: ${await res.text()}`);
    const decoder = new TextDecoder();
    let buffered = "";
    for await (const chunk of res.body) {
      buffered += decoder.decode(chunk, { stream: true });
      let newline: number;
      while ((newline = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        if (!line.trim()) continue;
        const event = JSON.parse(line) as
          | { type: "window"; window: WindowVerdict }
          | { type: "progress"; progress: WindowProgress }
          | { type: "done"; receipt: RunReceipt }
          | { type: "superseded" }
          | { type: "failed"; error: string };
        if (event.type === "window") onWindow(event.window);
        else if (event.type === "progress") onProgress(event.progress);
        else if (event.type === "done") return event.receipt;
        else if (event.type === "superseded") throw new ProbeSuperseded("a verify run superseded this baseline");
        else throw new Error(`probe run failed: ${event.error}`);
      }
    }
    throw new Error("probe stream ended without a verdict");
  }

  async settings(): Promise<ProbeSettings> {
    const res = await fetch(`${this.probeUrl}/healthz`);
    if (!res.ok) throw new Error(`probe /healthz answered ${res.status}`);
    const body: ProbeSettings = await res.json();
    return { windowMs: body.windowMs, rps: body.rps, thresholds: body.thresholds };
  }
}
