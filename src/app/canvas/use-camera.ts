import {
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import type { Routes } from "../../shared/layout/routing";
import type { PlaceView } from "../../shared/place";
import type { Item } from "../../shared/scene";
import { type Camera, fit, type Point, zoom } from "./geometry";
import { cameraFromPlace, placeFromCamera } from "./place";

export type Level = {
  id?: string;
  back?: Level;
  place?: PlaceView | null;
  origin?: Point;
  direction?: "in" | "out";
  changedAt?: number;
};

type CameraOptions = {
  svg: RefObject<SVGSVGElement | null>;
  level: Level;
  navigate: (to: Level, explicit?: boolean) => void;
  onPlace?: (view: PlaceView | null) => void;
  fitRequest: number;
  visible: Item[];
  counts: ReadonlyMap<string, number>;
  routes: Routes;

  roomForNotes: boolean;
};

export function useCamera({
  svg,
  level,
  navigate,
  onPlace,
  fitRequest,
  visible,
  counts,
  routes,

  roomForNotes,
}: CameraOptions) {
  const [size, resize] = useState({ width: 1, height: 1 });
  const [measured, setMeasured] = useState(false);
  const sizeRef = useRef(size);
  const [view, setViewState] = useState<Camera | null>(null);
  const viewRef = useRef<Camera | null>(null);
  const onPlaceRef = useRef(onPlace);
  onPlaceRef.current = onPlace;
  const setView = useCallback((next: Camera | null) => {
    viewRef.current = next;
    setViewState(next);
  }, []);
  const placeApplied = useRef(false);
  const emitPlace = useCallback((next: Camera | null) => {
    onPlaceRef.current?.(placeFromCamera(next, sizeRef.current));
  }, []);
  useEffect(() => {
    if (placeApplied.current || !level.place || !measured) return;
    placeApplied.current = true;
    setView(cameraFromPlace(level.place, size));
  }, [level.place, measured, setView, size]);
  const [lastFit, setLastFit] = useState(fitRequest);
  if (fitRequest !== lastFit) {
    setLastFit(fitRequest);
    setView(null);
  }
  const gesture = useRef<{ at: number; view: Camera | null } | null>(null);
  const settling = useRef(level.changedAt);

  const usable = {
    width: size.width,
    height: Math.max(1, size.height - 46),
  };
  const animation = useRef(0);
  const cancelCamera = useCallback(() => {
    cancelAnimationFrame(animation.current);
    animation.current = 0;
  }, []);
  useEffect(() => cancelCamera, [cancelCamera, fitRequest]);
  // In the overview leave room for a sketch to the right, or above
  // the graph in a tall side panel. Never refit a manually placed camera.
  function overview(visible: Item[], routes: Routes, roomForNotes: boolean) {
    const right = roomForNotes && usable.width >= 840 ? 358 : 0;
    const stack = roomForNotes && !right && usable.height > usable.width;
    const top = stack ? Math.min(262, usable.height * 0.37) : 0;
    const fitted = fit(
      visible,
      {
        width: usable.width - right,
        height: Math.max(1, usable.height - top * 1.5),
      },
      routes,
    );
    fitted.y += top;
    return fitted;
  }
  const fitted = overview(visible, routes, roomForNotes);
  const cam = view ?? fitted;

  useEffect(() => {
    const el = svg.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (width <= 0 || height <= 0) return;
      const previous = sizeRef.current;
      if (previous.width > 1 && previous.height > 1 && viewRef.current) {
        const shifted = {
          ...viewRef.current,
          x: viewRef.current.x + (width - previous.width) / 2,
          y: viewRef.current.y + (height - previous.height) / 2,
        };
        viewRef.current = shifted;
        setViewState(shifted);
      }
      sizeRef.current = { width, height };
      setMeasured(true);
      resize({ width, height });
    });
    observer.observe(el);
    const fullscreen = () => setView(null);
    document.addEventListener("fullscreenchange", fullscreen);
    return () => {
      observer.disconnect();
      document.removeEventListener("fullscreenchange", fullscreen);
    };
  }, [svg, setView]);
  // Snapshots and Live must wait until the panel is measured and any saved
  // camera place is actually in effect, not merely until the SVG exists.
  const ready = measured && (!level.place || placeApplied.current);

  function enter(n: Item, previous?: Camera | null, explicit = true) {
    if (!counts.has(n.id)) return;
    const origin = { x: cam.x + n.x * cam.k, y: cam.y + n.y * cam.k };
    const prior = previous === undefined ? viewRef.current : previous;
    navigate(
      {
        id: n.id,
        back: {
          id: level.id,
          back: level.back,
          place: placeFromCamera(prior, sizeRef.current),
        },
        origin,
      },
      explicit,
    );
  }
  function magnify(factor: number, p: Point, target?: Item, explicit = true) {
    const now = performance.now();
    const next = zoom(cam, p, factor, fitted.k);
    if (!gesture.current || now - gesture.current.at > 320)
      gesture.current = { at: now, view };
    gesture.current.at = now;
    if (factor < 1 && level.back && next.k <= fitted.k * 0.8) {
      navigate(level.back, explicit);
      return;
    }
    const threshold = Math.min(
      3,
      Math.max(fitted.k * 1.85, Math.min(size.width, size.height) / 480),
    );
    if (factor > 1 && target && counts.has(target.id) && next.k >= threshold) {
      enter(target, gesture.current.view, explicit);
      return;
    }
    setView(next);
    if (explicit) emitPlace(next);
  }

  function wheelZoom(factor: number, p: Point, target?: Item) {
    // Stay at the overview until this wheel burst ends or changes direction.
    const now = performance.now();
    if (
      settling.current !== undefined &&
      now - settling.current < 280 &&
      (level.direction === "in" ? factor > 1 : factor < 1)
    ) {
      settling.current = now;
      return;
    }
    settling.current = undefined;
    magnify(factor, p, target);
  }

  function frame(nodes: Item[], animate: boolean, explicit = true) {
    cancelCamera();
    // Keep room for drill-down badges and the voice pointer.
    const inset = Math.min(32, usable.width / 12, usable.height / 12);
    const target = fit(nodes, {
      width: usable.width - 2 * inset,
      height: usable.height - 2 * inset,
    });
    target.x += inset;
    target.y += inset;
    // Save the action time and target before an animation can finish later.
    if (explicit) emitPlace(target);
    if (!animate || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setView(target);
      return;
    }
    const start = performance.now();
    function move(now: number) {
      const t = 1 - (1 - Math.min(1, Math.max(0, now - start) / 340)) ** 3;
      const next = {
        x: cam.x + (target.x - cam.x) * t,
        y: cam.y + (target.y - cam.y) * t,
        k: cam.k + (target.k - cam.k) * t,
      };
      setView(next);
      animation.current = t < 1 ? requestAnimationFrame(move) : 0;
    }
    animation.current = requestAnimationFrame(move);
  }

  function step(k: number, focus?: Item) {
    const at = focus
      ? { x: cam.x + focus.x * cam.k, y: cam.y + focus.y * cam.k }
      : { x: size.width / 2, y: size.height / 2 };
    magnify(k, at, focus);
  }

  return {
    cam,
    ready,
    overview: (nodes: Item[], routes: Routes, notes: boolean) =>
      view ?? overview(nodes, routes, notes),
    size,
    usable,
    frame,
    cancelCamera,
    setView,
    commitView: () => emitPlace(viewRef.current),
    enter,
    wheelZoom,
    step,
    focus: (node: Item) => {
      const next = fit([node], usable);
      setView(next);
      emitPlace(next);
    },
    fitAll: (explicit = true) => {
      setView(null);
      if (explicit) emitPlace(null);
    },
  };
}
