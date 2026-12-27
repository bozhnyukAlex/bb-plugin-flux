import { type ReactNode, useId, useState } from "react";

import {
  type Annotation,
  type Diagram,
  hypothetical,
  type Part,
} from "../../shared/annotations";
import type { Item } from "../../shared/scene";
import {
  type Camera,
  halfHeight,
  halfWidth,
  type Point,
  route,
  type Size,
} from "../canvas/geometry";
import { type Box, diagramLayout, leader, place } from "./layout";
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
  tip: string;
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
          <g key={i}>
            <path
              d={path}
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              markerEnd={tip}
              strokeDasharray={hypothetical(p) ? "4 3" : undefined}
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
          <g key={b.id} data-block={b.id} transform={translate(at)}>
            <rect
              x={-60}
              y={-20}
              width="120"
              height="40"
              rx="10"
              fill="currentColor"
              fillOpacity=".09"
              stroke="currentColor"
              strokeOpacity=".7"
            />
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
  ink: Ink;
  nodes: Map<string, Item>;
  cam: Camera;
  size: Size;
};
type Drag = { part: Part; start: Point; delta: Point };
export function AnnotationLayer({ ink, nodes, cam, size }: LayerProps) {
  const key = useId();
  const [drag, setDrag] = useState<Drag>();
  if (!ink.visible.length || !size.width) return null;
  const { k } = cam;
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
      const link = p.kind === "arrow" ? ink.view.links.get(p.target)! : p;
      const point = screen(
        route(
          nodes.get(link.from)!,
          nodes.get(link.to)!,
          p.kind === "arrow" ? ink.view.links.get(p.target) : undefined,
        ),
      );
      occupied.push({
        x: point.x - 85,
        y: point.y - 46,
        width: 170,
        height: 100,
        priority: 3,
      });
    }
  }
  function card(
    a: Annotation,
    p: Extract<Part, { kind: "note" | "diagram" }>,
    tip: string,
    index: number,
  ) {
    const n = nodes.get(p.target);
    const at = p.target
      ? screen(n ?? routeFor(p.target))
      : { x: size.width / 2, y: size.height / 2 };
    const anchor = n ? bounds(n) : { ...at, width: 0, height: 0 };
    const compact = !!p.target && k < 0.19;
    const layout = p.kind === "diagram" ? diagramLayout(p) : undefined;
    const lines =
      p.kind === "note" && p.title !== p.text ? wrap(p.text, 28) : [];
    const width = compact
      ? 32
      : Math.max(
          120,
          Math.min(
            size.width - 24,
            layout ? Math.max(226, layout.width + 16) : 228,
          ),
        );
    const scale = layout
      ? Math.max(
          0.1,
          Math.min(
            1,
            (width - 16) / layout.width,
            (size.height - 196) / layout.height,
          ),
        )
      : 1;
    const height = compact
      ? 32
      : layout
        ? 66 + scale * layout.height
        : 66 + lines.length * 17 + (p.kind === "note" && p.source ? 26 : 0);
    const slot =
      p.target || occupied.length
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

    return (
      <>
        {p.target && (
          <g pointerEvents="none">
            <path
              d={leader(from, { x: cx, y: cy }, obstacles)}
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeDasharray={idea ? "5 4" : undefined}
            />
            <circle cx={from.x} cy={from.y} r="3" fill="currentColor" />
          </g>
        )}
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
              fill={idea ? "#2c221d" : "#10282c"}
              stroke="currentColor"
              strokeWidth="1.3"
              strokeDasharray={idea ? "6 4" : undefined}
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
        </g>
      </>
    );
  }
  function render(a: Annotation, p: Part, i: number): ReactNode {
    const idea = hypothetical(p);
    const tip = "url(#" + key + Number(idea) + ")";
    if (p.kind === "diagram" || p.kind === "note") return card(a, p, tip, i);
    if (p.kind === "ring") {
      const n = nodes.get(p.target)!;
      const w = halfWidth(n) * k + 9,
        h = halfHeight(n) * k + 7;
      return (
        <g
          transform={translate(screen(n)) + " rotate(-4)"}
          fill="none"
          stroke="currentColor"
        >
          <ellipse rx={w} ry={h} strokeWidth={14} strokeOpacity={0} />
          <ellipse
            rx={w}
            ry={h}
            className="flux-ink-line"
            pathLength="1"
            strokeWidth="2.6"
          />
          <ellipse
            rx={w + 3}
            ry={h - 2}
            transform="rotate(6)"
            className="flux-ink-line"
            pathLength="1"
            opacity=".52"
            strokeWidth="1"
          />
        </g>
      );
    }
    const edge =
      p.kind === "arrow"
        ? routeFor(p.target)
        : route(nodes.get(p.from)!, nodes.get(p.to)!);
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
            className={idea ? undefined : "flux-ink-line"}
            pathLength={idea ? undefined : 1}
            strokeDasharray={idea ? 6 / k + " " + 4 / k : undefined}
            strokeWidth={3 / k}
            markerEnd={tip}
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
              fill={idea ? "#342821" : "#10282c"}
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
  return (
    <g className="flux-annotations">
      <defs>
        {[mint, gold].map((c, i) => (
          <marker
            key={c}
            id={key + i}
            markerWidth="6"
            markerHeight="6"
            orient="auto"
            refX="5"
            refY="3"
            viewBox="0 0 6 6"
          >
            <path d="M0 0 6 3 0 6 1.5 3Z" fill={c} />
          </marker>
        ))}
      </defs>
      {ink.visible.map((a, i) => (
        <g
          key={a.id}
          data-drawing={a.id}
          data-draft={ink.drafts.includes(a) || undefined}
          style={{ cursor: "pointer" }}
          onPointerDown={(e) => e.stopPropagation()}
          onPointerUp={() => ink.select(a.id)}
        >
          {a.parts.map((p, j) => (
            <g key={j} data-mark={p.kind} color={hypothetical(p) ? gold : mint}>
              {render(a, p, i)}
            </g>
          ))}
        </g>
      ))}
    </g>
  );
}
