import type { CSSProperties } from "react";

import {
  barHeight,
  gap,
  rowHeight,
  widgetHeight,
} from "../../shared/layout/widget";
import { display } from "../../shared/presentation";
import type { WidgetNode } from "../../shared/scene";
import type { Control, Values } from "../../shared/widget";
import { shorten } from "../canvas/labels";
import { colors, ink } from "../canvas/palette";
import { Tool } from "../components/tool";
import { Button } from "../components/ui/button";

type Props = {
  node: WidgetNode;
  active: boolean;
  values: Values;
  update: (change?: Values) => void;
};

export function FieldIcon({ type }: { type: "number" | "select" }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="24"
      height="24"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2.3"
    >
      <path
        d={
          type === "number"
            ? "M10 3L6 21M18 3L14 21M4 9H21M3 15H20"
            : "M5 9L12 16L19 9"
        }
      />
    </svg>
  );
}

function Field({
  control: c,
  values,
  update,
}: Pick<Props, "values" | "update"> & { control: Control }) {
  if (c.type === "label")
    return (
      <span className="flux-widget-label" title={c.label}>
        {c.label}
      </span>
    );
  if (c.type === "button") {
    const pressed = Object.entries(c.set).every(
      ([key, v]) => JSON.stringify(values[key]) === JSON.stringify(v),
    );
    return (
      <Button
        type="button"
        variant="outline"
        aria-pressed={pressed}
        onClick={() => update(c.set)}
      >
        <span>{c.label}</span>
      </Button>
    );
  }
  const value = display(values, c.bind);
  const change = (next: string) => update({ [c.bind]: next });
  if (c.type === "output")
    return (
      <div className="flux-widget-output">
        <span>{c.label}</span>
        <output
          aria-label={c.label}
          data-long={value.length > 12}
          title={value}
        >
          {value}
        </output>
      </div>
    );
  if (c.type === "toggle")
    return (
      <label className="flux-widget-toggle">
        <span>{c.label}</span>
        <input
          type="checkbox"
          checked={value === c.on}
          onChange={(e) => change(e.currentTarget.checked ? c.on : c.off)}
        />
      </label>
    );
  return (
    <label data-control={c.type}>
      <span>
        {c.label}
        {c.type === "slider" && <b aria-hidden="true">{value}</b>}
      </span>
      {(c.type === "number" || c.type === "select") && (
        <FieldIcon type={c.type} />
      )}
      {c.type === "slider" ? (
        <input
          type="range"
          min={c.min}
          max={c.max}
          value={value}
          style={
            {
              "--position":
                ((Number(value) - c.min) / (c.max - c.min)) * 100 + "%",
            } as CSSProperties
          }
          aria-label={c.label}
          onChange={(e) => change(e.currentTarget.value)}
        />
      ) : c.type === "select" ? (
        <select value={value} onChange={(e) => change(e.currentTarget.value)}>
          {c.options.map((option) => (
            <option key={option}>{option}</option>
          ))}
        </select>
      ) : (
        <input
          type="text"
          inputMode={c.type === "number" ? "decimal" : "text"}
          autoComplete="off"
          spellCheck={false}
          placeholder={c.type === "text" ? "Aa" : undefined}
          value={value}
          onChange={(e) => change(e.currentTarget.value)}
        />
      )}
    </label>
  );
}

export function WidgetPanel({
  node,
  values,
  update,
  editing = false,
}: Omit<Props, "active"> & { editing?: boolean }) {
  const accent = colors[node.color];
  return (
    <div
      className="flux-widget"
      style={{ "--accent": accent } as CSSProperties}
    >
      <div className="flux-widget-bar" style={{ height: barHeight }}>
        {!editing && (
          <svg width="12" height="18" aria-hidden="true" fill="currentColor">
            {[4, 9, 14].map((y) => (
              <g key={y}>
                <circle cx="3" cy={y} r="1.3" />
                <circle cx="8" cy={y} r="1.3" />
              </g>
            ))}
          </svg>
        )}
        <strong title={node.title}>
          {editing ? "Initial values" : node.title}
        </strong>
        <Tool icon="Reload" title="Reset widget" action={() => update()} />
      </div>
      <div className="flux-widget-body" style={{ padding: gap, gap }}>
        {node.rows.map((row, i) => (
          <div
            className="flux-widget-row"
            key={i}
            style={{ height: rowHeight(row), gap }}
          >
            {row.map((c, j) => (
              <Field key={j} control={c} values={values} update={update} />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

export function Widget({ node: n, active, values, update }: Props) {
  const width = n.width,
    height = widgetHeight(n);
  const accent = colors[n.color];
  const maxChars = Math.floor((width - 28) / 8);
  return (
    <g transform={`translate(${-width / 2} ${-height / 2})`}>
      <rect
        x={-1}
        y={-1}
        width={width + 2}
        height={height + 2}
        rx={15}
        stroke={accent}
        strokeWidth={active ? 3 : 1.5}
        strokeOpacity={active ? 1 : 0.6}
        fill="#0e1723"
      />
      {/* The snapshot retains the form labels, never the entered values. */}
      <g aria-hidden="true" textAnchor="middle" fill={ink} fontSize={14}>
        <text x={width / 2} y={28} fill={accent} fontWeight={600}>
          {shorten(n.title, maxChars)}
        </text>
        {n.rows.map((row, i) => (
          <text
            key={i}
            x={width / 2}
            y={
              barHeight + ((height - barHeight) * (i + 0.5)) / n.rows.length + 5
            }
          >
            {shorten(row.map((c) => c.label).join("  ·  "), maxChars)}
          </text>
        ))}
      </g>
      <foreignObject width={width} height={height}>
        <WidgetPanel node={n} values={values} update={update} />
      </foreignObject>
    </g>
  );
}
