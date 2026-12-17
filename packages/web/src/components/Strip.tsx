import { useCallback } from "react";

type StripProps = { total: number; sequence: string; count: number; good: boolean; id?: string };

export function Strip({ total, sequence, count, good, id }: StripProps) {
  const paint = useCallback(
    (canvas: HTMLCanvasElement | null) => {
      if (!canvas) return;
      const draw = () => {
        const box = canvas.getBoundingClientRect();
        if (!box.width) return;
        const dpr = window.devicePixelRatio || 1;
        const width = Math.round(box.width * dpr);
        const height = Math.round(box.height * dpr);
        if (canvas.width !== width || canvas.height !== height) {
          canvas.width = width;
          canvas.height = height;
        }
        const ctx = canvas.getContext("2d")!;
        const style = getComputedStyle(canvas);
        const color = (name: string) => style.getPropertyValue(name).trim();
        const slots = Math.max(total, count, 1);
        const pitch = width / slots;
        const bar = Math.max(dpr * 0.8, pitch * 0.56);
        ctx.clearRect(0, 0, width, height);
        for (let i = 0; i < slots; i++) {
          if (i >= count) {
            ctx.fillStyle = color("--te");
            ctx.fillRect(i * pitch, height - dpr * 1.5, bar, dpr * 1.5);
          } else if (sequence[i] === "1") {
            ctx.fillStyle = color("--tf");
            ctx.fillRect(i * pitch, 0, bar, height);
          } else {
            ctx.fillStyle = color(good ? "--tg" : "--to");
            ctx.fillRect(i * pitch, height * 0.55, bar, height * 0.45);
          }
        }
      };
      draw();
      const observer = new ResizeObserver(draw);
      observer.observe(canvas);
      return () => observer.disconnect();
    },
    [total, sequence, count, good],
  );

  return <canvas ref={paint} id={id} className="strip" role="img" aria-label={`${count} of ${total} probe requests, ${[...sequence].filter((c) => c === "1").length} failed`} />;
}
