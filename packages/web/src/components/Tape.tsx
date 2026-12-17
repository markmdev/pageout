import { useCallback, useRef } from "react";
import type { TrafficSample } from "../api.ts";
import type { Feed } from "../model.ts";

type TapeProps = { feed: Feed; ticks: TrafficSample[]; skewMs: number; trafficRps: number; callerLabel: string };

type Palette = { ink: string; mut: string; dim: string; line2: string; amber: string; fault: string; ok: string; caller: string };

function palette(): Palette {
  const style = getComputedStyle(document.documentElement);
  const read = (name: string) => style.getPropertyValue(name).trim();
  return { ink: read("--ink"), mut: read("--mut"), dim: read("--dim"), line2: read("--line2"), amber: read("--amber"), fault: read("--fault"), ok: read("--ok"), caller: read("--caller") };
}

function draw(canvas: HTMLCanvasElement, colors: Palette, feed: Feed, ticks: TrafficSample[], now: number, rps: number): void {
  const box = canvas.getBoundingClientRect();
  if (!box.width) return;
  const dpr = window.devicePixelRatio || 1;
  const W = box.width;
  const H = box.height;
  if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
  }
  const cx = canvas.getContext("2d")!;
  cx.setTransform(dpr, 0, 0, dpr, 0, 0);
  cx.clearRect(0, 0, W, H);
  const small = W < 520;
  const span = small ? 9 : W < 760 ? 14 : 20;
  const nowX = W - (small ? 14 : 46);
  const pps = nowX / span;
  const T = now / 1000;
  const X = (at: number) => nowX - (T - at / 1000) * pps;
  const from = now - (span + 1) * 1000;
  const top = 18;
  const y1 = top + (H - top) * 0.2;
  const y2 = top + (H - top) * 0.52;
  const yb = H - (small ? 12 : 15);
  const hf = (H - top) * 0.27;

  for (let s = Math.ceil(T - span - 1); s <= T; s++) {
    const x = Math.round(nowX - (T - s) * pps) + 0.5;
    cx.strokeStyle = s % 5 ? "rgba(240,233,221,.035)" : "rgba(240,233,221,.085)";
    cx.beginPath();
    cx.moveTo(x, top);
    cx.lineTo(x, H);
    cx.stroke();
  }
  cx.setLineDash([2, 4]);
  cx.strokeStyle = colors.line2;
  for (const y of [y1, y2]) {
    cx.beginPath();
    cx.moveTo(0, Math.round(y) + 0.5);
    cx.lineTo(W, Math.round(y) + 0.5);
    cx.stroke();
  }
  cx.setLineDash([]);
  cx.beginPath();
  cx.moveTo(0, yb + 0.5);
  cx.lineTo(W, yb + 0.5);
  cx.stroke();

  const appliedAt = feed.applied?.at ?? Infinity;
  const tickWidth = Math.max(1.5, (pps / Math.max(rps, 1)) * 0.5);
  for (const tick of ticks) {
    if (tick.sentAt < from) continue;
    const x = X(tick.sentAt);
    if (!tick.ok) {
      cx.fillStyle = "rgba(255,86,50,.15)";
      cx.fillRect(x - 1.5, yb - hf - 2, tickWidth + 3, hf + 2);
      cx.fillStyle = colors.fault;
      cx.fillRect(x, yb - hf, tickWidth, hf);
    } else {
      const recovered = tick.sentAt >= appliedAt;
      const h = hf * (recovered ? 0.36 : 0.2);
      cx.fillStyle = recovered ? colors.ok : colors.dim;
      cx.fillRect(x, yb - h, tickWidth, h);
    }
  }
  for (const tok of feed.toks) {
    if (tok.at < from) continue;
    const h = Math.min(H * 0.2, 5 + tok.n * 2.4);
    const y = tok.who === "bridge" ? y1 : y2;
    cx.fillStyle = tok.who === "bridge" ? colors.ink : colors.caller;
    cx.fillRect(X(tok.at) - 1, y - h / 2, 2, h);
  }

  const label = '600 11px "Barlow Condensed",sans-serif';
  cx.font = label;
  cx.textBaseline = "middle";
  cx.textAlign = "left";
  cx.letterSpacing = ".8px";
  const digitX = new Map<object, number>();
  let limit = Infinity;
  for (let i = feed.marks.length - 1; i >= 0 && feed.marks[i]!.at >= from; i--) {
    const m = feed.marks[i]!;
    if (m.kind !== "dtmf") continue;
    limit = Math.min(Math.round(X(m.at)) + 0.5, limit - 15);
    digitX.set(m, limit);
  }
  let labelEnd = -Infinity;
  const caption = (text: string, x: number, color: string) => {
    const width = cx.measureText(text).width;
    const start = Math.max(x + 6, labelEnd + 12);
    cx.fillStyle = color;
    if (start + width > nowX - 8 && x - 6 - width > labelEnd + 12) {
      cx.fillText(text, x - 6 - width, 8);
      labelEnd = x - 6;
      return;
    }
    cx.fillText(text, start, 8);
    labelEnd = start + width;
  };
  for (const m of feed.marks) {
    if (m.at < from) continue;
    const x = digitX.get(m) ?? Math.round(X(m.at)) + 0.5;
    if (x < 1 && m.kind !== "dtmf" && m.kind !== "win") continue;
    if (m.kind === "dtmf") {
      cx.fillStyle = "#17130f";
      cx.strokeStyle = colors.caller;
      cx.lineWidth = 1;
      cx.fillRect(x - 6.5, y2 - 8.5, 13, 17);
      cx.strokeRect(x - 6.5, y2 - 8.5, 13, 17);
      cx.fillStyle = colors.caller;
      cx.textAlign = "center";
      cx.font = '500 10px "Martian Mono Variable",monospace';
      cx.fillText(m.label, x, y2 + 0.5);
      cx.font = label;
      cx.textAlign = "left";
      continue;
    }
    if (m.kind === "win") {
      cx.fillStyle = colors.ok;
      cx.fillRect(x - 0.5, yb - hf * 0.36 - 6, 1, hf * 0.36 + 6);
      if (x - 6 - cx.measureText(m.label).width >= 0) {
        cx.textAlign = "right";
        cx.fillText(m.label, x - 6, yb - hf * 0.36 - 11);
        cx.textAlign = "left";
      }
      continue;
    }
    if (m.kind === "tool") {
      cx.strokeStyle = colors.line2;
      cx.beginPath();
      cx.moveTo(x, top - 3);
      cx.lineTo(x, y1 - 7);
      cx.stroke();
      cx.fillStyle = colors.ink;
      cx.beginPath();
      cx.moveTo(x, y1 - 5);
      cx.lineTo(x + 5, y1);
      cx.lineTo(x, y1 + 5);
      cx.lineTo(x - 5, y1);
      cx.fill();
      caption(m.label, x, colors.mut);
      continue;
    }
    const color = m.kind === "cut" ? colors.amber : m.kind === "apply" ? colors.ok : colors.mut;
    cx.strokeStyle = color;
    cx.lineWidth = m.kind === "cut" || m.kind === "apply" ? 1.5 : 1;
    cx.beginPath();
    cx.moveTo(x, top - 3);
    cx.lineTo(x, m.kind === "apply" ? H : y2 + 17);
    cx.stroke();
    cx.lineWidth = 1;
    caption(m.label, x, color);
  }

  const nx = Math.round(nowX) + 0.5;
  cx.strokeStyle = "rgba(240,233,221,.5)";
  cx.beginPath();
  cx.moveTo(nx, top - 5);
  cx.lineTo(nx, H);
  cx.stroke();
  cx.fillStyle = colors.ink;
  cx.beginPath();
  cx.moveTo(nx - 4, top - 11);
  cx.lineTo(nx + 4, top - 11);
  cx.lineTo(nx, top - 5);
  cx.fill();
}

export function Tape({ feed, ticks, skewMs, trafficRps, callerLabel }: TapeProps) {
  const live = useRef({ feed, ticks, skewMs, trafficRps });
  live.current = { feed, ticks, skewMs, trafficRps };

  const animate = useCallback((canvas: HTMLCanvasElement | null) => {
    if (!canvas) return;
    let frame = 0;
    let colors: Palette | null = null;
    const loop = () => {
      colors ??= palette();
      const { feed, ticks, skewMs, trafficRps } = live.current;
      draw(canvas, colors, feed, ticks, Date.now() + skewMs, trafficRps);
      frame = requestAnimationFrame(loop);
    };
    frame = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(frame);
  }, []);

  return (
    <section className="tape" aria-label="Live tape of the call and checkout traffic">
      <div className="lanes">
        <span className="l0">Live tape</span>
        <span className="l1">
          <b>Bridge</b>
          <small>tokens to Relay</small>
        </span>
        <span className="l2">
          <b>{callerLabel}</b>
          <small>speech · keypad</small>
        </span>
        <span className="l3">
          <b>Checkout</b>
          <small>storefront · {trafficRps} / s</small>
        </span>
      </div>
      <canvas ref={animate} />
      <p className="idle">No call on the bridge</p>
    </section>
  );
}
