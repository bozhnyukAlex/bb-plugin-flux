import { z } from "zod";

const name = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,39}$/);
const label = z.string().trim().min(1).max(64);
const text = z.string().max(80);
const operand = z.union([name, z.number()]);
const formula = z.tuple([z.enum(["+", "-", "*", "/"]), operand, operand]);
const values = z.record(z.string(), z.union([text, formula])).refine((v) => {
  const keys = Object.keys(v);
  return (
    keys.length > 0 &&
    keys.length <= 32 &&
    keys.every((k) => name.safeParse(k).success)
  );
}, "Expected 1–32 widget variables with simple names");
const field = z.strictObject({ label, bind: name });
const bound = z.int().min(-1000000).max(1000000);
const control = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("label"), label }),
  field.extend({ type: z.enum(["text", "number", "output"]) }),
  field.extend({ type: z.literal("slider"), min: bound, max: bound }),
  field.extend({ type: z.literal("toggle"), on: text, off: text }),
  field.extend({
    type: z.literal("select"),
    options: z.array(label).min(2).max(32),
  }),
  z.strictObject({ type: z.literal("button"), label, set: values }),
]);

export const widgetFields = {
  kind: z.literal("widget"),
  width: z.int().min(220).max(1600),
  initial: values,
  rows: z.array(z.array(control).min(1).max(6)).min(1).max(12),
  bindings: z
    .array(
      z.strictObject({
        target: z.string().regex(/^[a-zA-Z0-9_-]{1,48}$/),
        property: z.enum(["detail", "color", "label", "motion", "visible"]),
        bind: name,
      }),
    )
    .max(32)
    .optional(),
};
export type Values = z.infer<typeof values>;
export type Control = z.infer<typeof control>;
type Widget = z.infer<z.ZodObject<typeof widgetFields>>;

// Check the initial values and every possible button assignment, even if the
// panel isn't open. Formulas can only read scalar inputs, never other formulas.
export function widgetError(w: Widget, colors: string[], motions: string[]) {
  const choices = new Map(Object.entries(w.initial).map(([k, v]) => [k, [v]]));
  const fields = new Map<string, Control>();
  for (const row of w.rows) {
    if (w.width < 24 + row.length * 60) return "Row too wide for widget";
    for (const c of row) {
      if (c.type === "label") continue;
      if (c.type === "button") {
        for (const [k, v] of Object.entries(c.set)) {
          const values = choices.get(k);
          if (!values) return "Unknown variable " + k;
          values.push(v);
        }
        continue;
      }
      if (!choices.has(c.bind)) return "Unknown variable " + c.bind;
      if (c.type === "output") continue;
      if (fields.has(c.bind)) return "Multiple inputs for " + c.bind;
      fields.set(c.bind, c);
    }
  }
  for (const [k, values] of choices) {
    const field = fields.get(k);
    for (const v of values) {
      if (typeof v === "string") continue;
      if (field) return "Input cannot contain a formula: " + k;
      for (const operand of [v[1], v[2]]) {
        if (
          typeof operand === "string" &&
          !choices.get(operand)?.every((x) => typeof x === "string")
        )
          return "Expected a scalar operand: " + operand;
      }
    }
    // A constrained control also restricts what can reach a scene property.
    if (field?.type === "select" || field?.type === "toggle") {
      const options =
        field.type === "select" ? field.options : [field.on, field.off];
      if (
        new Set(options).size !== options.length ||
        values.some((v) => typeof v !== "string" || !options.includes(v))
      )
        return "Invalid options or value for " + k;
      choices.set(k, options);
    }
    if (
      field?.type === "slider" &&
      (field.min >= field.max ||
        values.some(
          (v) =>
            typeof v !== "string" ||
            !Number.isInteger(Number(v)) ||
            String(Number(v)) !== v ||
            Number(v) < field.min ||
            Number(v) > field.max,
        ))
    )
      return "Invalid slider range or value for " + k;
  }
  const allowed = {
    color: colors,
    motion: motions,
    visible: ["true", "false"],
  };
  for (const { bind, property } of w.bindings ?? []) {
    const candidates = choices.get(bind);
    if (!candidates) return "Unknown variable " + bind;
    if (property === "detail" || property === "label") continue;
    const field = fields.get(bind);
    if (
      (field && field.type !== "select" && field.type !== "toggle") ||
      candidates.some(
        (v) => typeof v !== "string" || !allowed[property].includes(v),
      )
    )
      return "Invalid " + property + " values for " + bind;
  }
}
