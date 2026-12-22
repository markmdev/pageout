import { expect, test } from "vitest";
import { heardSpans, layoutCaptions, levelBars, loudness, recordLevel, type LevelSample } from "../src/scope.ts";

test("each 40 ms interval keeps the peak of each channel separately and drops old intervals at capacity", () => {
  const samples: LevelSample[] = [];
  recordLevel(samples, 0, { input: 0, output: 0 }, 2);
  recordLevel(samples, 40, { input: 0.1, output: 0.8 }, 2);
  recordLevel(samples, 79, { input: 0.6, output: 0.2 }, 2);
  recordLevel(samples, 80, { input: 0.2, output: 0.3 }, 2);
  expect(samples).toEqual([{ at: 40, input: 0.6, output: 0.8 }, { at: 80, input: 0.2, output: 0.3 }]);
});

test("a gap in volume events leaves space for transcript activity", () => {
  const samples = [0, 40, 120, 240].map((at) => ({ at, input: 0, output: 0 }));
  expect(heardSpans(samples, 80)).toEqual([{ from: 0, to: 120 }, { from: 240, to: 240 }]);
  expect(heardSpans([], 80)).toEqual([]);
});

test("steady background noise stays quiet and louder readings saturate at the peak", () => {
  const quiet = loudness([0.3, 0.3]);
  expect([quiet(0), quiet(0.3), quiet(0.34), quiet(1)]).toEqual([0, 0, 0, 1]);
  expect(quiet(0.425)).toBeCloseTo(0.5);
});

test("the chart preserves independent caller and bridge peaks when merging samples into bars", () => {
  const samples = [{ at: 0, input: 0, output: 0 }, { at: 40, input: 0.8, output: 0 }, { at: 80, input: 0, output: 0.6 }];
  expect(levelBars(samples, "input", 80)).toEqual([{ at: 0, rate: 1 }, { at: 80, rate: 0 }]);
  expect(levelBars(samples, "output", 80)).toEqual([{ at: 0, rate: 0 }, { at: 80, rate: 1 }]);
});

test("a caption is suppressed if the mark or its flipped label would be clipped", () => {
  const fits = (x: number) => layoutCaptions([{ x, text: "Locks read" }], 100, 6, 20)[0]!.fits;
  expect([fits(19), fits(20), fits(74), fits(95)]).toEqual([false, true, false, true]);
});
