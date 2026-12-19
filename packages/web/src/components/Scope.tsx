import { useCallback, useRef, useState } from "react";
import type { TrafficSample } from "../api.ts";
import { pct } from "../format.ts";
import { useReducedMotion } from "../motion.ts";
import type { Feed, Mark, Tok } from "../model.ts";
import { areaPath, layoutCaptions, rollingErrorRate, since, smoothPath, splitAt, spreadKeys, type Point, type RatePoint } from "../scope.ts";

type ScopeProps = { feed: Feed; ticks: TrafficSample[]; skewMs: number; trafficRps: number; callerLabel: string };

const EPOCH = Date.now();
const RATE_STEP_MS = 200;
const RATE_WINDOW_MS = 3000;
const STILL_REFRESH_MS = 1000;
const CAPTION_CHAR = 6.3;
const KEY_GAP = 15;

type Frame = { nowX: number; pps: number; span: number; y1: number; y2: number; voice: number; top: number; base: number; ticksY: number; small: boolean };

function frameOf(width: number, height: number): Frame {
  const small = width < 520;
  const span = small ? 9 : width < 760 ? 14 : 20;
  const nowX = width - (small ? 14 : 46);
  const band = Math.min((height - 20) * 0.42, 108);
  return {
    nowX,
    pps: nowX / span,
    span,
    y1: 20 + band * 0.3,
    y2: 20 + band * 0.8,
    voice: Math.max(10, band * 0.36),
    top: 20 + band + 14,
    base: height - 22,
    ticksY: height - 15,
    small,
  };
}

function voicePath(toks: Tok[], who: Tok["who"], x: (at: number) => number, y: number, max: number): string {
  let d = "";
  for (const tok of toks) {
    if (tok.who !== who) continue;
    const half = Math.min(max, 4 + tok.n * 2.2) / 2;
    d += `M${x(tok.at).toFixed(1)} ${(y - half).toFixed(1)}V${(y + half).toFixed(1)}`;
  }
  return d;
}

function requestPaths(ticks: TrafficSample[], from: number, appliedAt: number, x: (at: number) => number, y: number): { failed: string; before: string; after: string } {
  const paths = { failed: "", before: "", after: "" };
  for (const tick of ticks) {
    if (tick.sentAt < from) continue;
    const at = x(tick.sentAt).toFixed(1);
    if (!tick.ok) paths.failed += `M${at} ${y - 4}V${y + 4}`;
    else if (tick.sentAt >= appliedAt) paths.after += `M${at} ${y - 2}V${y + 3}`;
    else paths.before += `M${at} ${y}V${y + 3}`;
  }
  return paths;
}

function secondsGrid(from: number, to: number, x: (at: number) => number, top: number, bottom: number): { minor: string; major: string } {
  const grid = { minor: "", major: "" };
  for (let s = Math.ceil(from / 1000); s <= Math.ceil(to / 1000) + 1; s++) {
    const line = `M${x(s * 1000).toFixed(1)} ${top}V${bottom}`;
    if (s % 5) grid.minor += line;
    else grid.major += line;
  }
  return grid;
}

const MARK_TONE: Record<Mark["kind"], string> = { call: "mut", end: "mut", tool: "mut", cut: "amber", apply: "ok", win: "ok", dtmf: "caller" };

export function Scope({ feed, ticks, skewMs, trafficRps, callerLabel }: ScopeProps) {
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const motion = useRef({ nowX: 0, pps: 0, skewMs });
  const still = useReducedMotion();

  const measure = useCallback((plot: HTMLDivElement | null) => {
    if (!plot) return;
    const read = () => {
      const box = plot.getBoundingClientRect();
      setSize((current) => (current && current.w === Math.round(box.width) && current.h === Math.round(box.height) ? current : { w: Math.round(box.width), h: Math.round(box.height) }));
    };
    read();
    const observer = new ResizeObserver(read);
    observer.observe(plot);
    return () => observer.disconnect();
  }, []);

  const scroll = useCallback(
    (group: SVGGElement | null) => {
      if (!group || still) return;
      let frame = 0;
      const loop = () => {
        const { nowX, pps, skewMs } = motion.current;
        group.setAttribute("transform", `translate(${(nowX - ((Date.now() + skewMs - EPOCH) / 1000) * pps).toFixed(2)} 0)`);
        frame = requestAnimationFrame(loop);
      };
      frame = requestAnimationFrame(loop);
      return () => cancelAnimationFrame(frame);
    },
    [still],
  );

  if (!size || size.w < 40) {
    return (
      <section className="scope" aria-label="Live tape of the call and checkout traffic">
        <div className="lanes" />
        <div className="plot" ref={measure} />
        <p className="idle">No call on the bridge</p>
      </section>
    );
  }

  const { w, h } = size;
  const f = frameOf(w, h);
  motion.current = { nowX: f.nowX, pps: f.pps, skewMs };
  const live = Date.now() + skewMs;
  const now = still ? Math.floor(live / STILL_REFRESH_MS) * STILL_REFRESH_MS : live;
  const from = now - (f.span + 1) * 1000;
  const x = (at: number) => ((at - EPOCH) / 1000) * f.pps;
  const offset = f.nowX - x(now);
  const appliedAt = feed.applied?.at ?? Infinity;
  const y = (rate: number) => f.base - rate * (f.base - f.top);
  const plot = (run: RatePoint[]): Point[] => run.map((point) => ({ x: x(point.at), y: y(point.rate) }));

  const runs = rollingErrorRate(ticks, from, RATE_STEP_MS, RATE_WINDOW_MS);
  const faulty: Point[][] = [];
  const recovered: Point[][] = [];
  for (const run of runs) {
    const [before, after] = splitAt(run, appliedAt);
    if (before.length > 1) faulty.push(plot(before));
    if (after.length > 1) recovered.push(plot(after));
  }
  const head = runs.at(-1)?.at(-1);
  const requests = requestPaths(ticks, from, appliedAt, x, f.ticksY);
  const toks = since(feed.toks, from);
  const grid = secondsGrid(from, now, x, 20, h);

  const marks = since(feed.marks, from);
  const keys = marks.filter((m) => m.kind === "dtmf");
  const keyX = spreadKeys(keys.map((m) => x(m.at)), KEY_GAP);
  const flagged = marks.filter((m) => m.kind !== "dtmf" && m.kind !== "win");
  const captions = layoutCaptions(flagged.map((m) => ({ x: x(m.at) + offset, text: m.label })), f.nowX, CAPTION_CHAR);
  const windows = marks.filter((m) => m.kind === "win");

  return (
    <section className="scope" aria-label="Live tape of the call and checkout traffic">
      <div className="lanes">
        <span style={{ top: f.y1 }}>
          <b>Bridge</b>
          <small>tokens to Relay</small>
        </span>
        <span className="l2" style={{ top: f.y2 }}>
          <b>{callerLabel}</b>
          <small>speech · keypad</small>
        </span>
        <span className="l3" style={{ top: (f.top + f.base) / 2 }}>
          <b>Checkout</b>
          <small>error rate · {trafficRps} / s</small>
        </span>
      </div>
      <div className="plot" ref={measure}>
        <svg width={w} height={h} role="img" aria-label={head ? `Checkout error rate ${pct(head.rate)}% over the last ${RATE_WINDOW_MS / 1000} seconds` : "Checkout error rate, waiting for traffic"}>
          <defs>
            <linearGradient id="scope-fault" x1="0" y1={f.top} x2="0" y2={f.base} gradientUnits="userSpaceOnUse">
              <stop offset="0" className="g-fault" stopOpacity=".3" />
              <stop offset="1" className="g-fault" stopOpacity="0" />
            </linearGradient>
            <linearGradient id="scope-ok" x1="0" y1={f.top} x2="0" y2={f.base} gradientUnits="userSpaceOnUse">
              <stop offset="0" className="g-ok" stopOpacity=".22" />
              <stop offset="1" className="g-ok" stopOpacity="0" />
            </linearGradient>
            <clipPath id="scope-clip">
              <rect x="0" y="0" width={f.nowX} height={h} />
            </clipPath>
          </defs>
          <path className="lane" d={`M0 ${f.y1.toFixed(1)}H${w}M0 ${f.y2.toFixed(1)}H${w}`} />
          <path className="level" d={`M0 ${f.top.toFixed(1)}H${w}M0 ${((f.top + f.base) / 2).toFixed(1)}H${w}`} />
          <path className="floor" d={`M0 ${f.base + 0.5}H${w}`} />
          {!f.small && (
            <g className="scale">
              <text x={w - 6} y={f.top + 3}>100</text>
              <text x={w - 6} y={(f.top + f.base) / 2 + 3}>50</text>
              <text x={w - 6} y={f.base + 3}>0%</text>
            </g>
          )}
          <g clipPath="url(#scope-clip)">
            <g ref={scroll} transform={`translate(${offset.toFixed(2)} 0)`}>
              <path className="sec" d={grid.minor} />
              <path className="sec five" d={grid.major} />
              {faulty.map((points, i) => (
                <path key={`fa${i}`} className="fill" fill="url(#scope-fault)" d={areaPath(points, f.base)} />
              ))}
              {recovered.map((points, i) => (
                <path key={`ra${i}`} className="fill" fill="url(#scope-ok)" d={areaPath(points, f.base)} />
              ))}
              {faulty.map((points, i) => (
                <path key={`fl${i}`} className="rate fault" d={smoothPath(points)} />
              ))}
              {recovered.map((points, i) => (
                <path key={`rl${i}`} className="rate ok" d={smoothPath(points)} />
              ))}
              <path className="req fault" d={requests.failed} />
              <path className="req" d={requests.before} />
              <path className="req ok" d={requests.after} />
              <path className="voice" d={voicePath(toks, "bridge", x, f.y1, f.voice)} />
              <path className="voice caller" d={voicePath(toks, "caller", x, f.y2, f.voice)} />
              {windows.map((m) => (
                <g key={`w${m.at}`} className="mark ok">
                  <path d={`M${x(m.at).toFixed(1)} ${f.top - 4}V${f.base}`} />
                  <text x={x(m.at) - 6} y={f.top - 6} textAnchor="end">
                    {m.label}
                  </text>
                </g>
              ))}
              {flagged.map((m, i) => {
                const at = x(m.at);
                const bottom = m.kind === "apply" ? h : m.kind === "tool" ? f.y1 - 7 : f.y2 + 17;
                return (
                  <g key={`${m.kind}${m.at}`} className={`mark ${MARK_TONE[m.kind]}${m.kind === "cut" || m.kind === "apply" ? " strong" : ""}`}>
                    <path d={`M${at.toFixed(1)} 15V${bottom.toFixed(1)}`} />
                    {m.kind === "tool" && <path className="gem" d={`M${at.toFixed(1)} ${f.y1 - 5}l5 5l-5 5l-5 -5z`} />}
                    <text x={captions[i]!.x - offset} y="9">
                      {m.label}
                    </text>
                  </g>
                );
              })}
              {keys.map((m, i) => (
                <g key={`k${m.at}${i}`} className="keycap" transform={`translate(${keyX[i]!.toFixed(1)} ${f.y2.toFixed(1)})`}>
                  <rect x="-6.5" y="-8.5" width="13" height="17" rx="2.5" />
                  <text y="3.6" textAnchor="middle">
                    {m.label}
                  </text>
                </g>
              ))}
              {head && (
                <g className={`head ${head.at >= appliedAt ? "ok" : "fault"}`} transform={`translate(${x(head.at).toFixed(1)} ${y(head.rate).toFixed(1)})`}>
                  <circle className="halo" r="7" />
                  <circle r="2.6" />
                </g>
              )}
            </g>
          </g>
          <g className="now">
            <path d={`M${f.nowX + 0.5} 14V${h}`} />
            <path className="pin" d={`M${f.nowX - 3.5} 8h8l-4 6z`} />
          </g>
        </svg>
      </div>
      <p className="idle" style={{ top: (f.y1 + f.y2) / 2 }}>
        No call on the bridge
      </p>
    </section>
  );
}
