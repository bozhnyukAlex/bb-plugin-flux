export const models = ["gpt-realtime-2.1", "gpt-live-1.2"] as const;
export const voices = ["marin", "cedar"] as const;
export const sampleRate = 24000;
export const frameSize = 480; // 20 ms per frame
export type Choice = {
  model: (typeof models)[number];
  voice: (typeof voices)[number];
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
  command: Command;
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
