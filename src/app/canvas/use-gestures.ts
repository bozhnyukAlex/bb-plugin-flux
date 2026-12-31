import {
  type PointerEvent,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";

import {
  browserBounds,
  type BrowserNode,
  type Item,
  type Patch,
} from "../../shared/scene";
import type { Camera, Point } from "./geometry";
import type { useCamera } from "./use-camera";

type Drag = {
  pointer: number;
  badge: boolean;
  group?: Item[];
  start: Point;
  cam: Camera;
  node?: Point & { id: string };
  resize?: BrowserNode;
  rev: number;
};

type GestureOptions = {
  svg: RefObject<SVGSVGElement | null>;
  camera: ReturnType<typeof useCamera>;
  visible: Item[];
  rev: number;
  selected?: string;
  select: (id?: string) => void;
  send: (patch: Patch) => Promise<void>;
};

export const interactiveTarget =
  "button,canvas,.flux-widget-body,[data-worker]";

const offset = (el: SVGSVGElement, p: { clientX: number; clientY: number }) => {
  const r = el.getBoundingClientRect();
  return { x: p.clientX - r.left, y: p.clientY - r.top };
};

function resizeWindow(n: BrowserNode, dx: number, dy: number, scale: number) {
  const { minWidth, maxWidth, minHeight, maxHeight } = browserBounds;
  const width = Math.min(
    maxWidth,
    Math.max(minWidth, n.width + Math.round(dx / scale)),
  );
  const height = Math.min(
    maxHeight,
    Math.max(minHeight, n.height + Math.round(dy / scale)),
  );
  return {
    ...n,
    width,
    height,
    x: n.x + (width - n.width) / 2,
    y: n.y + (height - n.height) / 2,
  };
}

export function useGestures({
  svg,
  camera,
  visible,
  rev,
  selected,
  select,
  send,
}: GestureOptions) {
  const { cam, setView } = camera;
  const [preview, setPreview] = useState<Drag["node"] | BrowserNode>();
  const drag = useRef<Drag | null>(null);
  const [offsets, shift] = useState<Map<string, Point>>();
  const nodes = offsets
    ? visible.map((n) => ({ ...n, ...offsets.get(n.id) }))
    : preview
      ? visible.map((n) => (n.id === preview.id ? { ...n, ...preview } : n))
      : visible;
  const byId = new Map(nodes.map((n) => [n.id, n]));

  useEffect(() => {
    const el = svg.current;
    if (!el) return;
    function wheel(event: WheelEvent) {
      if (!el || drag.current) return;
      event.preventDefault();
      event.stopPropagation();
      const p = offset(el, event);
      const delta = event.deltaY * (event.deltaMode === 1 ? 18 : 1);
      const factor = Math.exp(-delta * (event.ctrlKey ? 0.009 : 0.002));
      const target = (event.target as Element)
        .closest("[data-node]")
        ?.getAttribute("data-node");
      camera.wheelZoom(factor, p, target ? byId.get(target) : undefined);
    }
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  });

  function down(e: PointerEvent<SVGSVGElement>) {
    if (drag.current || e.button !== 0) return;
    const target = e.target as Element;
    const tile = target.closest("[data-node]");
    const group = target.closest("[data-frame]")?.getAttribute("data-frame");
    const key = tile?.getAttribute("data-node");
    const node = key ? byId.get(key) : undefined;
    if (target.closest(interactiveTarget)) {
      if (node) select(node.id);
      return;
    }
    e.preventDefault();
    e.currentTarget
      .closest<HTMLElement>(".flux-root")
      ?.focus({ preventScroll: true });
    drag.current = {
      pointer: e.pointerId,
      group: group ? visible.filter((n) => n.group === group) : undefined,
      badge: !!target.closest("[data-inside]"),
      start: offset(e.currentTarget, e),
      cam,
      rev,
      node: node ? { id: node.id, x: node.x, y: node.y } : undefined,
      resize:
        node?.kind === "browser" && target.closest("[data-resize]")
          ? node
          : undefined,
    };
    (tile ?? e.currentTarget).setPointerCapture(e.pointerId);
  }
  function handle(e: PointerEvent<SVGSVGElement>, done: boolean) {
    const d = drag.current;
    if (!d || d.pointer !== e.pointerId) return;
    if (done) drag.current = null;
    const point = offset(e.currentTarget, e);
    const dx = point.x - d.start.x,
      dy = point.y - d.start.y;
    if (Math.hypot(dx, dy) < 3) {
      shift(undefined);
      setPreview(undefined);
      if (done) {
        if (d.group) camera.frame(d.group, true);
        else if (d.badge && d.node) {
          const node = byId.get(d.node.id);
          if (node) camera.enter(node);
        } else select(d.node?.id === selected ? undefined : d.node?.id);
      }
      return;
    }
    if (d.group) {
      const move = d.group.map((n) => ({
        id: n.id,
        x: n.x + Math.round(dx / d.cam.k),
        y: n.y + Math.round(dy / d.cam.k),
      }));
      const next = new Map(move.map((p) => [p.id, p]));
      shift(next);
      setView(d.cam);
      if (done)
        void send({ rev: d.rev, move }).finally(() =>
          shift((old) => (old === next ? undefined : old)),
        );
      return;
    }
    if (!d.node) {
      setView({ ...d.cam, x: d.cam.x + dx, y: d.cam.y + dy });
      if (done) camera.commitView();
      return;
    }
    const next = d.resize
      ? resizeWindow(d.resize, dx, dy, d.cam.k)
      : {
          id: d.node.id,
          x: Math.round(d.node.x + dx / d.cam.k),
          y: Math.round(d.node.y + dy / d.cam.k),
        };
    setPreview(next);
    setView(d.cam);
    if (!done) return;

    // A gesture commits once, against the revision at pointer-down.
    const edit = "width" in next ? { nodes: [next] } : { move: [next] };
    void send({ rev: d.rev, ...edit }).finally(() =>
      setPreview((current) => (current === next ? undefined : current)),
    );
  }

  return {
    nodes,
    byId,
    preview,
    groupDrag: !!offsets,
    handlers: {
      onPointerDown: down,
      onPointerMove: (e: PointerEvent<SVGSVGElement>) => handle(e, false),
      onPointerUp: (e: PointerEvent<SVGSVGElement>) => handle(e, true),
      onPointerCancel: () => {
        drag.current = null;
        shift(undefined);
        setPreview(undefined);
      },
    },
  };
}
