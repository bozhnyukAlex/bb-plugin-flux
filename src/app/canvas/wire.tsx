import { useId } from "react";

import type { Item, Link } from "../../shared/scene";
import { route } from "./geometry";
import { mono } from "./labels";
import { colors } from "./palette";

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
    length = link.label ? link.label.length * 8.6 + 21 : 0;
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
      <path d={path} opacity=".06" strokeWidth="9" />
      <path
        d={path}
        opacity=".66"
        strokeWidth="1.7"
        strokeDasharray={still ? "4 6" : undefined}
        markerEnd={"url(#" + id + ")"}
      />
      {!still &&
        play &&
        [0, 1].map((i) => {
          const duration = link.motion === "fast" ? 1.65 : 3.3;
          return (
            <g key={i} stroke="none">
              <circle r="10" opacity=".11" fill={color} />
              <circle r="5" opacity=".4" fill={color} />
              <circle r="2.8" fill="#ffffff" />
              <animateMotion
                dur={duration + "s"}
                begin={(-duration * i) / 2 + "s"}
                path={path}
                repeatCount="indefinite"
              />
            </g>
          );
        })}
      {link.label && (
        <g data-label="" transform={"translate(" + x + " " + (y - 19) + ")"}>
          <rect
            x={-length / 2}
            y="-12"
            width={length}
            height="24"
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
