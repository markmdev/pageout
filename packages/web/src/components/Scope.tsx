import { useCallback, useRef, useState } from "react";
import type { TrafficSample } from "../api.ts";
import { useReducedMotion } from "../motion.ts";
import type { Feed, Mark, Tok } from "../model.ts";
import {
  areaPath,
  heardSpans,
  laneCopy,
  layoutCaptions,
  levelBars,
  liveReading,
  recordLevel,
  rollingErrorRate,
  since,
  smoothPath,
  splitAt,
  spreadKeys,
  type Levels,
  type LevelSample,
  type Point,
  type RatePoint,
  type Span,
} from "../scope.ts";

type ScopeProps = { feed: Feed; ticks: TrafficSample[]; skewMs: number; trafficRps: number; callerLabel: string; live: boolean; simulated: boolean; levels?: Levels; runbook?: string | null };

const EPOCH = Date.now();
const RATE_STEP_MS = 200;
const RATE_WINDOW_MS = 3000;
const STILL_REFRESH_MS = 1000;
const CAPTION_CHAR = 6.2;
const CAPTION_BAND = 20;
const KEY_GAP = 15;
const LEVEL_LIMIT = 1500;
const HEARD_GAP_MS = 1500;
const TURN_GAP_MS = 600;
const TURN_MIN_PX = 5;
const BAR_PITCH_PX = 3.4;
const BAR_GRID_MS = 40;
const SCROLL_SLACK_S = 0.3;

type Lanes = { bridge: number; caller: number; voice: number };
type Chart = { top: number; base: number; ticks: number | null };
type Trace = { line: string; area: string };
type Frame = { nowX: number; pps: number; span: number; small: boolean; lanes: Lanes | null; chart: Chart | null };

function frameOf(width: number, height: number, focus: boolean, charted: boolean): Frame {
  const small = width < 520;
  const span = small ? 9 : width < 760 ? 14 : 20;
  const nowX = width - (small ? 34 : 46);
  const base = { nowX, pps: nowX / span, span, small };
  if (!focus) return { ...base, lanes: null, chart: { top: 12, base: height - 10, ticks: null } };
  const room = Math.max(24, height - CAPTION_BAND);
  const band = charted ? Math.min(room * 0.42, 108) : room;
  const lanes = { bridge: CAPTION_BAND + band * 0.3, caller: CAPTION_BAND + band * (charted ? 0.8 : 0.72), voice: Math.max(10, Math.min(band * 0.36, 40)) };
  if (!charted) return { ...base, lanes, chart: null };
  const top = CAPTION_BAND + band + 14;
  return { ...base, lanes, chart: { top, base: Math.max(top + 8, height - 22), ticks: height - 15 } };
}

function tokenPath(toks: Tok[], who: Tok["who"], heard: Span[], x: (at: number) => number, y: number, max: number): string {
  let d = "";
  for (const tok of toks) {
    if (tok.who !== who || heard.some((span) => tok.at >= span.from && tok.at <= span.to)) continue;
    const half = Math.min(max, 4 + tok.n * 2.2) / 2;
    d += `M${x(tok.at).toFixed(1)} ${(y - half).toFixed(1)}V${(y + half).toFixed(1)}`;
  }
  return d;
}

function turnPath(toks: Tok[], who: Tok["who"], x: (at: number) => number, y: number): string {
  return heardSpans(toks.filter((tok) => tok.who === who), TURN_GAP_MS)
    .map((turn) => `M${x(turn.from).toFixed(1)} ${y.toFixed(1)}H${Math.max(x(turn.to), x(turn.from) + TURN_MIN_PX).toFixed(1)}`)
    .join("");
}

function levelPath(bars: RatePoint[], x: (at: number) => number, y: number, max: number): string {
  let d = "";
  for (const bar of bars) {
    const half = (bar.rate * max) / 2;
    if (half < 0.8) continue;
    d += `M${x(bar.at).toFixed(1)} ${(y - half).toFixed(1)}V${(y + half).toFixed(1)}`;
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

export function Scope({ feed, ticks, skewMs, trafficRps, callerLabel, live, simulated, levels, runbook }: ScopeProps) {
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const motion = useRef({ nowX: 0, pps: 0, skewMs });
  const heard = useRef<LevelSample[]>([]);
  const lastLevels = useRef<Levels | null>(null);
  const reduced = useReducedMotion();
  const focus = live || feed.applied !== null;
  const charted = runbook !== null;
  const still = reduced || !focus;

  if (levels && levels !== lastLevels.current) {
    lastLevels.current = levels;
    if (levels.input > 0 || levels.output > 0) recordLevel(heard.current, Date.now() + skewMs, levels, LEVEL_LIMIT);
  }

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

  if (!charted && !focus) return null;

  const mode = focus ? "tape" : "strip";
  const label = focus ? (charted ? `Live ${simulated ? "simulated " : ""}call and checkout error rate` : `Live ${simulated ? "simulated " : ""}call`) : "Checkout error rate";

  if (!size || size.w < 40) {
    return (
      <section className="scope" data-mode={mode} data-charted={charted} aria-label={label}>
        <div className="lanes" />
        <div className="plot" ref={measure} />
      </section>
    );
  }

  const { w, h } = size;
  const f = frameOf(w, h, focus, charted);
  motion.current = { nowX: f.nowX, pps: f.pps, skewMs };
  const clock = Date.now() + skewMs;
  const now = still ? Math.floor(clock / STILL_REFRESH_MS) * STILL_REFRESH_MS : clock;
  const from = now - (f.span + 1) * 1000;
  const x = (at: number) => ((at - EPOCH) / 1000) * f.pps;
  const offset = f.nowX - x(now);
  const leftEdge = f.pps * SCROLL_SLACK_S;
  const appliedAt = feed.applied?.at ?? Infinity;
  const { lanes, chart } = f;

  const faulty: Trace[] = [];
  const recovered: Trace[] = [];
  let head: RatePoint | undefined;
  let requests = { failed: "", before: "", after: "" };
  if (chart) {
    const y = (rate: number) => chart.base - rate * (chart.base - chart.top);
    const trace = (run: RatePoint[]): Trace => {
      const points: Point[] = run.map((point) => ({ x: x(point.at), y: y(point.rate) }));
      return { line: smoothPath(points), area: areaPath(points, chart.base) };
    };
    const runs = rollingErrorRate(still ? ticks.filter((tick) => tick.sentAt <= now) : ticks, from, RATE_STEP_MS, RATE_WINDOW_MS);
    for (const run of runs) {
      const [before, after] = splitAt(run, appliedAt);
      if (before.length > 1) faulty.push(trace(before));
      if (after.length > 1) recovered.push(trace(after));
    }
    head = runs.at(-1)?.at(-1);
    if (chart.ticks !== null) requests = requestPaths(ticks, from, appliedAt, x, chart.ticks);
  }
  const reading = liveReading(head, now, RATE_WINDOW_MS);
  const headY = chart && head ? chart.base - head.rate * (chart.base - chart.top) : 0;

  const marks = lanes ? since(feed.marks, from) : [];
  const keys = marks.filter((m) => m.kind === "dtmf");
  const keyX = spreadKeys(keys.map((m) => x(m.at)), KEY_GAP);
  const flagged = marks.filter((m) => m.kind !== "dtmf" && m.kind !== "win");
  const captions = layoutCaptions(flagged.map((m) => ({ x: x(m.at) + offset, text: m.label })), f.nowX, CAPTION_CHAR, leftEdge);
  const windows = chart ? marks.filter((m) => m.kind === "win") : [];

  const grid = focus ? secondsGrid(from, now, x, CAPTION_BAND, h) : null;

  const toks = lanes ? since(feed.toks, from) : [];
  const samples = lanes ? since(heard.current, from) : [];
  const spans = heardSpans(samples, HEARD_GAP_MS);
  const lane = laneCopy(simulated);
  const barMs = Math.max(BAR_GRID_MS, Math.ceil(((BAR_PITCH_PX / f.pps) * 1000) / BAR_GRID_MS) * BAR_GRID_MS);

  return (
    <section className="scope" data-mode={mode} data-charted={charted} data-live={live} aria-label={label}>
      <div className="lanes">
        {lanes && (
          <>
            <span className="l1" style={{ top: lanes.bridge }}>
              <b>PageOut</b>
              <small>{lane.bridge}</small>
            </span>
            <span className="l2" style={{ top: lanes.caller }}>
              <b>{callerLabel}</b>
              <small>{charted ? lane.caller : simulated ? "text" : "voice"}</small>
            </span>
          </>
        )}
        {chart && (
          <span className="l3" style={{ top: (chart.top + chart.base) / 2 }}>
            <b>Checkout</b>
            <em data-testid="live-rate">{reading.rate}</em>
            <small data-testid="live-rate-note">{reading.note}</small>
            {focus && <small>error rate · {trafficRps} / s</small>}
          </span>
        )}
      </div>
      <div className="plot" ref={measure}>
        <svg width={w} height={h} role="img" aria-label={chart ? reading.label : label}>
          <defs>
            <clipPath id="scope-clip">
              <rect x="0" y="0" width={f.nowX} height={h} />
            </clipPath>
            {chart && (
              <>
              <linearGradient id="scope-fault" x1="0" y1={chart.top} x2="0" y2={chart.base} gradientUnits="userSpaceOnUse">
                <stop offset="0" className="g-fault" stopOpacity=".3" />
                <stop offset="1" className="g-fault" stopOpacity="0" />
              </linearGradient>
              <linearGradient id="scope-ok" x1="0" y1={chart.top} x2="0" y2={chart.base} gradientUnits="userSpaceOnUse">
                <stop offset="0" className="g-ok" stopOpacity=".22" />
                <stop offset="1" className="g-ok" stopOpacity="0" />
              </linearGradient>
              </>
            )}
          </defs>
          {lanes && <path className="lane" d={`M0 ${lanes.bridge.toFixed(1)}H${w}M0 ${lanes.caller.toFixed(1)}H${w}`} />}
          {chart && (
            <>
              {focus && <path className="level" d={`M0 ${chart.top.toFixed(1)}H${w}M0 ${((chart.top + chart.base) / 2).toFixed(1)}H${w}`} />}
              <path className="floor" d={`M0 ${chart.base + 0.5}H${w}`} />
              <g className="scale">
                <text x={w - 6} y={chart.top + 3}>100</text>
                {focus && <text x={w - 6} y={(chart.top + chart.base) / 2 + 3}>50</text>}
                <text x={w - 6} y={chart.base - 4}>0%</text>
              </g>
            </>
          )}
          <g clipPath="url(#scope-clip)">
            <g ref={scroll} transform={`translate(${offset.toFixed(2)} 0)`}>
              {grid && (
                <>
                  <path className="sec" d={grid.minor} />
                  <path className="sec five" d={grid.major} />
                </>
              )}
              {faulty.map((run, i) => (
                <path key={`fa${i}`} className="fill" fill="url(#scope-fault)" d={run.area} />
              ))}
              {recovered.map((run, i) => (
                <path key={`ra${i}`} className="fill" fill="url(#scope-ok)" d={run.area} />
              ))}
              {faulty.map((run, i) => (
                <path key={`fl${i}`} className="rate fault" d={run.line} />
              ))}
              {recovered.map((run, i) => (
                <path key={`rl${i}`} className="rate ok" d={run.line} />
              ))}
              <path className="req fault" d={requests.failed} />
              <path className="req" d={requests.before} />
              <path className="req ok" d={requests.after} />
              {lanes && simulated && (
                <g className="voices">
                  <path className="turn" d={turnPath(toks, "bridge", x, lanes.bridge)} />
                  <path className="turn caller" d={turnPath(toks, "caller", x, lanes.caller)} />
                </g>
              )}
              {lanes && !simulated && (
                <g className="voices">
                  <path className="voice" d={tokenPath(toks, "bridge", spans, x, lanes.bridge, lanes.voice) + levelPath(levelBars(samples, "output", barMs), x, lanes.bridge, lanes.voice)} />
                  <path className="voice caller" d={tokenPath(toks, "caller", spans, x, lanes.caller, lanes.voice) + levelPath(levelBars(samples, "input", barMs), x, lanes.caller, lanes.voice)} />
                </g>
              )}
              {chart &&
                windows.map((m) => {
                  const at = x(m.at);
                  const width = m.label.length * CAPTION_CHAR;
                  const before = at + offset - 6 - width >= leftEdge;
                  const after = at + offset >= leftEdge && at + offset + 6 + width <= f.nowX - 4;
                  return (
                    <g key={`w${m.at}`} className="mark ok">
                      <path d={`M${at.toFixed(1)} ${chart.top - 4}V${chart.base}`} />
                      {(before || after) && (
                        <text x={before ? at - 6 : at + 6} y={chart.top - 6} textAnchor={before ? "end" : "start"}>
                          {m.label}
                        </text>
                      )}
                    </g>
                  );
                })}
              {lanes &&
                flagged.map((m, i) => {
                  const at = x(m.at);
                  const bottom = m.kind === "apply" ? h : m.kind === "tool" ? lanes.bridge - 7 : lanes.caller + 17;
                  return (
                    <g key={`${m.kind}${m.at}`} className={`mark ${MARK_TONE[m.kind]}${m.kind === "cut" || m.kind === "apply" ? " strong" : ""}`}>
                      <path d={`M${at.toFixed(1)} 15V${bottom.toFixed(1)}`} />
                      {m.kind === "tool" && <path className="gem" d={`M${at.toFixed(1)} ${lanes.bridge - 5}l5 5l-5 5l-5 -5z`} />}
                      {captions[i]!.fits && (
                        <text x={captions[i]!.x - offset} y="10">
                          {m.label}
                        </text>
                      )}
                    </g>
                  );
                })}
              {lanes &&
                keys.map((m, i) => (
                  <g key={`k${m.at}${i}`} className="keycap" transform={`translate(${keyX[i]!.toFixed(1)} ${lanes.caller.toFixed(1)})`}>
                    <rect x="-6.5" y="-8.5" width="13" height="17" rx="2.5" />
                    <text y="3.6" textAnchor="middle">
                      {m.label}
                    </text>
                  </g>
                ))}
              {head && (
                <g className={`head ${head.at >= appliedAt ? "ok" : "fault"}`} transform={`translate(${x(head.at).toFixed(1)} ${headY.toFixed(1)})`}>
                  {focus && <circle className="halo" r="7" />}
                  <circle r="2.6" />
                </g>
              )}
            </g>
          </g>
          {focus && (
            <g className="now">
              <path d={`M${f.nowX + 0.5} 14V${h}`} />
              <path className="pin" d={`M${f.nowX - 3.5} 8h8l-4 6z`} />
            </g>
          )}
        </svg>
      </div>
    </section>
  );
}
