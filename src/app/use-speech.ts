import { useEffect, useState } from "react";

function say(text: string, report: (error: unknown) => void) {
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
  msg.onerror = (e) => {
    if (!["canceled", "interrupted"].includes(e.error))
      report("Could not read the update aloud · " + e.error);
  };
  synth.speak(msg);
  return true;
}

export function useSpeech(report: (error: unknown) => void) {
  const [enabled, setEnabled] = useState(false);

  useEffect(() => {
    window.speechSynthesis?.getVoices();
  }, []);

  function toggle(latest?: string) {
    if (enabled) {
      setEnabled(false);
      window.speechSynthesis.cancel();
    } else {
      setEnabled(say(latest || "Speech is on.", report));
    }
  }

  return {
    enabled,
    toggle,
    announce: enabled ? (text: string) => say(text, report) : undefined,
  };
}
