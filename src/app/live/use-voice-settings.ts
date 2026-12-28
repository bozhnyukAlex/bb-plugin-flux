import {
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState } from "react";

import type { rpcContract } from "../../server";
import type { VoicePreferences } from "../../shared/voice-settings";

export const modelNames = {
  "gpt-realtime-2.1": "Realtime 2.1",
  "gpt-live-1.2": "GPT-Live 1.2",
};
export const modeNames = {
  audio: "Audio only",
  canvas: "Canvas",
  agents: "Canvas + BB",
};
export function voiceName(voice: string) {
  return voice[0].toUpperCase() + voice.slice(1);
}

export function useVoiceSettings(visible = true) {
  const rpc = useRpc<typeof rpcContract>();
  const connection = useRealtimeConnectionState();
  const [settings, set] = useState<{
    configured: boolean;
    preferences: VoicePreferences;
  }>();
  const [error, fail] = useState(false);
  const serial = useRef(0);
  const refresh = useCallback(async () => {
    if (!visible) return;
    const seq = ++serial.current;
    try {
      const result = await rpc.call("voiceSettings", null);
      if (seq === serial.current) {
        set(result);
        fail(false);
      }
    } catch {
      if (seq === serial.current) {
        set(undefined);
        fail(true);
      }
    }
  }, [visible, rpc]);
  useEffect(() => {
    void refresh();
  }, [refresh, connection]);
  useRealtime("voice-settings", refresh);
  return { settings, error, refresh };
}
