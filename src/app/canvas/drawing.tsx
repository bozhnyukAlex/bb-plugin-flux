import { memo, type ReactNode, useId, useLayoutEffect, useRef } from "react";

import type { VectorNode } from "../../shared/scene";
import type { Animation, Paint, Shape } from "../../shared/vector";

function pigment(value: string) {
  return value === "accent" ? "currentColor" : value;
}
function paint(value: Paint, id: string) {
  if (typeof value === "string") return { color: pigment(value) };
  const Gradient =
    value.kind === "linear" ? "linearGradient" : "radialGradient";
  return {
    color: "url(#" + id + ")",
    gradient: (
      <Gradient
        id={id}
        {...(value.kind === "linear" ? { x2: "0%", y2: "100%" } : {})}
      >
        <stop stopColor={pigment(value.from)} />
        <stop offset="1" stopColor={pigment(value.to)} />
      </Gradient>
    ),
  };
}

function primitive(s: Shape) {
  switch (s.type) {
    case "circle":
      return <circle cx={s.cx} cy={s.cy} r={s.r} />;
    case "ellipse":
      return <ellipse cx={s.cx} cy={s.cy} rx={s.rx} ry={s.ry} />;
    case "rect":
      return (
        <rect x={s.x} y={s.y} width={s.width} height={s.height} rx={s.rx} />
      );
    case "line":
      return <line x1={s.x1} y1={s.y1} x2={s.x2} y2={s.y2} />;
    case "path":
      return <path d={s.d} />;
    case "polygon":
      return <polygon points={s.points.join(" ")} />;
    case "polyline":
      return <polyline points={s.points.join(" ")} />;
    case "text":
      return (
        <text
          x={s.x}
          y={s.y}
          textAnchor={s.anchor ?? "middle"}
          fontSize={s.size ?? 14}
          fontFamily={s.mono ? "ui-monospace,Menlo,monospace" : undefined}
          fontWeight={s.bold ? 650 : 400}
        >
          {s.text}
        </text>
      );
  }
}

function figure(s: Shape, id: string) {
  const fill = paint(
    s.fill ?? (s.type === "text" ? "accent" : "none"),
    id + "f",
  );
  const stroke = paint(
    s.stroke ?? (s.fill || s.type === "text" ? "none" : "accent"),
    id + "s",
  );
  return (
    <g
      key={id}
      fill={fill.color}
      stroke={stroke.color}
      strokeWidth={s.strokeWidth}
      strokeDasharray={s.dash?.join(" ")}
      opacity={s.opacity}
    >
      {(fill.gradient || stroke.gradient) && (
        <defs>
          {fill.gradient}
          {stroke.gradient}
        </defs>
      )}
      {primitive(s)}
    </g>
  );
}

// One wrapper per animation keeps simultaneous transforms independent and ordered.
function animate(children: ReactNode, a: Animation) {
  const timing = {
    dur: a.duration + "s",
    begin: -(a.offset ?? 0) + "s",
    repeatCount: "indefinite",
  };
  if (a.type === "follow")
    return (
      <g>
        <animateMotion
          {...timing}
          path={a.path}
          {...(a.smooth
            ? {
                calcMode: "spline" as const,
                keyTimes: "0;1",
                keyPoints: "0;1",
                keySplines: ".42 0 .58 1",
              }
            : {})}
          rotate={a.orient ? "auto" : "0"}
        />
        {children}
      </g>
    );
  const frames = {
    ...timing,
    values: a.values.map((v) => (Array.isArray(v) ? v.join(" ") : v)).join(";"),
    ...(a.smooth
      ? {
          calcMode: "spline" as const,
          keyTimes: a.values.map((_, i) => i / (a.values.length - 1)).join(";"),
          keySplines: a.values
            .slice(1)
            .map(() => ".42 0 .58 1")
            .join(";"),
        }
      : {}),
  };
  return (
    <g>
      {a.type === "opacity" || a.type === "dash" ? (
        <animate
          attributeName={a.type === "opacity" ? "opacity" : "stroke-dashoffset"}
          {...frames}
        />
      ) : (
        <animateTransform attributeName="transform" type={a.type} {...frames} />
      )}
      {children}
    </g>
  );
}

export const Drawing = memo(function Drawing({
  node,
  play,
  interactive = false,
}: {
  interactive?: boolean;
  node: Pick<VectorNode, "width" | "height" | "layers">;
  play: boolean;
}) {
  const id = useId();
  const drawing = useRef<SVGSVGElement>(null);
  useLayoutEffect(() => {
    const root = drawing.current!;
    if (play) root.unpauseAnimations();
    else root.pauseAnimations();
  }, [play]);
  const { width: w, height: h } = node;
  return (
    <svg
      ref={drawing}
      x={-w / 2}
      y={-h / 2}
      width={w}
      height={h}
      viewBox={[-w / 2, -h / 2, w, h].join(" ")}
      overflow="hidden"
      strokeLinejoin="round"
      strokeLinecap="round"
      pointerEvents={interactive ? "visiblePainted" : "none"}
    >
      {node.layers.map((layer) => {
        const content = layer.shapes.map((s, i) =>
          figure(s, id + "-" + layer.id + "-" + i),
        );
        return (
          <g
            key={layer.id}
            data-layer={layer.id}
            transform={
              `translate(${layer.x ?? 0} ${layer.y ?? 0})` +
              (layer.rotate ? " rotate(" + layer.rotate + ")" : "")
            }
          >
            {layer.animations
              ? layer.animations.reduceRight<ReactNode>(animate, content)
              : content}
          </g>
        );
      })}
    </svg>
  );
});
