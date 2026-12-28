import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import { useEffect, useRef, useState } from "react";

import { allowsImages, type Choice } from "../../shared/conversation";
import { voiceChoice } from "../../shared/voice-settings";
import { Icon } from "../components/ui/icon";
import { Signal } from "./signal";
import type { Conversation } from "./use-conversation";
import {
  modelNames,
  modeNames,
  useVoiceSettings,
  voiceName,
} from "./use-voice-settings";

const states = {
  microphone: "Opening mic…",
  connecting: "Connecting…",
  reconnecting: "Reconnecting…",
  listening: "Listening",
  speaking: "Speaking",
  off: "Voice mode",
};
function Clock({ start }: { start: number }) {
  const ref = useRef<HTMLTimeElement>(null);
  useEffect(() => {
    function tick() {
      const sec = Math.floor((Date.now() - start) / 1000);
      if (ref.current)
        ref.current.textContent =
          Math.floor(sec / 60) + ":" + String(sec % 60).padStart(2, "0");
    }
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [start]);
  return <time ref={ref} />;
}

export function ConversationDock({
  call,
  visible,
  onStart,
}: {
  call: Conversation;
  visible: boolean;
  onStart: () => void;
}) {
  const navigate = useBbNavigate();
  const { settings, error, refresh } = useVoiceSettings(visible);
  const [choice, choose] = useState<Choice>();
  const trigger = useRef<HTMLButtonElement>(null);
  const end = useRef<HTMLButtonElement>(null);
  const { stop, active } = call;
  function close() {
    stop();
    requestAnimationFrame(() =>
      trigger.current?.focus({ preventScroll: true }),
    );
  }
  useEffect(() => {
    if (active) end.current?.focus({ preventScroll: true });
  }, [active]);
  useEffect(() => {
    if (call.error) void refresh();
  }, [call.error, refresh]);

  const micPaused = call.muted && call.phase === "listening";
  const status = micPaused ? "Mic muted" : states[call.phase];
  if (!visible) return null;
  if (call.active && choice)
    return (
      <div className="flux-call-running" data-phase={call.phase}>
        <Signal level={call.level} paused={micPaused} />
        <div className="flux-call-state">
          <strong role="status">{status}</strong>
          <small>
            {voiceName(choice.voice)} · {modelNames[choice.model]}
          </small>
        </div>
        {call.started > 0 && <Clock start={call.started} />}
        <button
          type="button"
          className="flux-call-icon"
          disabled={!call.started}
          aria-label={call.muted ? "Unmute microphone" : "Mute microphone"}
          aria-pressed={call.muted}
          title={call.muted ? "Unmute" : "Mute"}
          onClick={call.toggleMute}
        >
          <Icon name={call.muted ? "MicOff" : "Mic"} />
        </button>
        <button
          type="button"
          ref={end}
          className="flux-call-icon flux-call-end"
          aria-label="End conversation"
          title="End conversation"
          onClick={close}
        >
          <Icon name="HangUp" />
        </button>
      </div>
    );
  const openSettings = () => navigate.experimental_toSettings();
  const next = settings?.configured
    ? voiceChoice(settings.preferences)
    : undefined;
  let label = "…";
  let title = "Loading voice settings…";
  if (error) {
    label = "Retry";
    title = "Could not load voice settings. Click to retry.";
  } else if (settings && next) {
    label = modeNames[settings.preferences.mode];
    title = [
      "Start voice call",
      label,
      modelNames[next.model],
      voiceName(next.voice),
    ].join(" · ");
    if (allowsImages(next.access)) title += " · Snapshots enabled";
  } else if (settings) {
    label = "Set up";
    title = "Set up your OpenAI API key in Flux settings";
  }
  return (
    <div className="flux-call">
      <button
        ref={trigger}
        className="flux-call-trigger"
        type="button"
        aria-label={"Voice mode · " + label}
        disabled={!settings && !error}
        title={title}
        onClick={() => {
          if (error) return void refresh();
          if (!next) return openSettings();
          choose(next);
          onStart();
          void call.start(next);
        }}
      >
        <Icon name="Wave" />
        <span className="flux-call-label">Voice</span>
        <span className="flux-call-mode">{label}</span>
      </button>
      <button
        className="flux-call-icon flux-call-gear"
        type="button"
        aria-label="Open Flux settings"
        title="Open Flux settings"
        onClick={openSettings}
      >
        <Icon name="Settings" />
      </button>
      {call.error && (
        <div role="alert" className="flux-call-error">
          {call.error}
          <button
            type="button"
            className="flux-call-icon"
            aria-label="Dismiss voice error"
            onClick={close}
          >
            <Icon name="X" />
          </button>
        </div>
      )}
    </div>
  );
}
