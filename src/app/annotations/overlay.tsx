import { type ReactNode, useId, useState } from "react";

import {
  type Annotation,
  type Diagram,
  hypothetical,
  type Part,
} from "../../shared/annotations";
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
import { type Box, diagramLayout, leader, place } from "./layout";
import { Block, dash, Outline } from "./marks";
import type { Ink } from "./use-annotations";

const mint = "#70f4d4",
  gold = "#ffbf77";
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
                fill="currentColor"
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
  play: boolean;
  ink: Ink;
  nodes: Map<string, Item>;
  cam: Camera;
  size: Size;
};
type Drag = { part: Part; start: Point; delta: Point };
export function AnnotationLayer({ ink, nodes, cam, size, play }: LayerProps) {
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
  function bounds(n: Item) {
    const at = screen(n),
      w = halfWidth(n) * k,
      h = halfHeight(n) * k;
    return { x: at.x - w, y: at.y - h, width: w * 2, height: h * 2 };
  }
  const routeFor = (id: string) => {
    const l = ink.view.links.get(id)!;
    return route(nodes.get(l.from)!, nodes.get(l.to)!, l);
  };
  const arrowRoute = (p: Extract<Part, { kind: "arrow" | "proposal" }>) =>
    p.kind === "arrow"
      ? routeFor(p.target)
      : route(nodes.get(p.from)!, nodes.get(p.to)!, undefined, p.bend);
  const obstacles = [...nodes.values()].map(bounds);
  const occupied: Box[] = [...obstacles];
  for (const l of ink.view.links.values()) {
    if (!l.label) continue;
    const at = screen(routeFor(l.id));
    occupied.push({ x: at.x - 44, y: at.y - 10, width: 88, height: 20 });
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
  // Paint every leader behind every card, including cards from other drafts.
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
  function card(
    a: Annotation,
    p: Extract<Part, { kind: "note" | "diagram" | "vector" }>,
    tip: (color?: string) => string,
    index: number,
  ) {
    const n = nodes.get(p.target);
    const at = p.target
      ? screen(n ?? routeFor(p.target))
      : { x: size.width / 2, y: size.height / 2 };
    const anchor = n ? bounds(n) : { ...at, width: 0, height: 0 };
    const overlay = p.kind === "vector" && p.side === "overlay";
    const compact = !overlay && !!p.target && k < 0.19;
    const layout = p.kind === "diagram" ? diagramLayout(p) : undefined;
    const lines =
      p.kind === "note" && p.title !== p.text ? wrap(p.text, 28) : [];
    const art = p.kind === "vector" ? p : layout;
    const header = overlay ? 0 : 66;
    const scale = art
      ? Math.max(
          0.01,
          Math.min(
            overlay && n
              ? Math.min(
                  (anchor.width + 24) / art.width,
                  (anchor.height + 24) / art.height,
                )
              : 1,
            (size.width - 42) / art.width,
            (size.height - header - 120) / art.height,
          ),
        )
      : 1;
    const width = compact
      ? 32
      : overlay && art
        ? art.width * scale
        : Math.max(
            120,
            Math.min(
              size.width - 24,
              art ? Math.max(226, art.width * scale + 16) : 228,
            ),
          );
    const height = compact
      ? 32
      : art
        ? header + scale * art.height
        : 66 + lines.length * 17 + (p.kind === "note" && p.source ? 26 : 0);
    const slot =
      p.side !== "overlay" && (p.target || occupied.length)
        ? place(anchor, { width, height }, p.side, size, occupied)
        : { x: at.x - width / 2, y: at.y - height / 2, width, height };
    const offset = a.offsets?.find((o) => o.index === a.parts.indexOf(p));
    const delta = drag?.part === p ? drag.delta : { x: 0, y: 0 };
    const left = offset ? at.x + offset.x * k - width / 2 : slot.x;
    const top = offset ? at.y + offset.y * k - height / 2 : slot.y;
    const x = left + delta.x,
      y = top + delta.y;
    occupied.push({ x, y, width, height, priority: 6 });
    const cx = x + width / 2,
      cy = y + height / 2;
    const dx = cx - at.x,
      dy = cy - at.y;
    const t = Math.min(
      1,
      anchor.width / 2 / Math.max(1, Math.abs(dx)),
      anchor.height / 2 / Math.max(1, Math.abs(dy)),
    );
    const from = { x: at.x + t * dx, y: at.y + t * dy };
    const idea = hypothetical(p);
    const style = p.kind === "vector" ? undefined : p.style;
    const illustration = p.kind === "vector" && (
      <g
        transform={`translate(${width / 2} ${(overlay ? 0 : 54) + (p.height * scale) / 2}) scale(${scale})`}
      >
        <Drawing node={p} play={play} interactive={overlay} />
      </g>
    );
    if (p.target && !overlay)
      leaders.push(
        <g
          key={a.id + ":" + a.parts.indexOf(p)}
          data-draft={ink.drafts.includes(a) || undefined}
          pointerEvents="none"
          {...appearance(p)}
        >
          <path
            d={leader(from, { x: cx, y: cy }, obstacles)}
            fill="none"
            stroke="currentColor"
            strokeWidth={style?.width ?? 1.6}
            strokeDasharray={dash(style, style?.width ?? 1.6, idea)}
          />
          <circle cx={from.x} cy={from.y} r="3" fill="currentColor" />
        </g>,
      );
    return (
      <g
        transform={translate({ x, y })}
        data-card={p.kind}
        style={{
          cursor: ink.saved.includes(a)
            ? "pointer"
            : drag
              ? "grabbing"
              : "grab",
        }}
        onPointerDown={(e) => {
          e.stopPropagation();
          if (ink.busy || e.button !== 0 || ink.saved.includes(a)) return;
          ink.manual();
          e.currentTarget.setPointerCapture(e.pointerId);
          setDrag({
            part: p,
            start: { x: e.clientX, y: e.clientY },
            delta: { x: 0, y: 0 },
          });
        }}
        onPointerMove={(e) => {
          if (
            drag?.part !== p ||
            !e.currentTarget.hasPointerCapture(e.pointerId)
          )
            return;
          e.stopPropagation();
          setDrag({
            ...drag,
            delta: {
              x: e.clientX - drag.start.x,
              y: e.clientY - drag.start.y,
            },
          });
        }}
        onPointerCancel={() => setDrag(undefined)}
        onPointerUp={(e) => {
          if (drag?.part !== p) return;
          e.stopPropagation();
          setDrag(undefined);
          const dx = e.clientX - drag.start.x,
            dy = e.clientY - drag.start.y;
          if (Math.hypot(dx, dy) > 3)
            ink.move(a, a.parts.indexOf(p), {
              x: (left + width / 2 + dx - at.x) / k,
              y: (top + height / 2 + dy - at.y) / k,
            });
          else ink.select(a.id);
        }}
      >
        {overlay ? (
          <g className="flux-ink-card">
            {illustration}
            {idea && (
              <text
                x={width / 2}
                y="-5"
                textAnchor="middle"
                fill="currentColor"
                fontWeight="bold"
                fontSize="11"
                stroke="#101822"
                strokeWidth="4"
                paintOrder="stroke"
              >
                HYPOTHESIS
              </text>
            )}
          </g>
        ) : (
          <g className="flux-ink-card">
            <rect
              y="5"
              width={width}
              height={height}
              rx="15"
              fill="#040912"
              opacity=".58"
            />
            <rect
              width={width}
              height={height}
              rx="14"
              fill={p.color ? "#101c2a" : idea ? "#2c221d" : "#10282c"}
              stroke="currentColor"
              strokeWidth={style?.width ?? 1.3}
              strokeDasharray={dash(style, style?.width ?? 1.3, idea)}
              strokeLinecap="round"
            />
            {compact ? (
              <text
                x="16"
                y="21"
                fontSize="13"
                fill="currentColor"
                textAnchor="middle"
              >
                {index + 1}
              </text>
            ) : (
              <>
                <text
                  x="14"
                  y="21"
                  fill="currentColor"
                  fontSize="10"
                  fontWeight="650"
                  letterSpacing="1.15"
                >
                  {idea
                    ? "HYPOTHESIS"
                    : p.kind === "note" && p.source
                      ? "FROM MAP"
                      : "EXPLANATION"}
                </text>
                {!ink.saved.includes(a) && (
                  <path
                    d={"M" + (width - 28) + " 15h13m-13 5h13"}
                    stroke="currentColor"
                    opacity=".6"
                    strokeWidth={1.6}
                  />
                )}
                <text
                  x="14"
                  y="44"
                  fontWeight={670}
                  fontSize="15"
                  fill="#f3fffd"
                >
                  {short(p.title, Math.floor((width - 28) / 9))}
                </text>
                {p.kind === "note" && (
                  <>
                    {lines.map((l, i) => (
                      <text
                        x="14"
                        y={65 + 17 * i}
                        fontSize="13"
                        key={i}
                        fill="#dfefec"
                      >
                        {l}
                      </text>
                    ))}
                    {p.source && (
                      <g transform={"translate(12 " + (height - 33) + ")"}>
                        <rect
                          width={width - 24}
                          height={23}
                          rx={7}
                          fill="#0c1a21"
                          stroke="#295052"
                        />
                        <text x="9" y="16" fontSize="11.5" fill="currentColor">
                          Source ·{" "}
                          {short(ink.view.nodes.get(p.source)!.title, 18)} ↗
                        </text>
                      </g>
                    )}
                  </>
                )}
                {illustration}
                {p.kind === "diagram" && layout && (
                  <g
                    transform={
                      "translate(" +
                      (width - layout.width * scale) / 2 +
                      " 54) scale(" +
                      scale +
                      ")"
                    }
                  >
                    <Sketch p={p} layout={layout} tip={tip} />
                  </g>
                )}
              </>
            )}
          </g>
        )}
      </g>
    );
  }
  function render(a: Annotation, p: Part, i: number): ReactNode {
    const idea = hypothetical(p);
    const tip = (color?: string) => "url(#" + marker(color ?? accent(p)) + ")";
    if (p.kind === "diagram" || p.kind === "note" || p.kind === "vector")
      return card(a, p, tip, i);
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
    const label = short((idea ? "Hypothesis · " : "") + p.label, 36);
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
              fill="currentColor"
            >
              {label}
            </text>
          </g>
        )}
      </>
    );
  }
  const drawings = ink.visible.map((a, i) => (
    <g
      key={a.id}
      data-drawing={a.id}
      data-draft={ink.drafts.includes(a) || undefined}
      style={{ cursor: "pointer" }}
      onPointerDown={(e) => e.stopPropagation()}
      onPointerUp={() => ink.select(a.id)}
    >
      {a.parts.map((p, j) => (
        <g key={j} data-mark={p.kind} data-part={j} {...appearance(p)}>
          {render(a, p, i)}
        </g>
      ))}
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
