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
  run: z.uuid().optional(),
  final: z.boolean().optional(),
  previous: z.uuid().optional(),
  versions: z.number().int().positive().optional(),
  head: z.uuid().optional(),
  time: z.number(),
  origin: z.enum(["user", "voice", "agent"]),
});
export const memoryCommand = z.strictObject({
  action: z.enum(["search", "read", "remember", "versions"]),
  query: z.string().optional(),
  run: z.uuid().optional(),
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
  run: z.uuid().optional(),
  bound: z.boolean().optional(),
  outcome: z.string().optional(),
  materialId: z.uuid().optional(),
  initiator: thread.optional(),
  updatedAt: z.number(),
  targets: z.array(text),
});
export type Activity = z.infer<typeof activity>;
export function publicTask({
  run,
  title,
  status,
  outcome,
  materialId,
  targets,
}: Activity) {
  return { run, title, status, outcome, materialId, targets };
}
export const workspace = z.strictObject({
  tasks: z.array(activity),
  materials: z.array(heading),
  event: z.number().int().nonnegative(),
});
export type Workspace = z.infer<typeof workspace>;
export const watchCommand = z.strictObject({
  thread,
  board: thread,
  worker: thread,
  targets: z.array(text),
  watch: z.boolean(),
});
export type Rights = "memory" | "agents";
export const memorySource = (id: string) => "memory:" + id;

export const taskCommand = z.strictObject({
  action: z.enum(["list", "start", "send_message", "stop"]),
  run: z.uuid().optional(),
  title: text.optional(),
  prompt: text.optional(),
  targets: z.array(text).optional(),
});
export type TaskCommand = z.infer<typeof taskCommand>;
export const taskRequest = z.strictObject({
  thread,
  board: thread,
  request: text,
  command: taskCommand,
});
export const taskResult = z.strictObject({
  boardId: thread,
  run: z.uuid().optional(),
  state: text.optional(),
  tasks: z.array(activity).optional(),
});
