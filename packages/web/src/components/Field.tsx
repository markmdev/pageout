import { useCallback, useRef } from "react";

type FieldProps = { turbulence: number; voiceAt: number | null };

const FRAME_MS = 33;
const ROW_PITCH = 36;
const STEP = 20;

function parseHex(value: string): [number, number, number] | null {
  const match = /^#([0-9a-f]{6})$/i.exec(value.trim());
  if (!match) return null;
  const packed = Number.parseInt(match[1]!, 16);
  return [packed >> 16, (packed >> 8) & 255, packed & 255];
}

export function Field({ turbulence, voiceAt }: FieldProps) {
  const signal = useRef({ turbulence, voiceAt });
  signal.current = { turbulence, voiceAt };

  const animate = useCallback((canvas: HTMLCanvasElement | null) => {
    if (!canvas) return;
    const ctx = canvas.getContext("2d")!;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)");
    const app = canvas.closest(".app") ?? document.documentElement;
    let frame = 0;
    let last = 0;
    let energy = signal.current.turbulence;
    let voice = 0;
    let color: [number, number, number] = [245, 166, 35];
    let width = 0;
    let height = 0;

    const fit = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      width = window.innerWidth;
      height = window.innerHeight;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    const paint = (time: number) => {
      const t = time / 1000;
      const target = parseHex(getComputedStyle(app).getPropertyValue("--sig"));
      if (target) color = [color[0] + (target[0] - color[0]) * 0.06, color[1] + (target[1] - color[1]) * 0.06, color[2] + (target[2] - color[2]) * 0.06];
      energy += (signal.current.turbulence - energy) * 0.04;
      const speaking = signal.current.voiceAt !== null && Date.now() - signal.current.voiceAt < 500 ? 1 : 0;
      voice += (speaking - voice) * 0.12;

      ctx.clearRect(0, 0, width, height);
      ctx.lineWidth = 1;
      const rows = Math.max(6, Math.round(height / ROW_PITCH));
      const amplitude = 5 + 15 * energy;
      for (let row = 0; row < rows; row++) {
        const depth = (row + 0.5) / rows;
        const y0 = depth * height;
        const presence = Math.min(1, Math.max(0, (depth - 0.16) / 0.5));
        ctx.strokeStyle = `rgba(${color[0].toFixed(0)},${color[1].toFixed(0)},${color[2].toFixed(0)},${(0.035 + 0.085 * presence).toFixed(3)})`;
        ctx.beginPath();
        for (let px = -STEP; px <= width + STEP; px += STEP) {
          const u = px / width;
          const packet = Math.exp(-((u - 0.5 - 0.32 * Math.sin(t * 0.07 + row * 0.19)) ** 2) / 0.09);
          const swell = Math.sin(u * 6.4 + t * 0.34 + row * 0.55) * 0.62 + Math.sin(u * 2.7 - t * 0.17 + row * 0.31) * 0.5;
          const chop = Math.sin(u * 19 - t * 0.9 + row * 1.7) * 0.34 * energy;
          const speech = Math.sin(u * 44 - t * 5.2 + row) * 0.22 * voice;
          const y = y0 + amplitude * (0.3 + 0.7 * packet) * (swell + chop + speech);
          if (px === -STEP) ctx.moveTo(px, y);
          else ctx.lineTo(px, y);
        }
        ctx.stroke();
      }
    };

    const loop = (time: number) => {
      frame = requestAnimationFrame(loop);
      if (time - last < FRAME_MS) return;
      last = time;
      paint(time);
    };

    const start = () => {
      cancelAnimationFrame(frame);
      fit();
      if (still.matches) paint(0);
      else frame = requestAnimationFrame(loop);
    };
    start();
    window.addEventListener("resize", start);
    still.addEventListener("change", start);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", start);
      still.removeEventListener("change", start);
    };
  }, []);

  return <canvas className="field" ref={animate} aria-hidden="true" />;
}
