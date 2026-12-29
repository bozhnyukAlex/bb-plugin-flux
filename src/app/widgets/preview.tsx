import { useState } from "react";

import { display } from "../../shared/presentation";
import type { WidgetNode } from "../../shared/scene";
import type { Values } from "../../shared/widget";
import { shorten } from "../canvas/labels";
import { ink } from "../canvas/palette";
import { FieldIcon, WidgetPanel } from "./widget";

// The grid is a list of buttons. A small illustration of the main control
// keeps its state legible without nesting any focusable elements inside it.
export function WidgetThumbnail({ node }: { node: WidgetNode }) {
  const [first, second] = node.rows[0];
  const value =
    "bind" in first ? display(node.initial, first.bind) : first.label;
  const panel = "#101f32";
  const fill = "currentColor";
  function control() {
    if (first.type === "slider") {
      const x =
        16 + (112 * (Number(value) - first.min)) / (first.max - first.min);
      return (
        <>
          <text x="72" y="28" fill={ink} fontSize={20}>
            {value}
          </text>
          <path d="M16 48H128" stroke="#3d536c" strokeWidth={8} />
          <path d={`M16 48H${x}`} stroke={fill} strokeWidth={8} />
          <circle
            cx={x}
            cy={48}
            r={13}
            fill={fill}
            stroke={panel}
            strokeWidth={3}
          />
          <circle cx={x} cy={48} r={5} fill={panel} />
          <path
            d="M16 65v4 M44 65v2 M72 65v4 M100 65v2 M128 65v4"
            stroke="#839eb9"
            strokeWidth={2}
          />
        </>
      );
    }
    if (first.type === "toggle") {
      const on = value === first.on;
      return (
        <>
          <rect
            x={32}
            y={21}
            width={80}
            height={42}
            rx={21}
            fill={on ? fill : "#40546b"}
          />
          <circle cx={on ? 90 : 54} cy={42} r={16} fill={panel} />
          {on && (
            <path
              d="m83 42 5 5 9-10"
              stroke={fill}
              strokeWidth="3"
              fill="none"
            />
          )}
        </>
      );
    }
    if (first.type === "button")
      return (
        <>
          <rect
            x="18"
            y="23"
            width="108"
            height="44"
            rx="12"
            fill={fill}
            opacity=".35"
          />
          <rect x="18" y="18" width="108" height="44" rx="12" fill={fill} />
          <text x="72" y="46" fontSize="18" fill={panel}>
            {shorten(value, 8)}
          </text>
          <path
            d="M100 48L105 77L112 69L119 78L125 73L118 64L129 61Z"
            fill={ink}
            stroke={panel}
            strokeWidth="2.5"
          />
        </>
      );
    if (first.type === "number" && second?.type === "number")
      return (
        <>
          <rect
            x={43}
            y={6}
            width={58}
            height={72}
            rx={10}
            fill={panel}
            stroke={fill}
            strokeWidth={2}
          />
          <rect x={51} y={14} width={42} height={17} rx={4} fill={fill} />
          <path d="M58 25h6m4 0h4m4 0h9" stroke={panel} strokeWidth={2} />
          {Array.from({ length: 9 }, (_, i) => (
            <rect
              key={i}
              x={52 + (i % 3) * 15}
              y={37 + Math.floor(i / 3) * 12}
              rx={2}
              width={10}
              height={8}
              fill={i % 3 === 2 ? fill : ink}
            />
          ))}
        </>
      );
    const counter = first.type === "number" && second?.type === "button";
    return (
      <>
        <rect
          x="10"
          y="18"
          width="124"
          height="48"
          rx="10"
          fill={panel}
          stroke={fill}
          strokeWidth="2"
        />
        {counter ? (
          <>
            <path
              d="M116 40a9 9 0 1 1-4-6M116 31v9h-9"
              fill="none"
              stroke={fill}
              strokeWidth="2.5"
            />
            <path d="M87 26V58" stroke="#40546b" strokeWidth="1.5" />
          </>
        ) : first.type === "number" || first.type === "select" ? (
          <g
            transform={
              first.type === "number" ? "translate(22 30)" : "translate(98 30)"
            }
          >
            <FieldIcon type={first.type} />
          </g>
        ) : (
          <path d="M31 30V54M26 30H36M26 54H36" stroke={fill} strokeWidth={2} />
        )}
        <text
          x={counter || first.type === "select" ? 50 : 87}
          y={50}
          fill={ink}
          fontSize={22}
        >
          {shorten(value || "Aa", 5)}
        </text>
      </>
    );
  }
  return (
    <svg
      viewBox="0 0 144 84"
      aria-hidden="true"
      strokeLinecap="round"
      strokeLinejoin="round"
      textAnchor="middle"
      fontWeight={600}
    >
      {control()}
    </svg>
  );
}

// The same fields edit defaults here and per-session values on the canvas.
export function WidgetDefaults({
  node,
  change,
}: {
  node: WidgetNode;
  change: (initial: Values) => void;
}) {
  const [original] = useState(node.initial);
  const bound = node.rows.flat().filter((c) => "bind" in c);
  return (
    <>
      <WidgetPanel
        node={node}
        editing
        values={node.initial}
        update={(v) => change(v ? { ...node.initial, ...v } : original)}
      />
      {Object.entries(node.initial).map(
        ([k, v]) =>
          typeof v === "string" &&
          !bound.some((c) => c.type !== "output" && c.bind === k) && (
            <label key={k}>
              Initial {bound.find((c) => c.bind === k)?.label ?? k}
              <input
                value={v}
                onChange={(e) =>
                  change({ ...node.initial, [k]: e.target.value })
                }
              />
            </label>
          ),
      )}
    </>
  );
}
