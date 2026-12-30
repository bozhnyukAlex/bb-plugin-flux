import { z } from "zod";

import { thread } from "./work";

export const traceKey = z.strictObject({ board: thread, session: z.uuid() });
export const recording = traceKey.extend({ panel: z.uuid() });
export const callTrace = recording.extend({ call: z.uuid() });
export type Recording = z.infer<typeof recording>;
export type CallTrace = z.infer<typeof callTrace>;

export const severity = z.enum(["info", "warning", "error"]);
export type Severity = z.infer<typeof severity>;
export type Emit = (
  name: string,
  data?: object,
  level?: Severity,
  png?: string,
) => void;

export const traceSession = z.object({
  id: z.uuid(),
  started: z.number(),
  ended: z.number().nullable(),
  reason: z.string().nullable(),
  bytes: z.number(),
  events: z.number(),
  panel: z.uuid().nullable(),
});
export type TraceSession = z.infer<typeof traceSession>;
export const traceRow = z.object({
  seq: z.number(),
  at: z.number(),
  name: z.string(),
  level: severity,
  image: z.boolean(),
  summary: z.string(),
  worker: z.string().nullable(),
  command: z.string().nullable(),
  callId: z.string().nullable(),
  duration: z.number().nullable(),
  run: z.string().nullable(),
  operation: z.string().nullable(),
  call: z.string().nullable(),
  response: z.string().nullable(),
  material: z.string().nullable(),
  capturedAt: z.number().nullable(),
});
export type TraceRow = z.infer<typeof traceRow>;
export const traceQuery = traceKey.extend({
  after: z.number().int().nonnegative().default(0),
  errors: z.boolean().default(false),
});
export const eventQuery = traceKey.extend({ seq: z.number().int().positive() });
export const traceDetail = traceRow.extend({
  data: z.record(z.string(), z.unknown()),
});
export type TraceDetail = z.infer<typeof traceDetail>;
export const panelEvent = recording.extend({
  name: z
    .string()
    .regex(/^[a-zA-Z.]+$/)
    .max(64),
  at: z.number(),
  order: z.int().positive(),
  data: z.record(z.string(), z.unknown()),
  level: severity,
  png: z
    .string()
    .max(8000000)
    .regex(/^iVBORw0KGgo[A-Za-z0-9+/=]+$/)
    .optional(),
});
