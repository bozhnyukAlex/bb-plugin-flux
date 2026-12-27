import { type RefObject, useEffect, useRef } from "react";

// A bundle of fine threads, at rest in setup and driven by the current
// speaker's RMS in the call. Keep meter updates out of React.
export function Signal({
  level,
  paused = false,
}: {
  level: RefObject<number>;
  paused?: boolean;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = ref.current!;
    const ctx = el.getContext("2d")!;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    let frame = 0,
      energy = 0,
      last = 0;
    const ink = ctx.createLinearGradient(-59, -35, 57, 34);
    ink.addColorStop(0, "#ceabff");
    ink.addColorStop(0.38, "#79afff");
    ink.addColorStop(0.7, "#46ffe2");
    ink.addColorStop(1, "#e2fff7");
    function draw(now: number) {
      if (!reduced && !paused) frame = requestAnimationFrame(draw);
      if (last && now - last < 30) return;
      last = now;
      const t = reduced || paused ? 0 : now / 1200;
      const v = Math.min(1, Math.sqrt(level.current * 6));
      energy += (v - energy) * (v > energy ? 0.5 : 0.13);
      ctx.clearRect(0, 0, 180, 180);
      ctx.save();
      ctx.translate(90, 90);
      ctx.rotate(0.3 * Math.sin(t * 0.6));
      ctx.globalCompositeOperation = "lighter";
      ctx.strokeStyle = ink;
      for (let i = 0; i < 26; i++) {
        const p = (i / 26) * Math.PI * 2;
        ctx.lineWidth = i % 4 === 0 ? 1.7 : 1;
        ctx.globalAlpha = 0.32 + 0.16 * Math.cos(p + t);
        ctx.beginPath();
        for (let j = 0; j <= 96; j++) {
          const a = (j / 96) * Math.PI * 2;
          const r =
            50 +
            9 * Math.sin(a * 2 + p + t) +
            6 * Math.cos(3 * a - t) +
            (5 + energy * 11) * Math.sin(3 * a - t * 1.6 + p) +
            energy * 6;
          const x = Math.cos(a) * r;
          const y = Math.sin(a) * r * 0.97 + 12 * Math.sin(p + a + t * 0.5);
          if (!j) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.closePath();
        ctx.stroke();
      }
      ctx.restore();
    }
    draw(performance.now());
    return () => cancelAnimationFrame(frame);
  }, [level, paused]);
  return (
    <canvas
      aria-hidden="true"
      ref={ref}
      className="flux-signal"
      width="180"
      height="180"
    />
  );
}
