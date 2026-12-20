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

export function layoutCaptions(items: Caption[], rightEdge: number, charWidth: number): Caption[] {
  let taken = -Infinity;
  return items.map(({ x, text }) => {
    const width = text.length * charWidth;
    const after = Math.max(x + 6, taken + 12);
    if (after + width > rightEdge - 8 && x - 6 - width > taken + 12) {
      taken = x - 6;
      return { x: x - 6 - width, text };
    }
    taken = after + width;
    return { x: after, text };
  });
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
