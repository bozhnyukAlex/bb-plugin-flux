import { useRpc } from "@get-bb/plugin-sdk/app";
import { type ReactNode, useState } from "react";

import type { rpcContract } from "../../server";
import { models, voicesFor } from "../../shared/conversation";
import { modes, type VoicePreferences } from "../../shared/voice-settings";
import { Button } from "../components/ui/button";
import {
  modelNames,
  modeNames,
  useVoiceSettings,
  voiceName,
} from "./use-voice-settings";

const descriptions = {
  audio:
    "OpenAI receives call audio only. Flux keeps the canvas, memory and BB tasks private.",
  canvas:
    "Share the map, memory and linked task status with OpenAI. The assistant can navigate, edit the shared map and save notes. It cannot run BB agents.",
  agents:
    "Share the map, memory and linked task status with OpenAI. The assistant can draw, save notes and start, message or stop BB agents. Agents have project access and can keep working after you hang up.",
};

// Match BB's settings list layout, including stacked controls in narrow windows.
function Row({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <div className="flux-setting" role="listitem">
      <div>
        <div className="text-sm font-medium text-foreground">{title}</div>
        <div className="mt-0.5 text-xs leading-snug text-subtle-foreground">
          {description}
        </div>
      </div>
      {children}
    </div>
  );
}

export default function VoiceSettings() {
  const { settings, error, refresh } = useVoiceSettings();
  const rpc = useRpc<typeof rpcContract>();
  const [pending, setPending] = useState<VoicePreferences>();
  const [executor, setExecutor] = useState<string>();
  const [failed, fail] = useState(false);

  async function save(next: VoicePreferences) {
    setPending(next);
    fail(false);
    try {
      await rpc.call("saveVoiceSettings", next);
    } catch {
      fail(true);
    } finally {
      await refresh();
      setPending(undefined);
    }
  }
  if (error)
    return (
      <div role="alert">
        Could not load voice settings.{" "}
        <Button variant="outline" size="sm" onClick={refresh}>
          Try again
        </Button>
      </div>
    );
  if (!settings) return <p role="status">Loading voice settings…</p>;
  const prefs = pending ?? settings.preferences;
  const { model, voices, mode, snapshots } = prefs;
  const options = voicesFor(model);
  const audioOnly = mode === "audio";
  return (
    <fieldset
      className="flux-settings rounded-lg border border-border bg-card"
      disabled={!!pending}
      aria-busy={!!pending}
    >
      <div
        role="list"
        aria-label="Voice settings"
        className="divide-y divide-border"
      >
        <Row
          title="OpenAI model"
          description={
            model === "gpt-live-1.2"
              ? "GPT-Live uses separately billed calls to the selected executor for canvas tools."
              : "Realtime uses canvas tools directly."
          }
        >
          <select
            aria-label="OpenAI model"
            value={model}
            onChange={(e) =>
              void save({
                ...prefs,
                model: models[e.currentTarget.selectedIndex],
              })
            }
          >
            {models.map((m) => (
              <option key={m} value={m}>
                {modelNames[m]}
              </option>
            ))}
          </select>
        </Row>
        {model === "gpt-live-1.2" && (
          <>
            <Row
              title="Executor model"
              description="OpenAI model ID for canvas tools. Applied on the next GPT-Live call."
            >
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (executor?.trim())
                    void save({ ...prefs, executor: executor.trim() }).then(
                      () => setExecutor(undefined),
                    );
                }}
              >
                <input
                  type="text"
                  aria-label="Executor model"
                  value={executor ?? prefs.executor}
                  required
                  pattern="[A-Za-z0-9][A-Za-z0-9._:\-]*"
                  onChange={(e) => setExecutor(e.target.value)}
                />
                {executor !== undefined && (
                  <Button size="sm" type="submit">
                    Save model
                  </Button>
                )}
              </form>
            </Row>
            <Row
              title="Parallel tool calls"
              description="Run tools from the same GPT-Live response concurrently, including edits."
            >
              <input
                type="checkbox"
                role="switch"
                aria-label="Parallel tool calls"
                checked={prefs.parallel}
                onChange={(e) =>
                  void save({ ...prefs, parallel: e.target.checked })
                }
              />
            </Row>
          </>
        )}
        <Row
          title="Voice"
          description="Flux remembers a separate voice for each model."
        >
          <select
            aria-label="Voice"
            value={voices[model]}
            onChange={(e) =>
              void save({
                ...prefs,
                voices: {
                  ...voices,
                  [model]: options[e.currentTarget.selectedIndex],
                },
              })
            }
          >
            {options.map((v) => (
              <option key={v} value={v}>
                {voiceName(v)}
              </option>
            ))}
          </select>
        </Row>
        <div className="flux-setting-mode" role="listitem">
          <div className="text-sm font-medium text-foreground">Call mode</div>
          <div className="flux-modes" role="group" aria-label="Call mode">
            {modes.map((m) => (
              <button
                type="button"
                key={m}
                aria-pressed={mode === m}
                onClick={() => {
                  if (mode !== m) void save({ ...prefs, mode: m });
                }}
              >
                {modeNames[m]}
              </button>
            ))}
          </div>
          <p
            aria-live="polite"
            className="text-xs leading-snug text-subtle-foreground"
          >
            {descriptions[mode]}
          </p>
        </div>
        <Row
          title="Allow canvas snapshots"
          description={
            audioOnly
              ? "Choose a canvas mode to share images."
              : "Send the visible canvas to OpenAI when the assistant requests an image or Flux detects a drawing issue."
          }
        >
          <input
            type="checkbox"
            role="switch"
            aria-label="Allow canvas snapshots"
            checked={!audioOnly && snapshots}
            disabled={audioOnly}
            onChange={(e) =>
              void save({ ...prefs, snapshots: e.currentTarget.checked })
            }
          />
        </Row>
      </div>
      {failed && (
        <p role="alert" className="text-sm text-destructive-text">
          Could not confirm the change. Check the saved settings and try again.
        </p>
      )}
    </fieldset>
  );
}
