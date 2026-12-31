// Adapted from Steve Frost's bb-plugin-voice-mode v0.4.1 (MIT).
// See THIRD_PARTY_NOTICES.md for copyright and permission.
import { experimental_usePluginId, useRpc } from "@get-bb/plugin-sdk/app";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import type { rpcContract } from "../../server";
import type { BoardSwitchGuard, BoardSwitchResult } from "../../shared/boards";
import {
  type Choice,
  type FromCanvas,
  type FromProvider,
} from "../../shared/conversation";
import type { Emit } from "../../shared/trace";
import { publicTask } from "../../shared/work";
import type { Trace } from "../trace/use-trace";
import { openAudio } from "./audio";
import { CanvasChannel } from "./channel";

type Phase =
  | "off"
  | "microphone"
  | "connecting"
  | "reconnecting"
  | "listening"
  | "speaking";

function endpoint(id: string, choice: Choice, thread: string, panel?: string) {
  const url = new URL(
    "/api/v1/plugins/" + encodeURIComponent(id) + "/http/conversation",
    location.href,
  );
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.search = new URLSearchParams({
    ...choice,
    thread,
    ...(panel ? { panel } : {}),
  }).toString();
  return url.href;
}

type Call = {
  emit?: Emit;
  controller: AbortController;
  audio?: Awaited<ReturnType<typeof openAudio>>;
  muted: boolean;
  canvas?: CanvasChannel;
  callToken?: string;
};

export function useConversation(
  visible: boolean,
  thread: string,
  board: string,
  trace: Trace,
  panel?: string,
  switchBoard?: (
    next: string,
    guard?: BoardSwitchGuard,
    signal?: AbortSignal,
  ) => Promise<BoardSwitchResult>,
) {
  const rpc = useRpc<typeof rpcContract>();
  const pluginId = experimental_usePluginId();
  const current = useRef<Call | null>(null);
  const level = useRef(0);
  const [choice, setChoice] = useState<Choice>();
  const [canvas, setCanvas] = useState<CanvasChannel>();
  const [commandIds, setCommandIds] = useState<string[]>([]);
  // React may batch several confirmations in a single render. The layout effect
  // runs after the map binds its committed view, even across level changes.
  useLayoutEffect(() => {
    if (!commandIds.length) return;
    for (const id of commandIds) canvas?.confirm(id);
    setCommandIds((current) => current.slice(commandIds.length));
  }, [canvas, commandIds]);
  const [phase, setPhase] = useState<Phase>("off");
  const [muted, setMuted] = useState(false);
  const [error, setError] = useState("");
  const [started, setStarted] = useState(0);

  const stop = useCallback(
    (message = "") => {
      const call = current.current;
      current.current = null;
      call?.emit?.("ended", { message }, message ? "error" : "info");
      call?.canvas?.close();
      setCanvas(undefined);
      setCommandIds([]);
      if (call?.callToken && panel)
        void rpc
          .call("voiceCallEnd", {
            thread,
            panel,
            call: call.callToken,
          })
          .catch(() => {});
      call?.controller.abort();
      level.current = 0;
      setMuted(false);
      setStarted(0);
      setChoice(undefined);
      setPhase("off");
      setError(message);
    },
    [panel, rpc, thread],
  );
  useEffect(() => {
    if (!visible) {
      stop();
      return;
    }
    const leave = () => stop();
    const hide = () => {
      if (document.hidden) stop();
    };
    window.addEventListener("pagehide", leave);
    document.addEventListener("visibilitychange", hide);
    return () => {
      window.removeEventListener("pagehide", leave);
      document.removeEventListener("visibilitychange", hide);
      stop();
    };
  }, [stop, visible]);

  async function start(choice: Choice) {
    if (current.current || !visible || document.hidden) return;
    const call: Call = { controller: new AbortController(), muted: false };
    setChoice(choice);
    const binding = trace.recording && {
      ...trace.recording,
      call: crypto.randomUUID(),
    };
    const record = trace.emit;
    if (binding && record)
      call.emit = (name, data, level, png) =>
        record(name, { ...data, call: binding.call }, level, png);
    const startTime = performance.now();
    call.emit?.("microphone", choice);
    current.current = call;
    setError("");
    setPhase("microphone");
    const { signal } = call.controller;
    const fail = (message: string) => {
      if (!signal.aborted) stop(message);
    };
    let ready = false;
    let speaking = false;
    let quiet = 0;
    try {
      const audio = await openAudio(signal, fail);
      signal.throwIfAborted();
      call.emit?.("connecting", {
        durationMs: Math.round(performance.now() - startTime),
      });
      call.audio = audio;
      setPhase("connecting");
      const ws = new WebSocket(endpoint(pluginId, choice, thread, panel));
      const timeout = setTimeout(
        () => fail("Connection timed out. Check your network."),
        18000,
      );

      const switchIds = new Set<string>();
      function send(data: FromCanvas) {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (data.type === "result" && !switchIds.has(data.id))
          call.emit?.("result", {
            id: data.id,
            advanced: data.advanced,
            image: !!data.image,
          });
        ws.send(JSON.stringify(data));
      }
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timeout);
          if (ws.readyState === WebSocket.OPEN) send({ type: "end" });
          ws.close();
        },
        { once: true },
      );
      const { peer, events } = audio;
      peer.onconnectionstatechange = () => {
        if (signal.aborted) return;
        call.emit?.(
          "connection",
          { state: peer.connectionState },
          peer.connectionState === "disconnected" ? "warning" : "info",
        );
        if (
          peer.connectionState === "failed" ||
          peer.connectionState === "closed"
        )
          return fail("WebRTC connection failed. Check your network.");
        if (!ready) return;
        if (peer.connectionState === "disconnected") setPhase("reconnecting");
        if (peer.connectionState === "connected")
          setPhase(speaking ? "speaking" : "listening");
      };
      ws.onopen = () => {
        void audio
          .offer()
          .then((sdp) => send({ type: "offer", sdp, trace: binding }))
          .catch(() => fail("Could not prepare WebRTC audio."));
      };
      events.onopen = () => send({ type: "connected" });
      ws.onmessage = ({ data }) => {
        if (signal.aborted) return;
        try {
          const event: FromProvider = JSON.parse(data);
          switch (event.type) {
            case "answer":
              void peer
                .setRemoteDescription({ type: "answer", sdp: event.sdp })
                .catch(() => fail("Could not connect WebRTC audio."));
              break;
            case "ready": {
              clearTimeout(timeout);
              ready = true;
              call.emit?.("ready", {
                durationMs: Math.round(performance.now() - startTime),
              });
              audio.mute(false);
              let lastActivity = -Infinity;
              let playback = 0;
              audio.monitor((input, output) => {
                if (peer.connectionState !== "connected") return;
                call.canvas?.frame(input, output);
                quiet = output > 0.004 ? 0 : quiet + 1;
                const audible = speaking ? quiet < 13 : quiet === 0;
                if (speaking !== audible) {
                  speaking = audible;
                  if (audible) playback = performance.now();
                  call.emit?.(
                    "playback",
                    audible
                      ? { state: "started" }
                      : {
                          state: "stopped",
                          durationMs: Math.round(performance.now() - playback),
                        },
                  );
                  setPhase(audible ? "speaking" : "listening");
                }
                level.current = speaking ? output : input;
                const now = performance.now();
                if (
                  Math.max(input, output) > 0.004 &&
                  now - lastActivity >= 1000
                ) {
                  send({ type: "activity" });
                  lastActivity = now;
                }
              });
              if (choice.access) {
                const callToken = event.call;
                if (callToken) call.callToken = callToken;
                const registration =
                  panel && callToken
                    ? rpc
                        .call("voiceCall", {
                          thread,
                          panel,
                          call: callToken,
                        })
                        .catch(() => null)
                    : Promise.resolve(null);
                call.canvas = new CanvasChannel(
                  send,
                  choice.access,
                  (id) => setCommandIds((previous) => [...previous, id]),
                  choice.work
                    ? {
                        rights: choice.work,
                        execute: async (command, boardId) => {
                          if (command.action === "memory")
                            return rpc.call("memory", {
                              thread,
                              board: boardId,
                              command: command.edit,
                            });
                          const result = await rpc.call("tasks", {
                            thread,
                            board: boardId,
                            request: command.request,
                            command: command.edit,
                          });
                          if (choice.work === "memory" && result.tasks)
                            return {
                              ...result,
                              boardId,
                              tasks: result.tasks.map(publicTask),
                            };
                          return result;
                        },
                      }
                    : undefined,
                  call.emit,
                  async (next, guard, mapSignal) => {
                    if (!switchBoard)
                      return {
                        ok: false,
                        error: "Map switching is unavailable.",
                      };
                    await registration;
                    return switchBoard(
                      next,
                      guard && !guard.call && callToken
                        ? { ...guard, call: callToken }
                        : guard,
                      mapSignal,
                    );
                  },
                );
                setCanvas(call.canvas);
              }
              setStarted(Date.now());
              setPhase("listening");
              break;
            }
            case "command": {
              const crossMapSwitch =
                event.command.action === "switch" &&
                typeof event.fromBoard === "string" &&
                typeof event.boardId === "string" &&
                event.boardId !== event.fromBoard;
              if (event.command.action === "switch") switchIds.add(event.id);
              if (!crossMapSwitch)
                call.emit?.("command", {
                  id: event.id,
                  version: event.version,
                  action: event.command.action,
                });
              void call.canvas?.dispatch(event);
              break;
            }
            case "interrupt":
              call.canvas?.interrupt();
              break;
            case "error":
              fail(event.message);
              break;
          }
        } catch {
          fail("Invalid voice session message.");
        }
      };
      ws.onerror = () => fail("Cannot reach the Flux voice service.");
      ws.onclose = () =>
        fail("Voice connection ended. Start a new conversation.");
    } catch (e) {
      fail(
        e instanceof DOMException && e.name === "NotAllowedError"
          ? "Allow microphone access for BB and try again."
          : "Could not start audio. Check the microphone and audio output.",
      );
    }
  }

  function toggleMute() {
    const call = current.current;
    if (!call?.audio) return;
    call.muted = !call.muted;
    call.emit?.("mute", { state: call.muted ? "muted" : "live" });
    call.audio.mute(call.muted);
    setMuted(call.muted);
  }
  return {
    phase,
    commandId: commandIds.at(-1),
    canvas,
    choice,
    active: phase !== "off",
    level,
    error,
    muted,
    started,
    stop,
    start,
    toggleMute,
  };
}

export type Conversation = ReturnType<typeof useConversation>;
