import { useId, useState } from "react";

import type { Item, Link, Table } from "../../shared/scene";
import { Drawing } from "./drawing";
import { route, rowHeight, rowY, tableHeight, tableWidth } from "./geometry";

export const colors = {
  ice: "#79caff",
  mint: "#57f7d0",
  violet: "#be9bff",
  gold: "#ffbd63",
  rose: "#ff8499",
};
export const ink = "#edf6ff";
const mono = "ui-monospace, Menlo, monospace";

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
        <g transform={"translate(" + x + " " + (y - 19) + ")"}>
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

const diamond = "M0 -23 48 0 0 23 -48 0Z";
function Slab({ y, light = false }: { y: number; light?: boolean }) {
  return (
    <g
      transform={"translate(0 " + y + ")"}
      stroke="currentColor"
      strokeLinejoin="round"
      strokeWidth="1.2"
    >
      <path
        d="M-48 0V10L0 34 48 10V0L0 23Z"
        fill="#0a1422"
        strokeOpacity=".7"
      />
      <path
        d="M-48 0V10L0 34V23Z"
        fill="currentColor"
        opacity={light ? ".55" : ".16"}
      />
      <path d="M0 23V34M-39 9l12 6m5 2 4 2" strokeWidth="2" />
      <path d={diamond} fill="#101c29" />
      <path
        d={diamond}
        fill="currentColor"
        fillOpacity={light ? ".39" : ".1"}
      />
    </g>
  );
}

function SymbolArt({ kind }: { kind: Item["kind"] }) {
  switch (kind) {
    case "database":
      return (
        <g stroke="currentColor" strokeWidth="1.5">
          {[4, -15, -34].map((d) => (
            <g key={d} transform={"translate(0 " + d + ")"}>
              <path d="M-39 0V14A39 16 0 0 0 39 14V0Z" fill="#271f1a" />
              <path
                d="M-39 0V14A39 16 0 0 0 39 14V0Z"
                fill="currentColor"
                fillOpacity=".16"
              />
              <path
                d="M-30 17l5 2m4 1 4 1"
                strokeWidth="3"
                strokeLinecap="round"
              />
              <ellipse rx="39" ry="15" fill="#191c22" />
              <ellipse rx="39" ry="15" fill="currentColor" fillOpacity=".31" />
            </g>
          ))}
          <ellipse cy="-34" rx="28" ry="9" fill="none" opacity=".8" />
        </g>
      );
    case "client":
      return (
        <g stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round">
          <path d="M-46 17L-8 0 47 26 9 44Z" fill="#163348" />
          <path d="M-46 17V-40L-39 -44 16 -18V40L9 44Z" fill="#234965" />
          <path d="M-46 17V-40L9 -14V44Z" fill="#0d1d2c" />
          <path d="M-45 -30L9 -5M-40 -32l2 1m3 1 2 1" />
          <path
            d="M-26 -10l-9 5 9 13M-10 -2l8 13-8 5m-6 -23 -6 21"
            strokeWidth="2.6"
            fill="none"
            strokeLinecap="round"
          />
          <path d="M15 8l23 11M15 15l17 8M15 22l10 5" opacity=".72" />
        </g>
      );
    case "compute":
      return (
        <g>
          <Slab y={10} />
          {[0, 1, 2, 3, 4].map((i) => (
            <g
              key={i}
              stroke="currentColor"
              strokeLinejoin="round"
              transform={
                "translate(" + (-34 + i * 13) + " " + (-10 + i * 6) + ")"
              }
            >
              <path d="M0 -32L28 -46 36 -42 36 2 7 17 0 13Z" fill="#261d39" />
              <path
                d="M0 -32L28 -46 36 -42 7 -28Z"
                fill="currentColor"
                opacity=".72"
              />
              <path
                d="M7 17V-28L36 -42V2Z"
                fill="currentColor"
                fillOpacity=".15"
              />
              <path d="M13 -3l17 -9m-17 15 9 -5" strokeWidth="2" />
            </g>
          ))}
        </g>
      );
    case "function":
    case "class":
      return (
        <g>
          <Slab y={9} />
          <rect
            x="-40"
            y="-49"
            width="80"
            height="66"
            rx="13"
            fill="#101525"
            stroke="currentColor"
            strokeWidth="2"
          />
          <text
            y="-7"
            textAnchor="middle"
            fontFamily={mono}
            fontSize="26"
            fill="currentColor"
          >
            {kind === "class" ? "{ }" : "ƒ()"}
          </text>
        </g>
      );
    default:
      return (
        <g>
          <Slab y={11} />
          <Slab y={-7} light />
          <Slab y={-26} />
          <path
            d="M0 -63L24 -51 24 -26 0 -14 -24 -26 -24 -51Z"
            fill="#0c2628"
            stroke="currentColor"
          />
          <path d="M0 -63L24 -51 0 -39 -24 -51Z" fill="currentColor" />
          <path
            d="M-24 -51L0 -39V-14L-24 -26Z"
            fill="currentColor"
            opacity=".48"
          />
          <path
            d="M24 -51L0 -39V-14L24 -26Z"
            fill="currentColor"
            opacity=".22"
          />
          <path
            d="M-24 -51L0 -39 24 -51M0 -39V-14"
            stroke={ink}
            strokeWidth="1.5"
            fill="none"
          />
        </g>
      );
  }
}

function shorten(value: string, limit: number) {
  return value.length > limit ? value.slice(0, limit - 1) + "…" : value;
}
function Chart({ n }: { n: Extract<Item, { kind: "chart" }> }) {
  const id = useId(),
    [hover, setHover] = useState<number | null>(null);
  const low = Math.min(...n.values),
    high = Math.max(...n.values);
  const pts = n.values.map((v, i) => ({
    x: -126 + (252 * i) / (n.values.length - 1),
    y: 49 - (high === low ? 22 : (47 * (v - low)) / (high - low)),
  }));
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
      <text x="126" y="-23" fill="#b3c5cd" textAnchor="end" fontSize="14">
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

function TableCard({ n, active }: { n: Table; active: boolean }) {
  const w = tableWidth,
    h = tableHeight(n);
  return (
    <g color={colors[n.color]} fontFamily={mono}>
      <rect
        x={-w / 2}
        y={-h / 2}
        width={w}
        height={h}
        rx="15"
        fill="#0b1521"
        stroke="currentColor"
        strokeOpacity={active ? 1 : 0.52}
        strokeWidth={active ? 3 : 1.5}
      />
      <g transform={`translate(${-w / 2} ${-h / 2})`}>
        <path
          d={`M0 58V15Q0 0 15 0H${w - 15}Q${w} 0 ${w} 15V58Z`}
          fill="currentColor"
          opacity=".1"
        />
        <g
          transform="translate(16 18)"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
        >
          <rect width="22" height="22" rx="4" />
          <path d="M1 7H21M1 14H21M8 7V22" />
        </g>
        <text x="50" y="25" fill="currentColor" fontSize="20" fontWeight="650">
          {shorten(n.title, 26)}
        </text>
        <text
          x="50"
          y="46"
          fontFamily="system-ui,sans-serif"
          fill="#bdd0e3"
          fontSize="15"
        >
          {shorten(n.detail ?? "", 40)}
        </text>
        <text
          x={w - 16}
          y="32"
          fill="currentColor"
          textAnchor="end"
          fontSize="16"
        >
          {n.columns.length}
        </text>
      </g>
      {n.columns.map((c, i) => (
        <g
          key={c.name}
          transform={`translate(0 ${rowY(n, i)})`}
          data-column={c.name}
        >
          <title>
            {c.name +
              " · " +
              c.type +
              (c.nullable ? " · NULL" : " · NOT NULL") +
              (c.key ? " · " + c.key : "")}
          </title>
          <rect
            x={-w / 2 + 2}
            y={-rowHeight / 2}
            width={w - 4}
            height={rowHeight}
            fill="currentColor"
            opacity={i % 2 ? 0.045 : 0}
          />
          {c.key && (
            <text
              x={-w / 2 + 11}
              y="5"
              fontSize="14"
              fontWeight="700"
              fill={c.key === "PK" ? "#ffd087" : "currentColor"}
            >
              {c.key}
            </text>
          )}
          <text
            x={-w / 2 + 42}
            y="5.5"
            fontSize="16"
            fill={c.key === "PK" ? "#ffe2ac" : ink}
          >
            {shorten(c.name, 25)}
          </text>
          <text
            x={w / 2 - 13}
            y="5"
            textAnchor="end"
            fontSize="14"
            fill="#a5bdd3"
          >
            {shorten(c.type, 12)}
            {c.nullable ? "?" : ""}
          </text>
        </g>
      ))}
    </g>
  );
}

export function InsideBadge({ item, count }: { item: Item; count: number }) {
  const x =
    "width" in item
      ? item.width / 2 - 25
      : item.kind === "table"
        ? tableWidth / 2 - 25
        : item.kind === "chart"
          ? 121
          : 66;
  const y =
    "height" in item
      ? -item.height / 2 - 8
      : item.kind === "table"
        ? -tableHeight(item) / 2 - 8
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

export function Tile({
  item: n,
  active,
  play,
}: {
  item: Item;
  active: boolean;
  play: boolean;
}) {
  const id = useId();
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
            {shorten(n.title, 17)}
          </text>
          <text
            textAnchor="middle"
            y="89"
            fontFamily={mono}
            fontSize="14"
            fill="currentColor"
          >
            {shorten(n.detail ?? "", 23)}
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
}
