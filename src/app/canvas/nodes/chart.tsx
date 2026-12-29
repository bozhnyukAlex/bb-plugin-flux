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

export function Chart({
  n,
  thumbnail = false,
}: {
  n: Extract<Item, { kind: "chart" }>;
  thumbnail?: boolean;
}) {
  const id = useId(),
    [hover, setHover] = useState<number | null>(null);
  const pts = chartPoints(n.values);
  const line = "M" + pts.map((p) => p.x + "," + p.y).join(" L");
  const index = Math.min(hover ?? pts.length - 1, pts.length - 1);
  const point = pts[index];
  const mode = n.display ?? "line";
  const w = 252 / pts.length;
  const value = n.values.at(-1)!;
  const max = n.values.reduce((m, v) => Math.max(m, Math.abs(v)), 0) || 1;
  const total = n.values.reduce((s, v) => s + v / max, 0);
  const cells = Math.min(pts.length, Math.ceil(Math.sqrt(pts.length * 4)));
  const rows = Math.ceil(pts.length / cells);
  const offsets: number[] = [0];
  for (const v of n.values) offsets.push(offsets.at(-1)! + v / max);

  const plot = (
    <g>
      <defs>
        <linearGradient id={id} x2="0" y2="1">
          <stop stopColor="currentColor" stopOpacity=".42" />
          <stop offset="1" stopColor="currentColor" stopOpacity=".02" />
        </linearGradient>
      </defs>
      {mode === "line" && (
        <>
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
            strokeWidth={thumbnail ? 5 : 2.6}
            strokeLinejoin="round"
          />
          {hover !== null && (
            <path
              d={"M" + point.x + " 0V55"}
              stroke="currentColor"
              opacity=".58"
            />
          )}
          <circle
            cx={point.x}
            cy={point.y}
            r="8"
            fill="currentColor"
            opacity=".22"
          />
          <circle cx={point.x} cy={point.y} r="3.5" fill="currentColor" />
        </>
      )}
      {mode === "bars" &&
        n.values.map((v, i) => (
          <rect
            key={i}
            x={-126 + i * w}
            width={w * 0.84}
            y={24 - Math.max(0, v / max) * 26}
            height={Math.abs(v / max) * 26}
            fill="currentColor"
            opacity={index === i ? 1 : 0.56}
          />
        ))}
      {mode === "heatmap" &&
        n.values.map((v, i) => (
          <rect
            key={i}
            x={-126 + ((i % cells) * 252) / cells}
            y={(Math.floor(i / cells) * 54) / rows}
            width={(252 / cells) * 0.94}
            height={(54 / rows) * 0.9}
            fill="currentColor"
            opacity={0.15 + 0.85 * ((v / max + 1) / 2)}
          >
            <title>{v}</title>
          </rect>
        ))}
      {mode === "donut" &&
        n.values.map((v, i) => (
          <circle
            key={i}
            cx={0}
            cy={23}
            r={25}
            fill="none"
            stroke="currentColor"
            strokeWidth={11}
            pathLength={1}
            strokeDasharray={v / max / total + " 1"}
            strokeDashoffset={-offsets[i] / total}
            opacity={0.25 + (0.75 * (i + 1)) / pts.length}
          >
            <title>{v}</title>
          </circle>
        ))}
      {mode === "progress" && (
        <>
          <rect
            x={-126}
            width={252}
            y={14}
            height={16}
            rx={8}
            fill="currentColor"
            opacity={0.18}
          />
          <rect
            x={-126}
            width={value * 2.52}
            y={14}
            height={16}
            rx={8}
            fill="currentColor"
          />
        </>
      )}
      {mode === "dial" && (
        <g fill="none" stroke="currentColor" strokeWidth={8}>
          <path d="M-49 48A49 49 0 0 1 49 48" opacity={0.22} />
          <path
            d="M-49 48A49 49 0 0 1 49 48"
            pathLength={100}
            strokeDasharray={value + " 100"}
          />
        </g>
      )}
      {mode === "metric" && (
        <text x="-126" y="34" fill="currentColor" fontSize="21">
          Δ {Number((value - n.values[0]).toPrecision(5))} {n.unit}
        </text>
      )}
    </g>
  );
  if (thumbnail) {
    // At thumbnail scale keep the plot, leave the labels to the full preview.
    const transform =
      mode === "donut"
        ? "translate(0 -23)"
        : mode === "dial"
          ? "translate(0 -24)"
          : "scale(.38 .86) translate(0 -26)";
    return (
      <svg viewBox="-61 -38 122 76" aria-hidden="true">
        {mode === "metric" ? (
          <text
            textAnchor="middle"
            fill="currentColor"
            y={8}
            fontSize={20}
            fontWeight={600}
          >
            {shorten(value + n.unit, 8)}
          </text>
        ) : (
          <g transform={transform}>{plot}</g>
        )}
      </svg>
    );
  }
  return (
    <g>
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
      {plot}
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
      {(mode === "line" || mode === "bars") && (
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
      )}
    </g>
  );
}
