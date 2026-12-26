import type { Table } from "../../../shared/scene";
import { rowHeight, rowY, tableHeight, tableWidth } from "../geometry";
import { mono, shorten } from "../labels";
import { colors, ink } from "../palette";

export function TableCard({ n, active }: { n: Table; active: boolean }) {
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
          data-detail=""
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
