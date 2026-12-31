import { type ReactNode, useId, useState } from "react";

import {
  type Annotation,
  type Diagram,
  hypothetical,
  type Part,
} from "../../shared/annotations";
import {
  type Box,
  diagramLayout,
  leader,
  place,
} from "../../shared/layout/drawings";
import type { Routes } from "../../shared/layout/routing";
import type { Item } from "../../shared/scene";
import { Drawing } from "../canvas/drawing";
import {
  type Camera,
  halfHeight,
  halfWidth,
  type Point,
  route,
  type Size,
} from "../canvas/geometry";
import { Block, dash, Outline } from "./marks";
import type { Ink } from "./use-annotations";

const mint = "#70f4d4",
  gold = "#ffbf77";
// Keep the requested stroke, even when a dark ink would hide a label.
const labelInk = "color-mix(in srgb, currentColor 45%, white)";
const translate = ({ x, y }: Point) => "translate(" + x + " " + y + ")";
function short(s: string, max: number) {
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}
function wrap(text: string, width: number) {
  const lines: string[] = [];
  let rest = text;
  while (rest.length > width && lines.length < 2) {
    const space = rest.lastIndexOf(" ", width);
    const end = space > width / 2 ? space : width;
    lines.push(rest.slice(0, end));
    rest = rest.slice(end).trimStart();
  }
  return [...lines, short(rest, width)];
}
function Sketch({
  p,
  layout,
  tip,
}: {
  p: Diagram;
  layout: ReturnType<typeof diagramLayout>;
  tip: (color?: string) => string;
}) {
  const { points, width } = layout;
  return (
    <>
      {p.paths.map((e, i) => {
        const a = points.get(e.from)!,
          b = points.get(e.to)!;
        const back = b.y <= a.y || b.y - a.y > 88;
        const x = back ? width - 9 : (a.x + b.x) / 2,
          y = (a.y + b.y) / 2;
        const path = back
          ? "M" +
            (a.x + 60) +
            " " +
            a.y +
            " H" +
            x +
            " V" +
            b.y +
            " H" +
            (b.x + 61)
          : "M" +
            a.x +
            " " +
            (a.y + 20) +
            " C" +
            a.x +
            " " +
            y +
            " " +
            b.x +
            " " +
            y +
            " " +
            b.x +
            " " +
            (b.y - 21);
        return (
          <g key={i} color={e.color}>
            <path
              d={path}
              fill="none"
              stroke="currentColor"
              strokeWidth={p.style?.width ?? 1.6}
              strokeLinecap="round"
              markerStart={e.both ? tip(e.color) : undefined}
              markerEnd={tip(e.color)}
              strokeDasharray={dash(
                p.style,
                p.style?.width ?? 1.6,
                hypothetical(p),
              )}
            />
            {e.label && (
              <text
                x={x}
                y={y + 4}
                textAnchor={back ? "end" : "middle"}
                fontSize="11"
                fill={labelInk}
                stroke="#111d26"
                strokeWidth={4}
                paintOrder="stroke"
              >
                {short(e.label, back ? 10 : 12)}
              </text>
            )}
          </g>
        );
      })}
      {p.blocks.map((b) => {
        const at = points.get(b.id)!;
        const lines = wrap(b.label, 16);
        return (
          <g
            key={b.id}
            data-block={b.id}
            color={b.color}
            transform={translate(at)}
          >
            <g
              fill="currentColor"
              fillOpacity=".12"
              stroke="currentColor"
              strokeOpacity=".87"
            >
              <Block shape={b.shape} />
            </g>
            {lines.slice(0, 2).map((text, i) => (
              <text
                key={i}
                fontSize={12}
                fontWeight={550}
                fill="#fcf6ed"
                textAnchor="middle"
                y={lines.length === 1 ? 4 : i * 14 - 3}
              >
                {i === 1 && lines.length > 2 ? text + "…" : text}
              </text>
            ))}
          </g>
        );
      })}
    </>
  );
}

type LayerProps = {
  routes: Routes;
  play: boolean;
  ink: Ink;
  nodes: Map<string, Item>;
  cam: Camera;
  size: Size;
  highlight?: Set<string>;
  point?: string;
};
type Drag = { part: Part; start: Point; delta: Point; resize: boolean };
export function AnnotationLayer({
  ink,
  nodes,
  cam,
  size,
  play,
  routes,
  highlight,
  point,
}: LayerProps) {
  const key = useId();
  const [drag, setDrag] = useState<Drag>();
  if (!ink.visible.length || !size.width) return null;
  const { k } = cam;
  const accent = (p: Part) => p.color ?? (hypothetical(p) ? gold : mint);
  const marker = (color: string) => key + "-tip-" + color.replace("#", "hex");
  const colors = new Set<string>();
  for (const a of ink.visible)
    for (const p of a.parts) {
      if (p.kind === "diagram" || p.kind === "arrow" || p.kind === "proposal")
        colors.add(accent(p));
      if (p.kind === "diagram")
        for (const e of p.paths) if (e.color) colors.add(e.color);
    }
  const screen = (p: Point) => ({ x: cam.x + p.x * k, y: cam.y + p.y * k });
  const pointer = (id: string, x: number, y: number) => (
    <g
      className="flux-guide-overlay"
      data-action="point"
      data-point={id}
      transform={"translate(" + x + " " + y + ")"}
      pointerEvents="none"
    >
      <circle r="15" fill="#75ffdc" opacity=".17" />
      <path
        d="M-5 5 L2 -15 5 -5 15 -2 Z"
        stroke="#092433"
        strokeLinejoin="round"
        strokeWidth="2"
        fill="#75ffdc"
      />
    </g>
  );
  const anchor = (a: Annotation) => {
    for (const p of a.parts) {
      if (p.kind === "proposal") {
        const n = nodes.get(p.from);
        if (n) return screen(n);
      } else if (p.kind === "arrow" || p.kind === "ring" || p.kind === "note") {
        const n = nodes.get(p.target);
        if (n) return screen(n);
        const r = routes.get(p.target);
        if (r) return screen(r);
      } else if (p.kind === "diagram" || p.kind === "vector") {
        if (p.target) {
          const n = nodes.get(p.target);
          if (n) return screen(n);
          const r = routes.get(p.target);
          if (r) return screen(r);
        }
        return screen({ x: p.x ?? 0, y: p.y ?? 0 });
      }
    }
    return screen(a.parts.length ? { x: 0, y: 0 } : { x: 0, y: 0 });
  };
  function bounds(n: Item) {
    const at = screen(n),
      w = halfWidth(n) * k,
      h = halfHeight(n) * k;
    return { x: at.x - w, y: at.y - h, width: w * 2, height: h * 2 };
  }
  const routeFor = (id: string) => routes.get(id)!;
  const arrowRoute = (p: Extract<Part, { kind: "arrow" | "proposal" }>) =>
    p.kind === "arrow"
      ? routeFor(p.target)
      : route(nodes.get(p.from)!, nodes.get(p.to)!, undefined, p.bend);
  const obstacles = [...nodes.values()].map(bounds);
  const occupied: Box[] = [...obstacles];
  for (const l of ink.view.links.values()) {
    const label = routeFor(l.id).label;
    if (!label) continue;
    const at = screen(label),
      width = label.width * k + 8,
      height = label.height * k + 8;
    occupied.push({ x: at.x - width / 2, y: at.y - height / 2, width, height });
  }
  // Reserve the central part of marked paths before placing any callouts.
  for (const a of ink.visible) {
    for (const p of a.parts) {
      if (p.kind !== "arrow" && p.kind !== "proposal") continue;
      const point = screen(arrowRoute(p));
      occupied.push({
        x: point.x - 85,
        y: point.y - 46,
        width: 170,
        height: 100,
        priority: 3,
      });
    }
  }
  // Paint every leader behind every card, including cards from other groups.
  const leaders: ReactNode[] = [];
  function appearance(p: Part) {
    const inkColor = accent(p);
    const style = p.kind === "vector" ? undefined : p.style;
    return {
      color: inkColor,
      opacity: style?.opacity,
      style: style?.glow
        ? { filter: "drop-shadow(0 0 5px " + inkColor + ")" }
        : undefined,
    };
  }
  function artwork(
    a: Annotation,
    p: Extract<Part, { kind: "note" | "diagram" | "vector" }>,
    tip: (color?: string) => string,
  ) {
    const index = a.parts.indexOf(p);
    const saved = ink.saved.includes(a);
    const selected = ink.panel?.focus === a.id;
    const active = drag?.part === p ? drag : undefined;
    const n = nodes.get(p.target);
    const at = p.target
      ? screen(n ?? routeFor(p.target))
      : screen({ x: 0, y: 0 });
    const note = p.kind === "note";
    const layout = p.kind === "diagram" ? diagramLayout(p) : undefined;
    const art = p.kind === "vector" ? p : layout;
    const lines = note && p.title !== p.text ? wrap(p.text, 28) : [];
    const scale = note ? 1 : (p.scale ?? 1);
    const w = art ? art.width * k * scale : Math.min(228, size.width - 24);
    const h = art ? art.height * k * scale : 36 + lines.length * 17;
    const offset = a.offsets?.find((o) => o.index === index);
    const slot =
      note && !offset
        ? place(
            n ? bounds(n) : { ...at, width: 0, height: 0 },
            { width: w, height: h },
            p.side,
            size,
            occupied,
          )
        : undefined;
    const ox = slot
      ? (slot.x + w / 2 - at.x) / k
      : (offset?.x ?? (note ? 0 : (p.x ?? 0)));
    const oy = slot
      ? (slot.y + h / 2 - at.y) / k
      : (offset?.y ?? (note ? 0 : (p.y ?? 0)));
    const transform = (delta: Point, resizing: boolean) => {
      // Project the dragged corner onto the diagonal. The opposite corner
      // stays in place, including when the map is zoomed.
      const factor = resizing
        ? Math.max(
            1 / Math.max(w, h),
            1 + (w * delta.x + h * delta.y) / (w * w + h * h),
          )
        : 1;
      const pos = {
        x: ox + (resizing ? (w * (factor - 1)) / 2 : delta.x) / k,
        y: oy + (resizing ? (h * (factor - 1)) / 2 : delta.y) / k,
      };
      return {
        pos,
        scale: scale * factor,
        width: w * factor,
        height: h * factor,
      };
    };
    const t = transform(active?.delta ?? { x: 0, y: 0 }, !!active?.resize);
    const cx = at.x + k * t.pos.x,
      cy = at.y + k * t.pos.y;
    const width = t.width,
      height = t.height;
    const x = cx - width / 2,
      y = cy - height / 2;
    occupied.push({ x, y, width, height, priority: 6 });
    if (note) {
      const dx = cx - at.x,
        dy = cy - at.y;
      const dist = n
        ? Math.min(
            1,
            (halfWidth(n) * k) / Math.max(1, Math.abs(dx)),
            (halfHeight(n) * k) / Math.max(1, Math.abs(dy)),
          )
        : 0;
      const from = { x: at.x + dx * dist, y: at.y + dy * dist };
      leaders.push(
        <g
          key={a.id + ":" + index}
          data-temporary={!saved || undefined}
          pointerEvents="none"
          {...appearance(p)}
        >
          <path
            d={leader(from, { x: cx, y: cy }, obstacles)}
            fill="none"
            stroke="currentColor"
            strokeWidth={p.style?.width ?? 1.6}
            strokeDasharray={dash(p.style, p.style?.width ?? 1.6)}
          />
          <circle cx={from.x} cy={from.y} r="3" fill="currentColor" />
        </g>,
      );
    }
    return (
      <g
        transform={translate({ x, y })}
        data-card={p.kind}
        style={{ cursor: active ? "grabbing" : "grab" }}
        onPointerDown={(e) => {
          e.stopPropagation();
          if (e.button !== 0) return;
          ink.manual();
          e.currentTarget.setPointerCapture(e.pointerId);
          setDrag({
            part: p,
            start: { x: e.clientX, y: e.clientY },
            delta: { x: 0, y: 0 },
            resize: (e.target as Element).hasAttribute("data-resize"),
          });
        }}
        onPointerMove={(e) => {
          if (active && e.currentTarget.hasPointerCapture(e.pointerId))
            setDrag({
              ...active,
              delta: {
                x: e.clientX - active.start.x,
                y: e.clientY - active.start.y,
              },
            });
        }}
        onPointerCancel={() => setDrag(undefined)}
        onPointerUp={(e) => {
          if (!active) return;
          e.stopPropagation();
          setDrag(undefined);
          const delta = {
            x: e.clientX - active.start.x,
            y: e.clientY - active.start.y,
          };
          if (Math.hypot(delta.x, delta.y) <= 3) return ink.select(a.id);
          const next = transform(delta, active.resize);
          ink.move(a, index, next.pos, next.scale);
        }}
      >
        {note ? (
          <g>
            <title>
              {p.title +
                "\n" +
                p.text +
                (p.source
                  ? "\n" +
                    (p.source.startsWith("memory:")
                      ? "Map memory"
                      : ink.view.nodes.get(p.source)?.title) +
                    " · “" +
                    p.quote +
                    "”"
                  : "")}
            </title>
            <rect
              width={width}
              height={height}
              rx={8}
              fill="#101c2a"
              stroke="currentColor"
              strokeOpacity=".35"
            />
            <path
              d={`M3 9 V${height - 9}`}
              stroke="currentColor"
              strokeWidth="3"
              strokeLinecap="round"
            />
            <text x="13" y="22" fontWeight={650} fontSize={14} fill="#f3fffd">
              {short(p.title, Math.floor((width - 20) / 8))}
            </text>
            {lines.map((l, i) => (
              <text key={i} x="13" y={40 + 17 * i} fontSize={13} fill="#dfefec">
                {l}
              </text>
            ))}
          </g>
        ) : (
          <g transform={`scale(${k * t.scale})`}>
            {p.kind === "vector" ? (
              <g transform={translate({ x: p.width / 2, y: p.height / 2 })}>
                <Drawing node={p} play={play} interactive />
              </g>
            ) : (
              layout && <Sketch p={p} layout={layout} tip={tip} />
            )}
          </g>
        )}
        {selected && (
          <g data-decoration="">
            <rect
              x={-3}
              y={-3}
              width={width + 6}
              height={height + 6}
              fill="none"
              stroke="#88efdd"
              strokeDasharray="4 4"
              rx={6}
              pointerEvents="none"
            />
            {art && (
              <rect
                data-resize=""
                x={width - 5}
                y={height - 5}
                width="14"
                height="14"
                rx={4}
                fill="#88efdd"
                stroke="#112638"
                strokeWidth={2}
                style={{ cursor: "nwse-resize" }}
              />
            )}
          </g>
        )}
        {point === a.id &&
          index ===
            a.parts.findIndex(
              (part) =>
                part.kind === "note" ||
                part.kind === "diagram" ||
                part.kind === "vector",
            ) &&
          pointer(a.id, width - 4, -4)}
      </g>
    );
  }
  function render(a: Annotation, p: Part): ReactNode {
    const idea = hypothetical(p);
    const tip = (color?: string) => "url(#" + marker(color ?? accent(p)) + ")";
    if (p.kind === "diagram" || p.kind === "note" || p.kind === "vector")
      return artwork(a, p, tip);
    if (p.kind === "ring") {
      const n = nodes.get(p.target)!;
      return (
        <Outline
          p={p}
          at={screen(n)}
          w={halfWidth(n) * k + 9}
          h={halfHeight(n) * k + 7}
        />
      );
    }
    const edge = arrowRoute(p);
    const weight = (p.style?.width ?? 3) / k;
    const pattern = dash(p.style, weight, idea);
    const label = short(p.label, 36);
    const w = label.length * 7.7 + 20;
    return (
      <>
        <g
          transform={translate(cam) + " scale(" + k + ")"}
          fill="none"
          stroke="currentColor"
        >
          <path d={edge.path} strokeWidth={14 / k} strokeOpacity=".1" />
          <path
            d={edge.path}
            className={pattern ? undefined : "flux-ink-line"}
            pathLength={pattern ? undefined : 1}
            strokeLinecap="round"
            strokeDasharray={pattern}
            strokeWidth={weight}
            markerStart={p.kind === "proposal" && p.both ? tip() : undefined}
            markerEnd={tip()}
          />
        </g>
        {label && (
          <g transform={translate(screen(edge))}>
            <rect
              x={-w / 2}
              y="7"
              width={w}
              height="24"
              rx={10}
              fill={p.color ? "#101c2a" : idea ? "#342821" : "#10282c"}
              stroke="currentColor"
              strokeOpacity=".48"
            />
            <text
              y={23}
              fontSize="12"
              fontWeight={550}
              textAnchor="middle"
              fill={labelInk}
            >
              {label}
            </text>
          </g>
        )}
      </>
    );
  }
  const drawings = ink.visible.map((a) => (
    <g
      key={a.id}
      data-drawing={a.id}
      data-changes={highlight?.has(a.id) || undefined}
      data-selected={ink.panel?.focus === a.id || undefined}
      data-temporary={ink.temporary.includes(a) || undefined}
      style={{ cursor: "pointer" }}
      onPointerDown={(e) => e.stopPropagation()}
      onPointerUp={() => ink.select(a.id)}
    >
      {a.parts.map((p, j) => (
        <g key={j} data-mark={p.kind} data-part={j} {...appearance(p)}>
          {render(a, p)}
        </g>
      ))}
      {point === a.id &&
        !a.parts.some(
          (part) =>
            part.kind === "note" ||
            part.kind === "diagram" ||
            part.kind === "vector",
        ) &&
        (() => {
          const at = anchor(a);
          return pointer(a.id, at.x, at.y);
        })()}
    </g>
  ));
  return (
    <g className="flux-annotations">
      <defs>
        {[...colors].map((c) => (
          <marker
            key={c}
            id={marker(c)}
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
            refX="5"
            refY="3"
            viewBox="0 0 6 6"
          >
            <path d="M0 0 6 3 0 6 1.5 3Z" fill={c} />
          </marker>
        ))}
      </defs>
      {leaders}
      {drawings}
    </g>
  );
}
