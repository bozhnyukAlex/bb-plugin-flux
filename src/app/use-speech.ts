import { useEffect, useState } from "react";

import type { Emit } from "../shared/trace";
function say(text: string, report: (error: unknown) => void, emit?: Emit) {
  const synth = window.speechSynthesis;
  const voice = synth
    ?.getVoices()
    .find((v) => v.localService && /^en([-_]|$)/i.test(v.lang));
  if (!voice) {
    report("BB could not find a local English voice.");
    return false;
  }
  const msg = new SpeechSynthesisUtterance(text);
  msg.voice = voice;
  msg.lang = voice.lang;
  msg.onstart = () => emit?.("readAloud", { text });
  msg.onend = (e) =>
    emit?.("readEnd", { durationMs: Math.round(e.elapsedTime * 1000) });
  msg.onerror = (e) => {
    emit?.("readStopped", { reason: e.error }, "warning");
    if (!["canceled", "interrupted"].includes(e.error))
      report("Could not read the update aloud · " + e.error);
  };
  synth.speak(msg);
  return true;
}

export function useSpeech(report: (error: unknown) => void, emit?: Emit) {
  const [enabled, setEnabled] = useState(false);

  useEffect(() => {
    window.speechSynthesis?.getVoices();
  }, []);

  function toggle(latest?: string) {
    if (enabled) {
      setEnabled(false);
      window.speechSynthesis.cancel();
    } else {
      setEnabled(say(latest || "Speech is on.", report, emit));
    }
  }

  return {
    enabled,
    toggle,
    announce: enabled ? (text: string) => say(text, report, emit) : undefined,
  };
}
