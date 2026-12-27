import type { Diagram, Part } from "../../shared/annotations";
import type { Point } from "../canvas/geometry";

type Ring = Extract<Part, { kind: "ring" }>;
export function dash(style: Ring["style"], width: number, hypothesis = false) {
  if (style?.pattern === "dotted") return width * 0.25 + " " + width * 2.15;
  if (style?.pattern === "dashed" || (hypothesis && !style?.pattern))
    return width * 3 + " " + width * 2;
}

function cloud(w: number, h: number) {
  return `M${-0.7 * w} ${0.7 * h}
    C${-1.18 * w} ${0.68 * h} ${-1.2 * w} ${-0.21 * h} ${-0.9 * w} ${-0.38 * h}
    Q${-0.92 * w} ${-1.02 * h} ${-0.45 * w} ${-0.84 * h}
    C${-0.28 * w} ${-1.25 * h} ${0.26 * w} ${-1.28 * h} ${0.44 * w} ${-0.85 * h}
    Q${0.96 * w} ${-1.08 * h} ${0.94 * w} ${-0.26 * h}
    C${1.24 * w} ${0.04 * h} ${1.09 * w} ${0.8 * h} ${0.73 * w} ${0.72 * h}
    Q${0.52 * w} ${1.22 * h} ${0.17 * w} ${0.91 * h}
    Q${-0.46 * w} ${1.25 * h} ${-0.7 * w} ${0.7 * h}Z`;
}

export function Outline({
  p,
  at,
  w,
  h,
}: {
  p: Ring;
  at: Point;
  w: number;
  h: number;
}) {
  const weight = p.style?.width ?? (p.shape === "highlight" ? 14 : 2.6);
  const pattern = dash(p.style, weight);
  const hand = !p.shape || p.shape === "hand";
  const line = pattern
    ? { strokeDasharray: pattern }
    : { className: "flux-ink-line", pathLength: 1 };
  const r = Math.min(w, h) * 0.38;
  const paths = {
    underline: `M${-w * 0.84} ${h - 3} Q0 ${h - 11} ${w * 0.84} ${h - 4}`,
    highlight: `M${-w * 0.9} ${h - 14} L${w * 0.9} ${h - 19}`,
    cross: `M${-w} ${-h} L${w} ${h} M${-w} ${h} L${w} ${-h}`,
    brackets: `M${-w + r} ${-h} H${-w} V${h} H${-w + r} M${w - r} ${-h} H${w} V${h} H${w - r}`,
    cloud: cloud(w, h),
  };
  const path =
    p.shape && p.shape in paths
      ? paths[p.shape as keyof typeof paths]
      : undefined;
  const mark = path ? (
    <path d={path} {...line} />
  ) : p.shape === "box" ? (
    <rect
      x={-w}
      y={-h}
      width={2 * w}
      height={2 * h}
      rx={Math.min(16, r)}
      {...line}
    />
  ) : (
    <ellipse rx={w} ry={h} {...line} />
  );
  return (
    <g
      transform={`translate(${at.x} ${at.y})` + (hand ? " rotate(-4)" : "")}
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      data-outline={p.shape ?? "hand"}
    >
      <g strokeWidth={Math.max(14, weight)} strokeOpacity={0}>
        {mark}
      </g>
      <g strokeWidth={weight} opacity={p.shape === "highlight" ? 0.45 : 1}>
        {mark}
      </g>
      {hand && (
        <ellipse
          rx={w + 3}
          ry={h - 2}
          transform="rotate(6)"
          {...line}
          opacity=".52"
          strokeWidth={weight * 0.4}
        />
      )}
    </g>
  );
}

export function Block({
  shape,
}: {
  shape: Diagram["blocks"][number]["shape"];
}) {
  switch (shape) {
    case "ellipse":
      return <ellipse rx={62} ry={22} />;
    case "diamond":
      return <path d="M0 -26 66 0 0 26 -66 0Z" />;
    case "hexagon":
      return <path d="M-50 -20H50L63 0 50 20H-50L-63 0Z" />;
    case "cloud":
      return <path d={cloud(56, 21)} />;
    case "cylinder":
      return (
        <path d="M-60 -15C-60 -26 60 -26 60 -15V15C60 26 -60 26 -60 15Z M-60 -15C-60 -5 60 -5 60 -15" />
      );
    default:
      return (
        <rect
          x={-60}
          y={-20}
          width="120"
          height="40"
          rx={shape === "capsule" ? 20 : 10}
        />
      );
  }
}
