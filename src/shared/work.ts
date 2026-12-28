import { z } from "zod";

export const thread = z.string().regex(/^[A-Za-z0-9_-]+$/);
const text = z.string().trim().min(1);
export const material = z.strictObject({
  title: text,
  body: text,
  source: z.string(),
  targets: z.array(text),
  previous: z.uuid().optional(),
});
export const heading = material.omit({ body: true }).extend({
  id: z.uuid(),
  author: thread,
  time: z.number(),
  origin: z.enum(["user", "voice", "agent"]),
});
export const memoryCommand = z.strictObject({
  action: z.enum(["search", "read", "remember"]),
  query: z.string().optional(),
  id: z.uuid().optional(),
  offset: z.number().int().nonnegative().optional(),
  entry: material.optional(),
});
export type MemoryCommand = z.infer<typeof memoryCommand>;
export type Material = z.infer<typeof material>;
export type Heading = z.infer<typeof heading>;

export const activity = z.strictObject({
  id: thread,
  title: text,
  status: text,
  step: z.string(),
  updatedAt: z.number(),
  targets: z.array(text),
});
export type Activity = z.infer<typeof activity>;
export const workspace = z.strictObject({
  tasks: z.array(activity),
  materials: z.array(heading),
});
export type Workspace = z.infer<typeof workspace>;
export const watchCommand = z.strictObject({
  board: thread,
  worker: thread,
  targets: z.array(text),
  watch: z.boolean(),
});
export const workRights = ["memory"] as const;
export type Rights = (typeof workRights)[number];
export const memorySource = (id: string) => "memory:" + id;
