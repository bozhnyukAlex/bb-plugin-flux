import type { Item } from "../../../shared/scene";
import { mono } from "../labels";
import { ink } from "../palette";

const diamond = "M0 -23 48 0 0 23 -48 0Z";
function Slab({
  y,
  light = false,
  surface,
}: {
  y: number;
  light?: boolean;
  surface: string;
}) {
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
        fill={surface}
        opacity={light ? ".55" : ".16"}
      />
      <path d="M0 23V34M-39 9l12 6m5 2 4 2" strokeWidth="2" />
      <path d={diamond} fill="#101c29" />
      <path d={diamond} fill={surface} fillOpacity={light ? ".39" : ".1"} />
    </g>
  );
}

export function SymbolArt({
  kind,
  surface: paint,
}: {
  kind: Item["kind"];
  surface?: string;
}) {
  const surface = paint ?? "currentColor";
  switch (kind) {
    case "database":
      return (
        <g stroke="currentColor" strokeWidth="1.5">
          {[4, -15, -34].map((d) => (
            <g key={d} transform={"translate(0 " + d + ")"}>
              <path
                d="M-39 0V14A39 16 0 0 0 39 14V0Z"
                fill={paint ? "#08192c" : "#271f1a"}
              />
              <path
                d="M-39 0V14A39 16 0 0 0 39 14V0Z"
                fill={surface}
                fillOpacity={paint ? ".5" : ".16"}
              />
              <path
                d="M-30 17l5 2m4 1 4 1"
                strokeWidth="3"
                strokeLinecap="round"
              />
              <ellipse rx="39" ry="15" fill="#191c22" />
              <ellipse
                rx="39"
                ry="15"
                fill={surface}
                fillOpacity={paint ? ".88" : ".31"}
              />
            </g>
          ))}
          <ellipse
            cy="-34"
            rx="28"
            ry="9"
            fill={paint ? "#0B214A" : "none"}
            fillOpacity=".45"
            opacity=".8"
          />
        </g>
      );
    case "client":
      return (
        <g stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round">
          <path d="M-46 17L-8 0 47 26 9 44Z" fill="#163348" />
          <path
            d="M-46 17V-40L-39 -44 16 -18V40L9 44Z"
            fill={paint ?? "#234965"}
          />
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
          <Slab y={10} surface={surface} />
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
                fill={surface}
                opacity=".72"
              />
              <path d="M7 17V-28L36 -42V2Z" fill={surface} fillOpacity=".15" />
              <path d="M13 -3l17 -9m-17 15 9 -5" strokeWidth="2" />
            </g>
          ))}
        </g>
      );
    case "function":
    case "class":
      return (
        <g>
          <Slab y={9} surface={surface} />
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
            fill={surface}
          >
            {kind === "class" ? "{ }" : "ƒ()"}
          </text>
        </g>
      );
    default:
      return (
        <g>
          <Slab y={11} surface={surface} />
          <Slab y={-7} light surface={surface} />
          <Slab y={-26} surface={surface} />
          <path
            d="M0 -63L24 -51 24 -26 0 -14 -24 -26 -24 -51Z"
            fill="#0c2628"
            stroke="currentColor"
          />
          <path d="M0 -63L24 -51 0 -39 -24 -51Z" fill={surface} />
          <path d="M-24 -51L0 -39V-14L-24 -26Z" fill={surface} opacity=".48" />
          <path d="M24 -51L0 -39V-14L24 -26Z" fill={surface} opacity=".22" />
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
