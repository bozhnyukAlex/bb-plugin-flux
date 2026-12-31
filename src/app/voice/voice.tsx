import { useSdk } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState } from "react";

import type { Emit } from "../../shared/trace";
import { Button } from "../components/ui/button";
import { Icon } from "../components/ui/icon";
import { assertDictationTarget } from "../live/board-switch";
import { record, type Recording } from "./record";
import { Waveform } from "./waveform";

type Take =
  | { phase: "recording"; recording: Recording }
  | { phase: "starting" | "transcribing" | "sending" };

const labels = {
  starting: "Starting microphone…",
  recording: "Listening…",
  transcribing: "Transcribing…",
  sending: "Sending…",
};

export function useVoice(
  threadId: string,
  board: string,
  generation: number,
  visible: boolean,
  report: (error: unknown) => void,
  emit?: Emit,
  intent: number = generation,
) {
  const boardRef = useRef(board);
  boardRef.current = board;
  const generationRef = useRef(generation);
  generationRef.current = generation;
  const sdk = useSdk();
  const current = useRef<AbortController | null>(null);
  const [take, setTake] = useState<(Take & { title: string }) | null>(null);
  const [notice, notify] = useState<{ title: string; detail: string } | null>(
    null,
  );
  const listening = take?.phase === "starting" || take?.phase === "recording";

  useEffect(() => {
    if (!notice) return;
    const timeout = setTimeout(() => notify(null), 6500);
    return () => clearTimeout(timeout);
  }, [notice]);

  const cancel = useCallback(() => {
    current.current?.abort();
    current.current = null;
    setTake(null);
  }, []);

  useEffect(() => () => current.current?.abort(), []);
  useEffect(() => {
    if (!listening) return;
    function checkVisibility() {
      if (!visible || document.hidden) cancel();
    }
    checkVisibility();
    document.addEventListener("visibilitychange", checkVisibility);
    return () =>
      document.removeEventListener("visibilitychange", checkVisibility);
  }, [visible, listening, cancel]);
  const mounted = useRef({ board, generation, intent });
  useEffect(() => {
    if (
      mounted.current.board !== board ||
      mounted.current.generation !== generation ||
      mounted.current.intent !== intent
    ) {
      mounted.current = { board, generation, intent };
      if (current.current) {
        current.current.abort();
        current.current = null;
        setTake(null);
      }
    }
  }, [board, generation, intent]);

  async function start(title: string, context: string, onSent?: () => void) {
    if (current.current || !visible) return;
    report("");
    notify(null);
    const controller = new AbortController();
    const { signal } = controller;
    const operation = crypto.randomUUID();
    const started = performance.now();
    const sourceBoard = board;
    const sourceGeneration = generation;
    emit?.("dictation.started", { operation, target: title, context });
    signal.addEventListener(
      "abort",
      () => emit?.("dictation.cancelled", { operation }),
      { once: true },
    );
    current.current = controller;
    setTake({ title, phase: "starting" });
    try {
      const file = await record(signal, (recording) => {
        setTake({ title, phase: "recording", recording });
      });
      signal.throwIfAborted();
      setTake({ title, phase: "transcribing" });
      const processing = performance.now();
      emit?.("dictation.transcribing", {
        operation,
        durationMs: Math.round(processing - started),
      });
      const result = await sdk.system.transcribeVoice({ file, signal });
      signal.throwIfAborted();
      const text = result.text.trim();
      if (!text) throw Error("No speech detected. Please try again.");

      if (signal.aborted) throw Error("Dictation cancelled.");
      assertDictationTarget(
        boardRef.current,
        sourceBoard,
        generationRef.current,
        sourceGeneration,
      );
      setTake({ title, phase: "sending" });
      emit?.("dictation.transcribed", {
        operation,
        text,
        durationMs: Math.round(performance.now() - processing),
      });
      const response = await sdk.threads.send({
        threadId,
        mode: "queue-if-active",
        input: [
          { type: "text", text, mentions: [] },
          {
            type: "text",
            text: context + " Target map ID: " + sourceBoard + ".",
            visibility: "agent-only",
            mentions: [],
          },
        ],
      });
      const { delivery } = response;
      emit?.("dictation.delivery", {
        operation,
        state: delivery,
        ...(response.delivery === "sent"
          ? { messageSequence: response.messageSequence }
          : { queued: response.queuedMessage.id }),
      });
      if (signal.aborted) return;
      notify({
        title: delivery === "queued" ? "Queued" : "Sent",
        detail: text,
      });
      onSent?.();
    } catch (error) {
      if (!signal.aborted) {
        emit?.(
          "dictation.failed",
          {
            operation,
            error: error instanceof Error ? error.name : "Dictation failed",
          },
          "error",
        );
        report(error);
      }
    } finally {
      if (current.current === controller) {
        current.current = null;
        setTake(null);
      }
    }
  }

  return {
    take,
    listening,
    start,
    cancel,
    notice,
    notify,
    status: take && labels[take.phase],
  };
}

export function VoiceControls({
  take,
  start,
  cancel,
}: {
  take: Take | null;
  start: () => void;
  cancel: () => void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const recording = take?.phase === "recording" ? take.recording : undefined;
  const busy = !!take && !recording;
  const label = recording
    ? "Send voice request"
    : take
      ? labels[take.phase]
      : "Start voice input";
  return (
    <div className="flux-voice" data-recording={!!recording}>
      {take && take.phase !== "sending" && (
        <Button
          size="icon"
          variant="ghost"
          aria-label="Cancel voice input"
          onClick={() => {
            cancel();
            button.current?.focus({ preventScroll: true });
          }}
        >
          <Icon name="X" />
        </Button>
      )}
      {recording && <Waveform {...recording} />}
      <span title={label}>
        <Button
          className="flux-mic"
          ref={button}
          size="icon"
          aria-disabled={busy}
          aria-label={label}
          onClick={busy ? undefined : (recording?.finish ?? start)}
        >
          {busy ? (
            <span className="flux-voice-wait" />
          ) : (
            <Icon name={recording ? "ArrowUp" : "Mic"} />
          )}
        </Button>
      </span>
    </div>
  );
}
