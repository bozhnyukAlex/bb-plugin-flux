import { z } from "zod";

// Scene data describes geometry only. SVG tags, references and styles belong to the renderer.
export const drawingId = z
  .string()
  .regex(/^[A-Za-z0-9_-]+$/, "Use ASCII letters, digits, _ or - for the ID.");
const coordinate = z.number().min(-10000).max(10000);
const size = z.number().positive().max(10000);
const alpha = z.number().min(0).max(1);
const point = z.tuple([coordinate, coordinate]);
const path = z
  .string()
  .trim()
  .min(5)
  .max(2048)
  .regex(
    /^[Mm][\s+\-.\d][MmLlHhVvCcSsQqTtAaZz\s+\-.,\d]+$/,
    'Use SVG path data, e.g. "M-60 0 Q0 -40 60 0", without markup.',
  );
const color = z.union([
  z.literal("accent"),
  z
    .string()
    .regex(
      /^#[\da-f]{6}([\da-f]{2})?$/i,
      'Use "accent", #RRGGBB or #RRGGBBAA.',
    ),
]);
const gradient = z.strictObject({
  kind: z.enum(["linear", "radial"]),
  from: color,
  to: color,
});
const paint = z.union([color, z.literal("none"), gradient]);
const style = z.strictObject({
  fill: paint.optional(),
  stroke: paint.optional(),
  strokeWidth: z.number().min(0).max(128).optional(),
  dash: z.array(size).min(1).max(12).optional(),
  opacity: alpha.optional(),
});
const position = { x: coordinate.optional(), y: coordinate.optional() };
const center = { cx: coordinate.optional(), cy: coordinate.optional() };
const duration = z.number().min(0.2).max(600);
const shape = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("symbol"),
    name: z.enum([
      "database",
      "service",
      "client",
      "compute",
      "function",
      "class",
    ]),
    ...position,
    size: size.optional(),
    fill: z.union([color, gradient]).optional(),
    opacity: alpha.optional(),
  }),
  z.strictObject({
    type: z.literal("flow"),
    d: path,
    stroke: color.optional(),
    strokeWidth: z.number().positive().max(128).optional(),
    duration: duration.optional(),
    count: z.int().min(1).max(8).optional(),
    opacity: alpha.optional(),
  }),
  style.extend({ type: z.literal("circle"), ...center, r: size }),
  style.extend({ type: z.literal("ellipse"), ...center, rx: size, ry: size }),
  style.extend({
    type: z.literal("rect"),
    ...position,
    width: size,
    height: size,
    rx: size.optional(),
  }),
  style.extend({
    type: z.literal("line"),
    x1: coordinate,
    y1: coordinate,
    x2: coordinate,
    y2: coordinate,
  }),
  style.extend({ type: z.literal("path"), d: path }),
  style.extend({
    type: z.literal("polyline"),
    points: z.array(point).min(2).max(128),
  }),
  style.extend({
    type: z.literal("polygon"),
    points: z.array(point).min(3).max(128),
  }),
  style.extend({
    type: z.literal("text"),
    ...position,
    text: z.string().min(1),
    size: z.number().min(4).max(256).optional(),
    anchor: z.enum(["start", "middle", "end"]).optional(),
    bold: z.boolean().optional(),
    mono: z.boolean().optional(),
  }),
]);
const timing = z.strictObject({
  duration,
  offset: z.number().min(0).max(600).optional(),
  smooth: z.boolean().optional(),
});
const factor = z.number().min(0).max(32);
const animation = z.discriminatedUnion("type", [
  timing.extend({
    type: z.literal("translate"),
    values: z.array(point).min(2).max(32),
  }),
  timing.extend({
    type: z.enum(["rotate", "dash"]),
    values: z.array(coordinate).min(2).max(32),
  }),
  timing.extend({
    type: z.literal("scale"),
    values: z.union([
      z.array(factor).min(2).max(32),
      z
        .array(z.tuple([factor, factor]))
        .min(2)
        .max(32),
    ]),
  }),
  timing.extend({
    type: z.literal("opacity"),
    values: z.array(alpha).min(2).max(32),
  }),
  timing.extend({
    type: z.literal("follow"),
    path,
    orient: z.boolean().optional(),
  }),
]);
const layer = z.strictObject({
  id: drawingId,
  ...position,
  rotate: z.number().optional(),
  shapes: z.array(shape).min(1),
  animations: z.array(animation).optional(),
});

export const cardFields = z
  .array(
    z.strictObject({
      name: z.string().trim().min(1),
      value: z.union([z.string(), z.number()]),
    }),
  )
  .refine(
    (list) => new Set(list.map((f) => f.name)).size === list.length,
    "Duplicate field name",
  );
export const vectorFields = {
  frame: z.enum(["card", "compact"]).optional(),
  fields: cardFields.optional(),
  kind: z.literal("vector"),
  width: z.int().min(16).max(4096),
  height: z.int().min(16).max(4096),
  layers: z
    .array(layer)
    .min(1)
    .superRefine((layers, ctx) => {
      if (new Set(layers.map((l) => l.id)).size !== layers.length)
        ctx.addIssue({
          code: "custom",
          message: "Layer IDs must be unique within a node",
        });
    }),
};
export type Shape = z.infer<typeof shape>;
export type Layer = z.infer<typeof layer>;
export type Animation = z.infer<typeof animation>;
export type Paint = z.infer<typeof paint>;
