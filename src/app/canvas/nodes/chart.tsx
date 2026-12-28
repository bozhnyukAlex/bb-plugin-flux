import { useId, useState } from "react";

import type { Item } from "../../../shared/scene";
import { mono, shorten } from "../labels";
import { ink } from "../palette";

export function chartPoints(values: number[]) {
  let low = Infinity,
    high = -Infinity;
  for (const value of values) {
    low = Math.min(low, value);
    high = Math.max(high, value);
  }
  // Opposite finite extremes can have an infinite difference.
  const scale = Number.isFinite(high - low) ? 1 : 0.5;
  const span = high * scale - low * scale;
  return values.map((value, i) => ({
    x: -126 + (252 * i) / (values.length - 1),
    y: 49 - (span === 0 ? 22 : 47 * ((value * scale - low * scale) / span)),
  }));
}

export function Chart({ n }: { n: Extract<Item, { kind: "chart" }> }) {
  const id = useId(),
    [hover, setHover] = useState<number | null>(null);
  const pts = chartPoints(n.values);
  const line = "M" + pts.map((p) => p.x + "," + p.y).join(" L");
  const index = Math.min(hover ?? pts.length - 1, pts.length - 1);
  const point = pts[index];
  return (
    <g>
      <defs>
        <linearGradient id={id} x2="0" y2="1">
          <stop stopColor="currentColor" stopOpacity=".42" />
          <stop offset="1" stopColor="currentColor" stopOpacity=".02" />
        </linearGradient>
      </defs>
      <rect
        x="-146"
        y="-89"
        width="292"
        height="178"
        rx="18"
        fill="#0d1a24"
        stroke="currentColor"
        strokeOpacity=".45"
      />
      <path
        d="M-126 2H126 M-126 26H126 M-126 50H126"
        stroke="currentColor"
        strokeOpacity=".19"
        strokeDasharray="3 4"
      />
      <path d={line + " L126 54H-126Z"} fill={"url(#" + id + ")"} />
      <path
        d={line}
        fill="none"
        stroke="currentColor"
        strokeWidth="2.6"
        strokeLinejoin="round"
      />
      {hover !== null && (
        <path d={"M" + point.x + " 0V55"} stroke="currentColor" opacity=".58" />
      )}
      <circle
        cx={point.x}
        cy={point.y}
        r="8"
        fill="currentColor"
        opacity=".22"
      />
      <circle cx={point.x} cy={point.y} r="3.5" fill="currentColor" />
      <text x="-126" y="-60" fill={ink} fontSize="17" fontWeight="550">
        {shorten(n.title, 26)}
      </text>
      <text x="-126" y="-21" fill="currentColor" fontWeight="600" fontSize="30">
        {Number(n.values[index].toPrecision(5))}{" "}
        <tspan fontSize="17" fontWeight="400">
          {n.unit}
        </tspan>
      </text>
      <text
        data-detail=""
        x="126"
        y="-23"
        fill="#b3c5cd"
        textAnchor="end"
        fontSize="14"
      >
        {shorten(n.detail ?? "", 14)}
      </text>
      <g fontSize="13" fontFamily={mono} fill="#a2b9c9">
        <text x="-126" y="73">
          {shorten(n.start, 14)}
        </text>
        <text x="126" y="73" textAnchor="end">
          {shorten(n.end, 14)}
        </text>
      </g>
      <rect
        x="-126"
        y="-5"
        width="252"
        height="65"
        fill="transparent"
        onPointerLeave={() => setHover(null)}
        onPointerMove={(e) => {
          const bounds = e.currentTarget.getBoundingClientRect();
          setHover(
            Math.max(
              0,
              Math.round(
                ((e.clientX - bounds.left) / bounds.width) * (pts.length - 1),
              ),
            ),
          );
        }}
      />
    </g>
  );
}
