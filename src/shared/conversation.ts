import type { DrawingCommand } from "./annotations";
import type { GraphEdit } from "./scene";
import type { MemoryCommand, Rights, TaskCommand } from "./work";

export const models = ["gpt-realtime-2.1", "gpt-live-1.2"] as const;
// Built-in audio.output.voice IDs from the Realtime and Live session schemas.
export const realtimeVoices = [
  "alloy",
  "ash",
  "ballad",
  "cedar",
  "coral",
  "echo",
  "marin",
  "sage",
  "shimmer",
  "verse",
] as const;
export const liveVoices = [
  ...realtimeVoices,
  "aabha",
  "bailin",
  "beacon",
  "bossa",
  "brise",
  "calandria",
  "cinder",
  "compas",
  "delta",
  "destello",
  "flitz",
  "gleam",
  "halo",
  "harema",
  "hornero",
  "juni",
  "lino",
  "luciernaga",
  "meridian",
  "nader",
  "nira",
  "noeul",
  "nuri",
  "orkun",
  "pearl",
  "quartz",
  "ripple",
  "sandeul",
  "senda",
  "shida",
  "sillage",
  "stone",
  "tanyang",
  "tempo",
  "vesper",
  "willow",
  "yaz",
  "yomna",
] as const;
const sortedLive = [...liveVoices].sort();
export function voicesFor(model: Choice["model"]): readonly Choice["voice"][] {
  return model === "gpt-live-1.2" ? sortedLive : realtimeVoices;
}

export type Choice = {
  model: (typeof models)[number];
  voice: (typeof liveVoices)[number];
  work?: Rights;
  access?: "map" | "on-warning";
};

export const actions = [
  "inspect",
  "review",
  "inside",
  "enter",
  "back",
  "fit",
  "focus",
  "choose",
  "point",
  "highlight",
  "spotlight",
  "compare",
  "trace",
  "clear",
  "pause",
  "resume",
  "replay",
  "previous",
  "next",
  "slower",
  "snapshot",
  "list",
  "switch",
] as const;
export type Command = {
  action: (typeof actions)[number];
  targets: string[];
  option: string;
};
export type CanvasRequest = {
  type: "command";
  id: string;
  version: number;
  boardId?: string;
  rev?: number;
  fromBoard?: string;
  fromGeneration?: number;
  fromOpening?: number;
  callId?: string;
  command:
    | Command
    | { action: "tasks"; edit: TaskCommand; request: string }
    | { action: "memory"; edit: MemoryCommand }
    | { action: "marks"; edit: DrawingCommand; more?: DrawingCommand[] }
    | { action: "graph"; edit: GraphEdit; marks?: DrawingCommand[] };
};
export type FromCanvas =
  | { type: "view"; version: number; text: string }
  | {
      type: "result";
      id: string;
      advanced?: number;
      text: string;
      image?: string;
    }
  | { type: "offer"; sdp: string; trace?: import("./trace").CallTrace }
  | { type: "connected" }
  | { type: "activity" }
  | { type: "end" };

export type FromProvider =
  | CanvasRequest
  | { type: "ready"; call?: string }
  | { type: "answer"; sdp: string }
  | { type: "interrupt" }
  | { type: "error"; message: string };

export function allowsImages(access: Choice["access"]) {
  return access === "on-warning";
}

export function changesDrawing(command: CanvasRequest["command"]) {
  return (
    (command.action === "graph" && command.edit.action === "update") ||
    (command.action === "marks" &&
      (command.edit.action === "put" || command.edit.action === "edit"))
  );
}
