import { memo, useId } from "react";

import type { Route } from "../../shared/layout/routing";
import type { Item, Link } from "../../shared/scene";
import { mono } from "./labels";
import { colors } from "./palette";

// One path drives the fixed track and every moving packet. A paused vector
// keeps its packets mounted so its SVG clock can resume on the same frame.
export function Flow({
  path,
  color,
  duration = 3.3,
  count = 2,
  width = 1.7,
  marker,
  still,
}: {
  path: string;
  color: string;
  duration?: number;
  count?: number;
  width?: number;
  marker?: string;
  still?: boolean;
}) {
  return (
    <g fill="none" stroke={color}>
      <path d={path} opacity=".06" strokeWidth={Math.max(9, width * 2)} />
      <path
        d={path}
        opacity=".66"
        strokeWidth={width}
        strokeDasharray={still ? "4 6" : undefined}
        markerEnd={marker}
      />
      {Array.from({ length: count }, (_, i) => (
        <g key={i} stroke="none">
          <circle r="10" opacity=".11" fill={color} />
          <circle r="5" opacity=".4" fill={color} />
          <circle r="2.8" fill="#ffffff" />
          <animateMotion
            dur={duration + "s"}
            begin={(-duration * i) / count + "s"}
            path={path}
            repeatCount="indefinite"
          />
        </g>
      ))}
    </g>
  );
}

export const Wire = memo(function Wire({
  edge,
  b,
  link,
  play,
}: {
  edge: Route;
  b: Item;
  link: Link;
  play: boolean;
}) {
  const { path, label } = edge;
  const color = edge.warning ? "#ffbf77" : colors[b.color],
    id = useId();
  const still = link.motion === "still";
  return (
    <g fill="none" stroke={color} strokeLinejoin="round" pointerEvents="none">
      <defs>
        <marker
          id={id}
          viewBox="0 0 10 10"
          refX="9"
          refY="5"
          markerWidth="7"
          markerHeight="7"
          orient="auto-start-reverse"
        >
          <path d="M1 1L9 5L1 9" fill="none" strokeWidth="1.5" />
        </marker>
      </defs>
      {edge.warning ? (
        <title>{edge.warning}</title>
      ) : (
        <Flow
          path={path}
          color={color}
          marker={"url(#" + id + ")"}
          duration={link.motion === "fast" ? 1.65 : 3.3}
          count={!still && play ? 2 : 0}
          still={still}
        />
      )}
      {label && (
        <g
          data-label=""
          transform={"translate(" + label.x + " " + label.y + ")"}
        >
          {!edge.warning &&
            (Math.abs(edge.x - label.x) > label.width / 2 ||
              Math.abs(edge.y - label.y) > label.height / 2) && (
              <line
                opacity=".48"
                strokeDasharray="3 3"
                x1={edge.x - label.x}
                y1={edge.y - label.y}
                x2="0"
                y2="0"
              />
            )}
          <rect
            x={-label.width / 2}
            y={-label.height / 2}
            width={label.width}
            height={label.height}
            rx="8"
            fill="#0c141e"
            strokeOpacity=".24"
          />
          <text
            y="5"
            fill={color}
            stroke="none"
            textAnchor="middle"
            fontSize="14"
            fontFamily={mono}
          >
            {label.lines.map((line, i) => (
              <tspan
                key={i}
                x="0"
                y={5 + (i - (label.lines.length - 1) / 2) * 18}
              >
                {line}
              </tspan>
            ))}
          </text>
        </g>
      )}
    </g>
  );
});
