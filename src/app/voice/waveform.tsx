import { useEffect, useRef } from "react";

import type { Recording } from "./record";

export function Waveform({ analyser, started }: Recording) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const timer = useRef<HTMLTimeElement>(null);
  useEffect(() => {
    const el = canvas.current!;
    const clock = timer.current!;
    const ctx = el.getContext("2d")!;
    const samples = new Float32Array(analyser.fftSize);
    const levels: number[] = [];
    const reduced = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    let last = 0;
    let frame = 0;

    function draw(now: number) {
      frame = requestAnimationFrame(draw);
      if (now - last < (reduced ? 150 : 32)) return;
      last = now;
      const elapsed = Math.max(0, Math.floor((now - started) / 1000));
      const time =
        Math.floor(elapsed / 60) + ":" + String(elapsed % 60).padStart(2, "0");
      if (clock.textContent !== time) clock.textContent = time;

      analyser.getFloatTimeDomainData(samples);
      let energy = 0;
      for (const sample of samples) energy += sample * sample;
      const rms = Math.sqrt(energy / samples.length);
      const level = Math.min(1, Math.sqrt(rms * 3));
      const width = el.clientWidth;
      const height = el.clientHeight;
      if (el.width !== width * 2 || el.height !== height * 2) {
        el.width = width * 2;
        el.height = height * 2;
        ctx.scale(2, 2);
        ctx.strokeStyle = getComputedStyle(el).color;
        ctx.lineWidth = 2.8;
        ctx.lineCap = "round";
      }
      const bars = Math.ceil(width / 5);
      levels.unshift(level);
      if (levels.length > bars) levels.length = bars;
      ctx.clearRect(0, 0, width, height);
      for (let i = 0; i < bars; i++) {
        const x = width - 3 - i * 5;
        const amplitude = reduced
          ? Number(i < level * bars) * 0.46
          : (levels[i] ?? 0);
        const h = 0.2 + amplitude * (height / 2 - 2);
        ctx.globalAlpha = amplitude ? 1 : 0.36;
        ctx.beginPath();
        ctx.moveTo(x, height / 2 - h);
        ctx.lineTo(x, height / 2 + h);
        ctx.stroke();
      }
    }
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [analyser, started]);
  return (
    <>
      <time ref={timer}>0:00</time>
      <canvas aria-hidden="true" ref={canvas} />
    </>
  );
}
