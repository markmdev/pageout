import type { TrafficSample } from "./api.ts";
import { pct } from "./format.ts";

export type RatePoint = { at: number; rate: number };
export type Point = { x: number; y: number };
export type Caption = { x: number; text: string };

export function rollingErrorRate(samples: TrafficSample[], from: number, stepMs: number, windowMs: number): RatePoint[][] {
  const ticks = samples.toSorted((a, b) => a.sentAt - b.sentAt);
  const last = ticks.at(-1);
  if (!last) return [];
  const runs: RatePoint[][] = [];
  let run: RatePoint[] = [];
  let lo = 0;
  let hi = 0;
  let errors = 0;
  for (let at = Math.ceil(from / stepMs) * stepMs; at <= last.sentAt; at += stepMs) {
    while (hi < ticks.length && ticks[hi]!.sentAt <= at) errors += ticks[hi++]!.ok ? 0 : 1;
    while (lo < hi && ticks[lo]!.sentAt <= at - windowMs) errors -= ticks[lo++]!.ok ? 0 : 1;
    if (hi === lo) {
      if (run.length) runs.push(run);
      run = [];
      continue;
    }
    run.push({ at, rate: errors / (hi - lo) });
  }
  if (run.length) runs.push(run);
  return runs;
}

// WHY: polls overlap, so one sample can arrive in two answers.
export function appendSamples(kept: TrafficSample[], arrived: TrafficSample[], limit: number): void {
  let newest = kept.at(-1)?.seq ?? 0;
  for (const sample of arrived) {
    if (sample.seq <= newest) continue;
    kept.push(sample);
    newest = sample.seq;
  }
  if (kept.length > limit) kept.splice(0, kept.length - limit);
}

export type LiveReading = { rate: string; note: string; label: string };

export function liveReading(head: RatePoint | undefined, now: number, windowMs: number): LiveReading {
  if (!head) return { rate: "—", note: "no data yet", label: "Checkout error rate, waiting for traffic" };
  const age = Math.floor((now - head.at) / 1000);
  if (now - head.at > windowMs) return { rate: "—", note: `no data · ${age} s`, label: `Checkout error rate unknown, no traffic sample for ${age} seconds` };
  const rate = `${pct(head.rate)}%`;
  return { rate, note: `live · last ${windowMs / 1000} s`, label: `Checkout error rate ${rate} over the last ${windowMs / 1000} seconds` };
}

export function splitAt(run: RatePoint[], at: number): [RatePoint[], RatePoint[]] {
  const cut = run.findIndex((point) => point.at >= at);
  if (cut < 0) return [run, []];
  return [run.slice(0, cut + 1), run.slice(cut)];
}

const n = (value: number): string => value.toFixed(1);

export function smoothPath(points: Point[]): string {
  const first = points[0];
  if (!first) return "";
  let d = `M${n(first.x)} ${n(first.y)}`;
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i]!;
    const next = points[i + 1]!;
    d += `Q${n(p.x)} ${n(p.y)} ${n((p.x + next.x) / 2)} ${n((p.y + next.y) / 2)}`;
  }
  const end = points.at(-1)!;
  return points.length > 1 ? `${d}L${n(end.x)} ${n(end.y)}` : d;
}

export function areaPath(points: Point[], baseline: number): string {
  const first = points[0];
  const end = points.at(-1);
  if (!first || !end || points.length < 2) return "";
  return `${smoothPath(points)}L${n(end.x)} ${n(baseline)}L${n(first.x)} ${n(baseline)}Z`;
}

export type PlacedCaption = Caption & { fits: boolean };

export function layoutCaptions(items: Caption[], rightEdge: number, charWidth: number, leftEdge = -Infinity): PlacedCaption[] {
  let taken = -Infinity;
  return items.map(({ x, text }) => {
    const width = text.length * charWidth;
    const after = Math.max(x + 6, taken + 12);
    const flipped = after + width > rightEdge - 8 && x - 6 - width > taken + 12;
    const at = flipped ? x - 6 - width : after;
    taken = flipped ? x - 6 : after + width;
    return { x: at, text, fits: x >= leftEdge && at >= leftEdge && at + width <= rightEdge - 4 };
  });
}

export type LaneCopy = { bridge: string; caller: string };

export const laneCopy = (simulated: boolean): LaneCopy =>
  simulated ? { bridge: "text replies", caller: "text & keypad" } : { bridge: "spoken replies", caller: "voice and keypad" };

export type Levels = { input: number; output: number };
export type LevelSample = Levels & { at: number };
export type Span = { from: number; to: number };

const LEVEL_STEP_MS = 40;
const NOISE_MARGIN = 0.05;
const QUIETEST_RANGE = 0.15;

export function recordLevel(samples: LevelSample[], at: number, levels: Levels, limit: number): void {
  const slot = Math.floor(at / LEVEL_STEP_MS) * LEVEL_STEP_MS;
  const last = samples.at(-1);
  if (last && last.at >= slot) {
    last.input = Math.max(last.input, levels.input);
    last.output = Math.max(last.output, levels.output);
    return;
  }
  samples.push({ at: slot, input: levels.input, output: levels.output });
  if (samples.length > limit) samples.splice(0, samples.length - limit);
}

export function heardSpans(samples: { at: number }[], gapMs: number): Span[] {
  const spans: Span[] = [];
  for (const { at } of samples) {
    const open = spans.at(-1);
    if (open && at - open.to <= gapMs) open.to = at;
    else spans.push({ from: at, to: at });
  }
  return spans;
}

export function loudness(values: number[]): (value: number) => number {
  let floor = 1;
  let peak = 0;
  for (const value of values) {
    floor = Math.min(floor, value);
    peak = Math.max(peak, value);
  }
  const quiet = floor + NOISE_MARGIN;
  const range = Math.max(peak - quiet, QUIETEST_RANGE);
  return (value) => Math.min(1, Math.max(0, (value - quiet) / range));
}

export function levelBars(samples: LevelSample[], lane: keyof Levels, stepMs: number): RatePoint[] {
  const loud = loudness(samples.map((sample) => sample[lane]));
  const bars: RatePoint[] = [];
  for (const sample of samples) {
    const at = Math.floor(sample.at / stepMs) * stepMs;
    const rate = loud(sample[lane]);
    const last = bars.at(-1);
    if (last && last.at === at) last.rate = Math.max(last.rate, rate);
    else bars.push({ at, rate });
  }
  return bars;
}

export function spreadKeys(positions: number[], gap: number): number[] {
  const placed = new Array<number>(positions.length);
  let limit = Infinity;
  for (let i = positions.length - 1; i >= 0; i--) {
    limit = Math.min(Math.round(positions[i]!) + 0.5, limit - gap);
    placed[i] = limit;
  }
  return placed;
}

export function since<T extends { at: number }>(items: T[], from: number): T[] {
  let start = items.length;
  while (start > 0 && items[start - 1]!.at >= from) start--;
  return items.slice(start);
}
