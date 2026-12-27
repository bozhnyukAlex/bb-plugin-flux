export const models = ["gpt-realtime-2.1", "gpt-live-1.2"] as const;
export const voices = ["marin", "cedar"] as const;
export const sampleRate = 24000;
export const frameSize = 480; // 20 ms per frame
export type Choice = {
  model: (typeof models)[number];
  voice: (typeof voices)[number];
};

export type FromCanvas =
  | { type: "audio"; pcm: string }
  | { type: "cut"; item: string; ms: number }
  | { type: "end" };

export type FromProvider =
  | { type: "ready" }
  | { type: "audio"; pcm: string; item?: string; pts?: number }
  | { type: "interrupt" }
  | { type: "error"; message: string };
