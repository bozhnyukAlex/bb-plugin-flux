import type { DrawingCommand } from "./annotations";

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
export type Choice = {
  model: (typeof models)[number];
  voice: (typeof liveVoices)[number];
  access?: "map" | "image";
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
  command: Command | { action: "draw"; edit: DrawingCommand };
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
