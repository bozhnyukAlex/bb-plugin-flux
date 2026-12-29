import { z } from "zod";

import {
  type Choice,
  liveVoices,
  models,
  realtimeVoices,
} from "./conversation";

export const modes = ["audio", "canvas", "agents"] as const;
export const voicePreferences = z.strictObject({
  model: z.enum(models),
  voices: z.strictObject({
    "gpt-realtime-2.1": z.enum(realtimeVoices),
    "gpt-live-1.2": z.enum(liveVoices),
  }),
  mode: z.enum(modes),
  snapshots: z.boolean(),
  executor: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/)
    .default("gpt-6-luna"),
  parallel: z.boolean().default(true),
});
export type VoicePreferences = z.infer<typeof voicePreferences>;
export const defaultPreferences: VoicePreferences = {
  model: models[0],
  voices: { "gpt-realtime-2.1": "marin", "gpt-live-1.2": "marin" },
  mode: "audio",
  snapshots: false,
  executor: "gpt-6-luna",
  parallel: true,
};

export function voiceChoice({
  model,
  voices,
  mode,
  snapshots,
}: VoicePreferences): Choice {
  const audio = { model, voice: voices[model] };
  if (mode === "audio") return audio;
  return {
    ...audio,
    access: snapshots ? "on-warning" : "map",
    work: mode === "agents" ? "agents" : "memory",
  };
}
