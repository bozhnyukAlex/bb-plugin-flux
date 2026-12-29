import {
  barHeight,
  gap,
  rowHeight,
  widgetHeight,
} from "../../shared/layout/widget";
import type { WidgetNode } from "../../shared/scene";
import type { Control, Values } from "../../shared/widget";
import { shorten } from "../canvas/labels";
import { colors, ink } from "../canvas/palette";
import { Tool } from "../components/tool";
import { Button } from "../components/ui/button";
import { display } from "./state";

type Props = {
  node: WidgetNode;
  active: boolean;
  values: Values;
  update: (change?: Values) => void;
};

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
        <input
          type="checkbox"
          checked={value === c.on}
          onChange={(e) => change(e.currentTarget.checked ? c.on : c.off)}
        />
        <span>{c.label}</span>
      </label>
    );
  return (
    <label>
      <span>
        {c.label}
        {c.type === "slider" && " · " + value}
      </span>
      {c.type === "slider" ? (
        <input
          type="range"
          min={c.min}
          max={c.max}
          value={value}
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
          value={value}
          onChange={(e) => change(e.currentTarget.value)}
        />
      )}
    </label>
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
        <div className="flux-widget" style={{ color: accent }}>
          <div className="flux-widget-bar" style={{ height: barHeight }}>
            <span aria-hidden="true">⠿</span>
            <strong title={n.title}>{n.title}</strong>
            <Tool icon="Reload" title="Reset widget" action={() => update()} />
          </div>
          <div className="flux-widget-body" style={{ padding: gap, gap }}>
            {n.rows.map((row, i) => (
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
      </foreignObject>
    </g>
  );
}
