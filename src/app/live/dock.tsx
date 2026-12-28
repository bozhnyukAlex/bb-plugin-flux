import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState } from "react";

import type { rpcContract } from "../../server";
import {
  allowsImages,
  type Choice,
  models,
  voicesFor,
} from "../../shared/conversation";
import { Icon } from "../components/ui/icon";
import { Signal } from "./signal";
import type { Conversation } from "./use-conversation";

const names = {
  "gpt-realtime-2.1": "Realtime 2.1",
  "gpt-live-1.2": "GPT-Live 1.2",
};
function voiceName(voice: Choice["voice"]) {
  return voice[0].toUpperCase() + voice.slice(1);
}
type Preferences = Omit<Choice, "voice"> & {
  voices: Record<Choice["model"], Choice["voice"]>;
};
const states = {
  microphone: "Opening mic…",
  connecting: "Connecting…",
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

function Setup({
  choice,
  onChange,
  onStart,
  onClose,
  error,
  level,
}: {
  choice: Preferences;
  onChange: (choice: Preferences) => void;
  onStart: () => void;
  onClose: () => void;
  error: string;
  level: Conversation["level"];
}) {
  const voices = voicesFor(choice.model);
  const navigate = useBbNavigate();
  const rpc = useRpc<typeof rpcContract>();
  const [configured, setConfigured] = useState<boolean>();
  const [failed, setFailed] = useState(false);
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    let active = true;
    close.current?.focus({ preventScroll: true });
    void rpc.call("voiceConfigured", null).then(
      (value) => {
        if (active) setConfigured(value);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [rpc]);
  function settings() {
    onClose();
    navigate.experimental_toSettings();
  }
  return (
    <div className="flux-call-setup" role="dialog" aria-label="Voice mode">
      <button
        type="button"
        className="flux-call-icon flux-call-close"
        ref={close}
        aria-label="Close voice setup"
        onClick={onClose}
      >
        <Icon name="X" />
      </button>
      <div className="flux-call-intro">
        <Signal level={level} />
        <div>
          <h3>Voice mode</h3>
          <span>Talk naturally. Interrupt anytime.</span>
        </div>
      </div>
      <div className="flux-call-choices">
        <label>
          OpenAI model
          <select
            value={choice.model}
            onChange={(e) =>
              onChange({
                ...choice,
                model: models[e.currentTarget.selectedIndex],
              })
            }
          >
            {models.map((m) => (
              <option key={m} value={m}>
                {names[m]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Voice
          <select
            value={choice.voices[choice.model]}
            onChange={(e) =>
              onChange({
                ...choice,
                voices: {
                  ...choice.voices,
                  [choice.model]: voices[e.currentTarget.selectedIndex],
                },
              })
            }
          >
            {voices.map((v) => (
              <option key={v} value={v}>
                {voiceName(v)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="flux-call-access">
        <label>
          <input
            type="checkbox"
            checked={!!choice.access}
            onChange={(e) =>
              onChange(
                e.currentTarget.checked
                  ? { ...choice, access: "map" }
                  : { voices: choice.voices, model: choice.model },
              )
            }
          />
          Share map and enable voice controls
        </label>
        {choice.access && (
          <label>
            <input
              type="checkbox"
              checked={allowsImages(choice.access)}
              onChange={(e) =>
                onChange({
                  ...choice,
                  access: e.currentTarget.checked ? "image" : "map",
                })
              }
            />
            Allow map snapshots
          </label>
        )}
        {choice.access && (
          <label>
            <input
              type="checkbox"
              checked={!!choice.work}
              onChange={(e) =>
                onChange(
                  e.currentTarget.checked
                    ? { ...choice, work: "memory" }
                    : {
                        model: choice.model,
                        voices: choice.voices,
                        access: choice.access,
                      },
                )
              }
            />
            Read and save map memory
          </label>
        )}
        {choice.work && (
          <label>
            <input
              type="checkbox"
              checked={choice.work === "agents"}
              onChange={(e) =>
                onChange({
                  ...choice,
                  work: e.currentTarget.checked ? "agents" : "memory",
                })
              }
            />
            Share task status and delegate to BB
          </label>
        )}
        {allowsImages(choice.access) && (
          <label className="flux-call-policy">
            Send snapshots
            <select
              value={choice.access}
              onChange={(e) =>
                onChange({
                  ...choice,
                  access: e.currentTarget.value as Choice["access"],
                })
              }
            >
              <option value="image">Only on request</option>
              <option value="after-draw">Also after every draw or edit</option>
              <option value="on-warning">Also on drawing warnings</option>
            </select>
          </label>
        )}
      </div>
      <p>
        OpenAI processes call audio and bills your API project.{" "}
        {choice.access ? (
          <>
            {choice.work === "agents" &&
              "BB agents work in this environment with project access and continue after you hang up. "}
            Shares map text, links, scenarios, selection and drawings. Drafts
            stay in this tab until you confirm saving. Excludes BB chat, web
            pages and form input.{" "}
            {choice.model === "gpt-live-1.2" &&
              "Map tools also use billed GPT-6 Luna calls."}
          </>
        ) : (
          "Flux keeps the map and BB chat out of the call."
        )}
      </p>
      {(error || failed) && (
        <div role="alert">
          {failed ? "Could not read Flux settings." : error}
        </div>
      )}
      {configured === false ? (
        <div className="flux-call-key">
          <Icon name="Key" />
          <span>
            Add an{" "}
            <a
              href="https://platform.openai.com/api-keys"
              target="_blank"
              rel="noreferrer"
            >
              OpenAI API key
            </a>{" "}
            in Flux settings to start.
          </span>
        </div>
      ) : null}
      <button
        type="button"
        disabled={configured === undefined && !failed}
        className="flux-call-start"
        onClick={configured ? onStart : settings}
      >
        <Icon name={configured ? "Wave" : "Settings"} />
        {configured
          ? "Start conversation"
          : configured === undefined && !failed
            ? "Checking setup…"
            : "Open Flux settings"}
      </button>
      {configured && error && (
        <button type="button" className="flux-call-settings" onClick={settings}>
          Open Flux settings
        </button>
      )}
    </div>
  );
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
  const [setup, setSetup] = useState(false);
  const [preferences, choose] = useState<Preferences>({
    model: models[0],
    voices: { "gpt-realtime-2.1": "marin", "gpt-live-1.2": "marin" },
  });
  const { voices, ...settings } = preferences;
  const choice: Choice = { ...settings, voice: voices[settings.model] };
  const host = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const end = useRef<HTMLButtonElement>(null);
  const open = setup || !!call.error;
  const { stop, active } = call;
  const close = useCallback(() => {
    setSetup(false);
    stop();
    requestAnimationFrame(() =>
      trigger.current?.focus({ preventScroll: true }),
    );
  }, [stop]);
  useEffect(() => {
    if (!visible) {
      setSetup(false);
      return;
    }
    if (active) {
      end.current?.focus({ preventScroll: true });
      return;
    }
    if (!open) return;
    function outside(e: PointerEvent) {
      if (!host.current?.contains(e.target as Node)) {
        setSetup(false);
        stop();
      }
    }
    function escape(e: KeyboardEvent) {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.stopPropagation();
      e.preventDefault();
      close();
    }
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape, true);
    };
  }, [open, active, stop, visible, close]);

  const micPaused = call.muted && call.phase === "listening";
  const status = micPaused ? "Mic muted" : states[call.phase];
  if (!visible) return null;
  if (active)
    return (
      <div className="flux-call-running" data-phase={call.phase}>
        <Signal level={call.level} paused={micPaused} />
        <div className="flux-call-state">
          <strong role="status">{status}</strong>
          <small>
            {voiceName(choice.voice)} · {names[choice.model]}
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
  return (
    <div className="flux-call" ref={host}>
      <button
        ref={trigger}
        className="flux-call-trigger"
        type="button"
        aria-label="Voice mode"
        title="Voice mode"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => (open ? close() : setSetup(true))}
      >
        <Icon name="Wave" />
        <span>Voice</span>
      </button>
      {open && (
        <Setup
          choice={preferences}
          onChange={choose}
          onStart={() => {
            onStart();
            setSetup(false);
            void call.start(choice);
          }}
          onClose={close}
          error={call.error}
          level={call.level}
        />
      )}
    </div>
  );
}
