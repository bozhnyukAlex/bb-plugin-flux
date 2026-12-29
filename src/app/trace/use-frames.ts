import { type RefObject, useLayoutEffect, useRef } from "react";

import type { Emit } from "../../shared/trace";
import { renderFrame } from "../canvas/snapshot";

// The SVG is cloned synchronously. Encoding may finish after a later command,
// so identify the actual command and capture instant separately from arrival.
export function useFrames(
  emit: Emit | undefined,
  svg: RefObject<SVGSVGElement | null>,
  command: string | undefined,
  state: {
    rev: number;
    cam: object;
    size: { width: number; height: number };
    [key: string]: unknown;
  },
) {
  const last = useRef<
    { emit: Emit; key: string; command?: string; camera: string } | undefined
  >(undefined);
  const timeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useLayoutEffect(() => () => clearTimeout(timeout.current), []);
  useLayoutEffect(() => {
    if (!emit || !svg.current || state.size.width <= 1) {
      clearTimeout(timeout.current);
      last.current = undefined;
      return;
    }
    const { cam, size, ...view } = state;
    const key = JSON.stringify(view),
      camera = JSON.stringify([cam, size]);
    const prev = last.current;
    const id = prev?.command !== command ? command : undefined;
    const changed = prev?.emit !== emit || prev.key !== key || !!id;
    if (!changed && prev.camera === camera) return;
    last.current = { emit, key, camera, command };
    clearTimeout(timeout.current);
    const el = svg.current;
    const capture = () => {
      const data = { ...state, id, capturedAt: Date.now() };
      void renderFrame(el, true).then(
        (png) => emit("frame", data, "info", png),
        () => emit("frameFailed", data, "warning"),
      );
    };
    if (changed) capture();
    else timeout.current = setTimeout(capture, 160);
  });
}
