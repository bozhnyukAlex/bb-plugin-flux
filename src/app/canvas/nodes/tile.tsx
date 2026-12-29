import { memo, useId } from "react";

import { caption, cardContent } from "../../../shared/layout/geometry";
import type { Item } from "../../../shared/scene";
import { Drawing } from "../drawing";
import { halfHeight, halfWidth } from "../geometry";
import { mono } from "../labels";
import { colors, ink } from "../palette";
import { Chart } from "./chart";
import { SymbolArt } from "./symbol-art";
import { TableCard } from "./table-card";

export function InsideBadge({ item, count }: { item: Item; count: number }) {
  const x =
    "width" in item || item.kind === "table"
      ? halfWidth(item) - 25
      : item.kind === "chart"
        ? 121
        : 66;
  const y =
    "width" in item || item.kind === "table"
      ? -halfHeight(item) - 8
      : item.kind === "chart"
        ? -87
        : -52;
  return (
    <g
      data-inside=""
      cursor="pointer"
      transform={`translate(${x} ${y})`}
      color={colors[item.color]}
    >
      <title>Click or zoom in to explore</title>
      <rect
        x="-28"
        y="-15"
        width="56"
        height="30"
        rx="15"
        stroke="currentColor"
        strokeOpacity=".7"
        fill="#112232"
      />
      <path
        d="M-19 -4l8 -4 8 4 -8 4ZM-19 1l8 4 8-4"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinejoin="round"
        fill="none"
      />
      <text
        x="11"
        y="5.5"
        fontFamily={mono}
        fontSize="15"
        textAnchor="middle"
        fill="currentColor"
      >
        {count}
      </text>
    </g>
  );
}

export const Tile = memo(function Tile({
  item: n,
  active,
  play,
}: {
  item: Exclude<Item, { kind: "widget" }>;
  active: boolean;
  play: boolean;
}) {
  const id = useId();
  if (n.kind === "vector" && n.frame) {
    const { title, detail, icon, height } = cardContent(n),
      w = halfWidth(n),
      h = halfHeight(n);
    const y = -height / 2 + 12;
    return (
      <g color={colors[n.color]}>
        <rect
          x={-w}
          y={-h}
          width={w * 2}
          height={h * 2}
          rx={16}
          fill="#0c1726"
          stroke="currentColor"
          strokeWidth={active ? 3 : 1.6}
        />
        <rect
          x={-w}
          y={-h}
          width={w * 2}
          height={h * 2}
          rx={16}
          fill="currentColor"
          fillOpacity={active ? 0.18 : 0.07}
        />
        <g transform={`translate(0 ${y + icon / 2}) scale(${(icon - 6) / 56})`}>
          <Drawing
            node={{ width: 80, height: 56, layers: n.layers }}
            play={play}
          />
        </g>
        <text textAnchor="middle" fill={ink} fontSize={18} fontWeight={600}>
          {title.map((line, i) => (
            <tspan key={i} x={0} y={y + icon + 17 + i * 23}>
              {line}
            </tspan>
          ))}
        </text>
        <text data-detail="" textAnchor="middle" fill="#bdd5e7" fontSize={14}>
          {detail.map((line, i) => (
            <tspan key={i} x={0} y={y + icon + 23 * title.length + 15 + i * 19}>
              {line}
            </tspan>
          ))}
        </text>
      </g>
    );
  }
  if (n.kind === "vector")
    return (
      <g color={colors[n.color]}>
        <title>{[n.title, n.detail].filter(Boolean).join(" · ")}</title>
        <rect
          x={-n.width / 2}
          y={-n.height / 2}
          width={n.width}
          height={n.height}
          rx={8}
          fill="transparent"
          stroke={active ? "currentColor" : "none"}
          strokeDasharray="5 4"
        />
        <Drawing node={n} play={play} />
      </g>
    );
  if (n.kind === "browser")
    return (
      <g color={colors[n.color]}>
        <rect
          x={-n.width / 2 - 1}
          y={-n.height / 2 - 1}
          width={n.width + 2}
          height={n.height + 2}
          fill="#0c1421"
          stroke="currentColor"
          strokeOpacity={active ? 1 : 0.6}
          strokeWidth={active ? 3 : 1.5}
          rx={15}
        />
        <text
          textAnchor="middle"
          fill="currentColor"
          fontWeight={600}
          fontSize={18}
        >
          {n.title}
        </text>
        <text textAnchor="middle" fill="#91abbd" y={26} fontSize={14}>
          {new URL(n.url).host}
        </text>
      </g>
    );
  if (n.kind === "table") return <TableCard n={n} active={active} />;
  const lines = caption(n);
  return (
    <g color={colors[n.color]}>
      <title>{[n.title, n.detail].filter(Boolean).join(" · ")}</title>
      <defs>
        <radialGradient id={id}>
          <stop stopColor="currentColor" stopOpacity={active ? ".39" : ".2"} />
          <stop offset="1" stopColor="currentColor" stopOpacity="0" />
        </radialGradient>
      </defs>
      <ellipse
        rx={n.kind === "chart" ? 192 : 118}
        ry="108"
        fill={"url(#" + id + ")"}
        pointerEvents="none"
      />
      {n.kind === "chart" ? (
        <Chart n={n} />
      ) : (
        <>
          <rect x="-85" y="-78" width="170" height="174" fill="transparent" />
          <ellipse
            cy="9"
            rx="65"
            ry="32"
            fill="#0b1019"
            stroke="currentColor"
            strokeOpacity=".32"
          />
          <ellipse
            cy="9"
            rx="58"
            ry="28"
            fill="currentColor"
            fillOpacity=".09"
            stroke="currentColor"
            strokeOpacity=".56"
            strokeDasharray="2 6"
          />
          <SymbolArt kind={n.kind} />
          <text
            textAnchor="middle"
            y="69"
            fontWeight="600"
            fill={ink}
            fontSize="20"
          >
            {lines.title.map((line, i) => (
              <tspan key={i} x="0" y={69 + i * 23}>
                {line}
              </tspan>
            ))}
          </text>
          <text
            data-detail=""
            textAnchor="middle"
            y="89"
            fontFamily={mono}
            fontSize="14"
            fill="currentColor"
          >
            {lines.detail.map((line, i) => (
              <tspan
                key={i}
                x="0"
                y={89 + (lines.title.length - 1) * 23 + i * 18}
              >
                {line}
              </tspan>
            ))}
          </text>
        </>
      )}
      {active && (
        <g
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          fill="none"
        >
          {[-1, 1].flatMap((x) =>
            [-1, 1].map((y) => (
              <path
                key={x + "," + y}
                transform={"scale(" + x + " " + y + ")"}
                d={
                  n.kind === "chart"
                    ? "M132 94h10q10 0 10 -10V74"
                    : "M65 98h10q10 0 10 -10V78"
                }
              />
            )),
          )}
        </g>
      )}
    </g>
  );
});
