import type { DrawingCommand } from "./annotations";
import type { DraftCommand } from "./scene";
import type { MemoryCommand, Rights, TaskCommand } from "./work";

export const models = ["gpt-realtime-2.1", "gpt-live-1.2"] as const;
// Built-in audio.output.voice IDs from the Realtime and Live session schemas.
const realtimeVoices = [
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
export const sampleRate = 24000;
export const frameSize = 480; // 20 ms per frame
export const mapAccess = ["map", "image", "after-draw", "on-warning"] as const;
export type Choice = {
  model: (typeof models)[number];
  voice: (typeof liveVoices)[number];
  work?: Rights;
  access?: (typeof mapAccess)[number];
};

export const actions = [
  "inspect",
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
  command:
    | Command
    | { action: "tasks"; edit: TaskCommand; request: string }
    | { action: "memory"; edit: MemoryCommand }
    | { action: "draw"; edit: DrawingCommand }
    | { action: "draft_map"; edit: DraftCommand };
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
  | { type: "audio"; pcm: string }
  | { type: "cut"; item: string; ms: number }
  | { type: "end" };

export type FromProvider =
  | CanvasRequest
  | { type: "ready" }
  | { type: "audio"; pcm: string; item?: string; pts?: number }
  | { type: "interrupt" }
  | { type: "error"; message: string };

export function allowsImages(access: Choice["access"]) {
  return (
    access === "image" || access === "after-draw" || access === "on-warning"
  );
}

export function changesDrawing(command: CanvasRequest["command"]) {
  return (
    (command.action === "draft_map" && command.edit.action === "update") ||
    (command.action === "draw" &&
      (command.edit.action === "put" || command.edit.action === "edit"))
  );
}

// A WebSocket drains FIFO. At most the audio sent since the last drain
// can be waiting. A large image alone must never trigger the voice guard.
export function audioBacklog() {
  let queued = 0;
  const bytesPerSecond = (sampleRate * 2 * 4) / 3; // PCM16 in Base64
  return (buffered: number) => {
    queued = Math.min(queued, buffered) + (frameSize * 2 * 4) / 3;
    return queued > 2 * bytesPerSecond;
  };
}
