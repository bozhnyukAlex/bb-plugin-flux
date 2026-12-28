import { useId } from "react";

import type { Item, Link } from "../../shared/scene";
import { route } from "./geometry";
import { mono, wireLabel } from "./labels";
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

export function Wire({
  a,
  b,
  link,
  play,
}: {
  a: Item;
  b: Item;
  link: Link;
  play: boolean;
}) {
  const { path, x, y } = route(a, b, link);
  const color = colors[b.color],
    id = useId();
  const still = link.motion === "still",
    label = wireLabel({ x, y }, link.label ?? "");
  return (
    <g fill="none" stroke={color} pointerEvents="none">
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
      <Flow
        path={path}
        color={color}
        marker={"url(#" + id + ")"}
        duration={link.motion === "fast" ? 1.65 : 3.3}
        count={!still && play ? 2 : 0}
        still={still}
      />
      {link.label && (
        <g
          data-label=""
          transform={"translate(" + label.x + " " + label.y + ")"}
        >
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
            {link.label}
          </text>
        </g>
      )}
    </g>
  );
}
