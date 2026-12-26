import {
  type PointerEvent,
  type RefObject,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

import {
  browserBounds,
  type BrowserNode,
  type Patch,
  type Scene,
} from "../../shared/scene";
import { BrowserWindow } from "../browser/browser-window";
import { Button } from "../components/ui/button";
import { Icon, type IconName } from "../components/ui/icon";
import { type Camera, fit, type Point, zoom } from "./geometry";
import { InsideBadge, Tile } from "./nodes/tile";
import { Wire } from "./wire";

export function Tool({
  icon,
  title,
  action,
  pressed,
  disabled,
}: {
  icon: IconName;
  title: string;
  action: () => void;
  pressed?: boolean;
  disabled?: boolean;
}) {
  return (
    <span title={title}>
      <Button
        aria-label={title}
        aria-pressed={pressed}
        disabled={disabled}
        size="icon"
        variant="ghost"
        onClick={action}
      >
        <Icon name={icon} />
      </Button>
    </span>
  );
}

type Drag = {
  pointer: number;
  badge: boolean;
  start: Point;
  cam: Camera;
  node?: Point & { id: string };
  resize?: BrowserNode;
  rev: number;
};
export type Level = {
  id?: string;
  back?: Level;
  view?: Camera | null;
  origin?: Point;
  direction?: "in" | "out";
  changedAt?: number;
};
type Props = {
  fitRequest: number;
  covered: boolean;
  threadId: string;
  visibleTab: boolean;
  s: Scene;
  level: Level;
  navigate: (to: Level) => void;
  svg: RefObject<SVGSVGElement | null>;
  play: boolean;
  selected?: string;
  select: (id?: string) => void;
  send: (p: Patch) => Promise<void>;
};

const offset = (el: SVGSVGElement, p: { clientX: number; clientY: number }) => {
  const r = el.getBoundingClientRect();
  return { x: p.clientX - r.left, y: p.clientY - r.top };
};
export function MapView({
  fitRequest,
  covered,
  threadId,
  visibleTab,
  s,
  level,
  navigate,
  svg,
  play,
  selected,
  select,
  send,
}: Props) {
  const grid = useId(),
    glow = useId();
  const [size, resize] = useState({ width: 1, height: 1 });
  const [view, setView] = useState<Camera | null>(level.view ?? null);
  const [lastFit, setLastFit] = useState(fitRequest);
  if (fitRequest !== lastFit) {
    setLastFit(fitRequest);
    setView(null);
  }
  const [transition] = useState(play ? level.direction : undefined);
  const [preview, setPreview] = useState<Drag["node"] | BrowserNode>();
  const drag = useRef<Drag | null>(null);
  const gesture = useRef<{ at: number; view: Camera | null } | null>(null);
  const settling = useRef(level.changedAt);
  const counts = new Map<string, number>();
  for (const n of s.nodes)
    if (n.parent) counts.set(n.parent, (counts.get(n.parent) ?? 0) + 1);
  const visible = s.nodes.filter((n) => n.parent === level.id);
  const usable = {
    width: size.width,
    height: Math.max(1, size.height - 46),
  };
  const fitted = fit(visible, usable);
  const cam = view ?? fitted;
  const nodes = preview
    ? visible.map((n) => (n.id === preview.id ? { ...n, ...preview } : n))
    : visible;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  function enter(id: string, previous: Camera | null) {
    const n = byId.get(id);
    if (!n || !counts.has(id)) return;
    const origin = { x: cam.x + n.x * cam.k, y: cam.y + n.y * cam.k };
    navigate({
      id,
      back: { id: level.id, back: level.back, view: previous },
      origin,
    });
  }
  function magnify(factor: number, p: Point, target?: string) {
    const now = performance.now();
    const next = zoom(cam, p, factor, fitted.k);
    if (!gesture.current || now - gesture.current.at > 320)
      gesture.current = { at: now, view };
    gesture.current.at = now;
    if (factor < 1 && level.back && next.k <= fitted.k * 0.8) {
      navigate(level.back);
      return;
    }
    const threshold = Math.min(
      3,
      Math.max(fitted.k * 1.85, Math.min(size.width, size.height) / 480),
    );
    if (factor > 1 && target && counts.has(target) && next.k >= threshold) {
      enter(target, gesture.current.view);
      return;
    }
    setView(next);
  }
  useEffect(() => {
    const el = svg.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (width > 0 && height > 0) resize({ width, height });
    });
    observer.observe(el);
    const fullscreen = () => setView(null);
    document.addEventListener("fullscreenchange", fullscreen);
    return () => {
      observer.disconnect();
      document.removeEventListener("fullscreenchange", fullscreen);
    };
  }, [svg]);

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
      const target = (event.target as Element)
        .closest("[data-node]")
        ?.getAttribute("data-node");
      magnify(factor, p, target ?? undefined);
    }
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  });

  function down(e: PointerEvent<SVGSVGElement>) {
    if (drag.current || e.button !== 0) return;
    const tile = (e.target as Element).closest("[data-node]");
    const key = tile?.getAttribute("data-node");
    const node = key ? byId.get(key) : undefined;
    if ((e.target as Element).closest("button,canvas")) {
      if (node) select(node.id);
      return;
    }
    e.preventDefault();
    e.currentTarget
      .closest<HTMLElement>(".flux-root")
      ?.focus({ preventScroll: true });
    drag.current = {
      pointer: e.pointerId,
      badge: !!(e.target as Element).closest("[data-inside]"),
      start: offset(e.currentTarget, e),
      cam,
      rev: s.rev,
      node: node ? { id: node.id, x: node.x, y: node.y } : undefined,
      resize:
        node?.kind === "browser" &&
        (e.target as Element).closest("[data-resize]")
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
      setPreview(undefined);
      if (done) {
        if (d.badge && d.node) enter(d.node.id, view);
        else select(d.node?.id === selected ? undefined : d.node?.id);
      }
      return;
    }
    if (!d.node) {
      setView({ ...d.cam, x: d.cam.x + dx, y: d.cam.y + dy });
      return;
    }
    if (d.resize) {
      const n = d.resize;
      const { minWidth, maxWidth, minHeight, maxHeight } = browserBounds;
      const width = Math.min(
        maxWidth,
        Math.max(minWidth, n.width + Math.round(dx / d.cam.k)),
      );
      const height = Math.min(
        maxHeight,
        Math.max(minHeight, n.height + Math.round(dy / d.cam.k)),
      );
      const next = {
        ...n,
        width,
        height,
        x: n.x + (width - n.width) / 2,
        y: n.y + (height - n.height) / 2,
      };
      setPreview(next);
      setView(d.cam);
      if (done)
        void send({ rev: d.rev, nodes: [next] }).finally(() =>
          setPreview((current) => (current === next ? undefined : current)),
        );
      return;
    }
    const moved = {
      id: d.node.id,
      x: Math.round(d.node.x + dx / d.cam.k),
      y: Math.round(d.node.y + dy / d.cam.k),
    };
    setPreview(moved);
    setView(d.cam);
    if (done)
      void send({ rev: d.rev, move: [moved] }).finally(() =>
        setPreview((current) => (current === moved ? undefined : current)),
      );
  }
  function step(k: number) {
    const focus = selected ? byId.get(selected) : undefined;
    const at = focus
      ? { x: cam.x + focus.x * cam.k, y: cam.y + focus.y * cam.k }
      : { x: size.width / 2, y: size.height / 2 };
    magnify(k, at, focus?.id);
  }
  const pitch = 28 * cam.k * Math.max(1, Math.ceil(0.5 / cam.k));
  return (
    <div className="flux-canvas" inert={covered}>
      <svg
        ref={svg}
        className="flux-map"
        data-level={level.id ?? ""}
        data-direction={transition}
        data-animate={play && !preview}
        aria-label="Interactive map"
        width="100%"
        height="100%"
        onPointerDown={down}
        onPointerMove={(e) => handle(e, false)}
        onPointerUp={(e) => handle(e, true)}
        onPointerCancel={() => {
          drag.current = null;
          setPreview(undefined);
        }}
        fontFamily="system-ui, sans-serif"
      >
        <defs>
          <pattern
            id={grid}
            width={pitch}
            height={pitch}
            patternUnits="userSpaceOnUse"
            x={cam.x}
            y={cam.y}
          >
            <circle r=".95" cx="1" cy="1" fill="#627f9d" opacity=".36" />
          </pattern>
          <radialGradient id={glow} cx="50%" cy="45%" r="66%">
            <stop stopColor="#122234" />
            <stop offset="1" stopColor="#090c13" />
          </radialGradient>
        </defs>
        <rect width="100%" height="100%" fill={"url(#" + glow + ")"} />
        <rect width="100%" height="100%" fill={"url(#" + grid + ")"} />
        <g
          className="flux-world"
          style={{
            transformOrigin: level.origin
              ? `${level.origin.x}px ${level.origin.y}px`
              : "center",
          }}
        >
          <g
            transform={
              "translate(" + cam.x + " " + cam.y + ") scale(" + cam.k + ")"
            }
          >
            {s.links.map((l) => {
              const a = byId.get(l.from),
                b = byId.get(l.to);
              if (!a || !b) return null;
              return (
                <g
                  data-link={l.id}
                  key={l.id}
                  opacity={
                    !selected || a.id === selected || b.id === selected
                      ? 1
                      : 0.18
                  }
                >
                  <Wire a={a} b={b} link={l} play={play} />
                </g>
              );
            })}
            {nodes.map((n) => (
              <g
                key={n.id}
                data-node={n.id}
                role={n.kind === "browser" ? "group" : "button"}
                aria-label={n.title}
                aria-pressed={
                  n.kind === "browser" ? undefined : selected === n.id
                }
                tabIndex={0}
                transform={"translate(" + n.x + " " + n.y + ")"}
                onClick={(e) => {
                  if (e.detail === 0) select(n.id);
                }}
                onDoubleClick={(e) => {
                  if (!(e.target as Element).closest("button,canvas"))
                    enter(n.id, view);
                }}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return;
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    if (e.key === "Enter" && counts.has(n.id))
                      enter(n.id, view);
                    else select(n.id);
                  }
                }}
              >
                <Tile item={n} active={selected === n.id} play={play} />
                {n.kind === "browser" && visibleTab && (
                  <BrowserWindow
                    key={n.url}
                    node={n}
                    threadId={threadId}
                    active={selected === n.id}
                    resize={preview?.id === n.id && "width" in preview}
                    focus={() => setView(fit([n], usable))}
                    close={
                      counts.has(n.id)
                        ? undefined
                        : () => void send({ rev: s.rev, drop: [n.id] })
                    }
                  />
                )}
                {counts.has(n.id) && (
                  <InsideBadge item={n} count={counts.get(n.id)!} />
                )}
              </g>
            ))}
          </g>
        </g>
      </svg>
      <div className="flux-zoom">
        <Tool icon="Minus" title="Zoom out" action={() => step(0.8)} />
        <span>{Math.round(cam.k * 100)}%</span>
        <Tool icon="Plus" title="Zoom in" action={() => step(1.25)} />
        <Tool icon="Scan" title="Fit all" action={() => setView(null)} />
      </div>
    </div>
  );
}

export async function renderFrame(svg: SVGSVGElement) {
  const clone = svg.cloneNode(true) as SVGSVGElement;
  // Serialized SVGs restart their clocks. Bake each layer's local transform
  // and paint into this copy while the live map keeps running.
  const effects = "[data-layer] :is(animate,animateMotion,animateTransform)";
  const originals = svg.querySelectorAll(effects);
  clone.querySelectorAll(effects).forEach((effect, i) => {
    const source = originals[i].parentNode as SVGGElement;
    const target = effect.parentElement!;
    const attribute = effect.getAttribute("attributeName");
    if (attribute === "opacity" || attribute === "stroke-dashoffset") {
      target.setAttribute(
        attribute,
        getComputedStyle(source).getPropertyValue(attribute),
      );
    } else {
      const parent = (source.parentNode as SVGGElement).getCTM()!;
      // At zero scale the entire subtree is collapsed and the parent has no inverse.
      if (parent.a * parent.d !== parent.b * parent.c) {
        const { a, b, c, d, e, f } = parent
          .inverse()
          .multiply(source.getCTM()!);
        target.setAttribute(
          "transform",
          `matrix(${a} ${b} ${c} ${d} ${e} ${f})`,
        );
      }
    }
    effect.remove();
  });
  // Keep the frame on the map, never include the signed-in page in agent snapshots.
  clone.querySelectorAll("foreignObject").forEach((el) => el.remove());
  const { width, height } = svg.getBoundingClientRect();
  const scale = Math.min(2, 1440 / width, 1440 / height);
  clone.setAttribute("width", String(width));
  clone.setAttribute("height", String(height));
  clone
    .querySelectorAll("[data-link] animateMotion")
    .forEach((m) => m.parentElement?.remove());
  const xml = new XMLSerializer().serializeToString(clone);
  const img = new Image();
  img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(xml);
  await img.decode();
  const canvas = document.createElement("canvas");
  canvas.width = width * scale;
  canvas.height = height * scale;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw Error("Could not capture the map.");
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/png").split(",")[1];
}
