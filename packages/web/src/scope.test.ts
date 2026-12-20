import { describe, expect, test } from "vitest";
import type { TrafficSample } from "./api.ts";
import { areaPath, layoutCaptions, liveReading, rollingErrorRate, since, smoothPath, splitAt, spreadKeys } from "./scope.ts";

const ticks = (pattern: string, everyMs = 200, start = 1000): TrafficSample[] => [...pattern].map((c, i) => ({ seq: i + 1, sentAt: start + i * everyMs, ok: c === "0", ms: 5 }));

describe("the checkout error-rate trace", () => {
  test("is the share of failed requests in the trailing window, sampled on a fixed grid", () => {
    const runs = rollingErrorRate(ticks("1111100000"), 1000, 200, 1000);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.map((p) => p.at)).toEqual([1000, 1200, 1400, 1600, 1800, 2000, 2200, 2400, 2600, 2800]);
    expect(runs[0]!.map((p) => p.rate)).toEqual([1, 1, 1, 1, 1, 0.8, 0.6, 0.4, 0.2, 0]);
  });

  test("stops at the last request instead of inventing a flat line up to now", () => {
    const runs = rollingErrorRate(ticks("10"), 0, 200, 1000);
    expect(runs.at(-1)!.at(-1)).toEqual({ at: 1200, rate: 0.5 });
  });

  test("breaks the trace where no request landed in the window", () => {
    const gap = [...ticks("11", 200, 1000), ...ticks("00", 200, 4000)];
    const runs = rollingErrorRate(gap, 1000, 200, 1000);
    expect(runs.map((run) => [run[0]!.at, run.at(-1)!.at])).toEqual([[1000, 2000], [4000, 4200]]);
    expect(runs[1]!.map((p) => p.rate)).toEqual([0, 0]);
  });

  test("counts each window by send time when responses arrive out of order", () => {
    const sent = [..."0011101110001111011100"].map((c, i) => ({ sentAt: 10_000 + i * 200, ok: c === "0", ms: c === "0" ? 12 : 815 }));
    const arrived: TrafficSample[] = sent.toSorted((a, b) => a.sentAt + a.ms - (b.sentAt + b.ms)).map((sample, i) => ({ ...sample, seq: i + 1 }));
    const late = arrived.findIndex((sample, i) => i > 0 && sample.sentAt < arrived[i - 1]!.sentAt);
    expect(late, "the generated arrival order has a request sent before the one that arrived ahead of it").toBeGreaterThan(0);
    expect(arrived[late - 1]!.sentAt - arrived[late]!.sentAt).toBeGreaterThanOrEqual(400);

    const points = rollingErrorRate(arrived, 10_000, 200, 3000).flat();
    const counted = (at: number) => {
      const inWindow = sent.filter((sample) => at - 3000 < sample.sentAt && sample.sentAt <= at);
      return inWindow.filter((sample) => !sample.ok).length / inWindow.length;
    };
    expect(points.map((p) => [p.at, p.rate])).toEqual(sent.map((sample) => [sample.sentAt, counted(sample.sentAt)]));
  });

  test("leaves the caller's arrival-ordered samples untouched", () => {
    const arrived = [
      { seq: 1, sentAt: 2000, ok: true, ms: 5 },
      { seq: 2, sentAt: 1597, ok: false, ms: 900 },
    ];
    expect(rollingErrorRate(arrived, 1000, 200, 3000).flat().at(-1)).toEqual({ at: 2000, rate: 0.5 });
    expect(arrived.map((sample) => sample.seq)).toEqual([1, 2]);
  });

  test("has nothing to draw without traffic", () => {
    expect(rollingErrorRate([], 0, 200, 1000)).toEqual([]);
  });

  test("splits at the rollback so both colours meet at one point", () => {
    const run = [1000, 1200, 1400, 1600].map((at) => ({ at, rate: 0.5 }));
    const [before, after] = splitAt(run, 1300);
    expect([before.map((p) => p.at), after.map((p) => p.at)]).toEqual([[1000, 1200, 1400], [1400, 1600]]);
    expect(splitAt(run, Infinity)).toEqual([run, []]);
  });
});

describe("paths", () => {
  test("a smooth path starts and ends on the first and last points", () => {
    const d = smoothPath([{ x: 0, y: 10 }, { x: 10, y: 0 }, { x: 20, y: 10 }]);
    expect(d).toBe("M0.0 10.0Q10.0 0.0 15.0 5.0L20.0 10.0");
    expect(smoothPath([])).toBe("");
  });

  test("an area closes down to the baseline, and one point is no area", () => {
    expect(areaPath([{ x: 0, y: 4 }, { x: 10, y: 6 }], 20)).toBe("M0.0 4.0L10.0 6.0L10.0 20.0L0.0 20.0Z");
    expect(areaPath([{ x: 0, y: 4 }], 20)).toBe("");
  });
});

describe("labels on the tape", () => {
  test("captions sit after their mark and never overlap the one before", () => {
    const placed = layoutCaptions([{ x: 100, text: "CUT 0.1 MS" }, { x: 110, text: "PG_LOCKS READ" }], 1000, 6);
    expect(placed[0]!.x).toBe(106);
    expect(placed[1]!.x).toBe(106 + 60 + 12);
  });

  test("a caption that would run past the playhead flips to the left of its mark", () => {
    const placed = layoutCaptions([{ x: 960, text: "ROLLBACK APPLIED" }], 1000, 6);
    expect(placed[0]!.x).toBe(960 - 6 - 96);
  });

  test("keypad digits keyed fast keep a readable gap, newest in place", () => {
    expect(spreadKeys([100, 102, 104], 15)).toEqual([74.5, 89.5, 104.5]);
    expect(spreadKeys([10, 200], 15)).toEqual([10.5, 200.5]);
  });

  test("only what is still inside the time window is drawn", () => {
    const marks = [{ at: 1 }, { at: 5 }, { at: 9 }];
    expect(since(marks, 5)).toEqual([{ at: 5 }, { at: 9 }]);
    expect(since(marks, 10)).toEqual([]);
  });
});

describe("the live rate beside the chart", () => {
  const head = { at: 60_000, rate: 0.767 };

  test("a sample inside the window reads as the live rate over that window", () => {
    expect(liveReading(head, 60_600, 3000)).toEqual({ rate: "76.7%", note: "live · last 3 s", label: "Checkout error rate 76.7% over the last 3 seconds" });
    expect(liveReading(head, 63_000, 3000).note).toBe("live · last 3 s");
  });

  test("once the newest sample is older than the window, neither the number, the note nor the accessible label calls it live", () => {
    const stale = liveReading(head, 69_500, 3000);
    expect(stale).toEqual({ rate: "—", note: "no data · 9 s", label: "Checkout error rate unknown, no traffic sample for 9 seconds" });
    expect(JSON.stringify(stale)).not.toMatch(/live|76\.7/);
  });

  test("before any traffic arrives it says so", () => {
    expect(liveReading(undefined, 60_000, 3000)).toEqual({ rate: "—", note: "no data yet", label: "Checkout error rate, waiting for traffic" });
  });
});
