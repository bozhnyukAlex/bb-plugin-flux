import {
  experimental_useTabVisible,
  useComposer,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState } from "react";

import type { rpcContract } from "../server";
import type { BoardState, HistoryStep } from "../server/history";
import { demo } from "../shared/examples/demo";
import { vectors } from "../shared/examples/vectors";
import type { Patch, VectorNode } from "../shared/scene";
import { Drawing } from "./canvas/drawing";
import { halfWidth } from "./canvas/geometry";
import { MapView } from "./canvas/map";
import { colors } from "./canvas/palette";
import { renderFrame } from "./canvas/snapshot";
import type { Level } from "./canvas/use-camera";
import { Tool } from "./components/tool";
import { Button } from "./components/ui/button";
import { Icon } from "./components/ui/icon";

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

function Board({ threadId }: { threadId: string }) {
  const isMac = navigator.platform.startsWith("Mac");
  const rpc = useRpc<typeof rpcContract>();
  const visible = experimental_useTabVisible();
  const connection = useRealtimeConnectionState();
  const composer = useComposer();
  const [s, setScene] = useState<BoardState>();
  const pending = useRef<Promise<BoardState | undefined> | null>(null);
  const [error, setError] = useState("");
  const [selected, select] = useState<string>();
  const [level, setLevel] = useState<Level>({});
  const [sample, choose] = useState<VectorNode>();
  const [fitRequest, fitAll] = useState(0);
  const [play, setPlay] = useState(
    () => !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  const [voice, setVoice] = useState(false);
  const svg = useRef<SVGSVGElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const report = useCallback(
    (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
    [],
  );
  const accept = useCallback(
    (next: BoardState) =>
      setScene((old) => (old && old.rev > next.rev ? old : next)),
    [],
  );
  const read = useCallback(async () => {
    const result = await rpc.call("read", threadId);
    accept(result);
    return result;
  }, [accept, rpc, threadId]);
  useEffect(() => {
    if (visible) void read().catch(report);
  }, [read, visible, connection, report]);
  useEffect(() => {
    window.speechSynthesis?.getVoices();
  }, []);
  useRealtime("change:" + threadId, (event) => {
    if (!visible) return;
    const info = event as { rev: number; speak: boolean };
    void read().then((next) => {
      if (
        voice &&
        !document.hidden &&
        info.speak &&
        info.rev === next.rev &&
        next.say
      )
        say(next.say, report);
    }, report);
  });
  useRealtime("capture:" + threadId, (ticket) => {
    if (
      !visible ||
      document.hidden ||
      !svg.current ||
      typeof ticket !== "string"
    )
      return;
    void renderFrame(svg.current)
      .then((png) => rpc.call("frame", { threadId, ticket, png }))
      .catch(report);
  });
  // Chain rapid shortcuts to the result of our previous edit. Keep the
  // original revision of a drag so it cannot overwrite a concurrent change.
  function send(edit: Patch | HistoryStep["direction"]) {
    const previous = pending.current;
    const request = (async () => {
      const current = previous ? await previous : s;
      if (!current) return;
      if (edit === "undo" && !current.canUndo) return current;
      if (edit === "redo" && !current.canRedo) return current;
      setError("");
      const next =
        typeof edit === "string"
          ? await rpc.call("history", {
              threadId,
              edit: { rev: current.rev, direction: edit },
            })
          : await rpc.call("patch", { threadId, edit });
      accept(next);
      return next;
    })()
      .catch(async (e) => {
        report(e);
        await read().catch(report);
        return undefined;
      })
      .finally(() => {
        if (pending.current === request) pending.current = null;
      });
    pending.current = request;
    return request;
  }
  function step(direction: HistoryStep["direction"]) {
    host.current?.focus({ preventScroll: true });
    void send(direction);
  }
  const parent = s?.nodes.find((n) => n.id === level.id);
  const children = s?.nodes.filter((n) => n.parent === level.id) ?? [];
  const tables =
    children.length > 0 && children.every((n) => n.kind === "table");
  const active = s?.nodes.find(
    (n) => n.id === selected && n.parent === level.id,
  );
  async function addVector() {
    if (!s || !sample) return;
    const right = Math.max(...children.map((n) => n.x + halfWidth(n)));
    const node = {
      ...sample,
      id: sample.id + "_" + crypto.randomUUID().slice(0, 8),
      ...(level.id ? { parent: level.id } : {}),
      x: children.length ? right + 72 + sample.width / 2 : 0,
      y: children[0]?.y ?? 0,
    };
    if (!(await send({ rev: s.rev, nodes: [node] }))) return;
    host.current?.focus({ preventScroll: true });
    select(node.id);
    fitAll((i) => i + 1);
    choose(undefined);
  }
  function navigate(to: Level) {
    select(undefined);
    setLevel({
      ...to,
      direction: to === level.back ? "out" : "in",
      changedAt: performance.now(),
    });
  }
  // An agent may delete the open branch or move it under a different parent.
  if (
    level.id &&
    s &&
    (!parent || parent.parent !== level.back?.id || !children.length)
  ) {
    setLevel(level.back ?? {});
  }
  async function ask() {
    if (document.fullscreenElement === host.current)
      await document.exitFullscreen();
    const subject = active ?? parent;
    composer.insert(
      sample
        ? `In Flux, use “${sample.title}” (bb flux vector ${sample.id}) as a starting point and `
        : subject
          ? `On the Flux canvas, for “${subject.title}” (id=${subject.id}), `
          : "On the Flux canvas, ",
      { at: "end", block: true },
    );
    if (sample) choose(undefined);
    composer.focus();
  }
  return (
    <div
      ref={host}
      className="flux-root"
      role="region"
      aria-label="Flux"
      tabIndex={-1}
      onKeyDownCapture={(e) => {
        if (
          !visible ||
          sample ||
          e.defaultPrevented ||
          e.nativeEvent.isComposing ||
          e.altKey ||
          !(e.ctrlKey || (isMac && e.metaKey)) ||
          e.code !== "KeyZ" ||
          (e.target as Element).closest(
            "input,textarea,select,[contenteditable],canvas",
          )
        )
          return;
        e.preventDefault();
        e.stopPropagation();
        step(e.shiftKey ? "redo" : "undo");
      }}
    >
      <div className="flux-bar">
        {sample ? (
          <Tool
            icon="Back"
            title="Back to map"
            action={() => choose(undefined)}
          />
        ) : (
          level.back && (
            <Tool
              icon="Back"
              title="Up one level"
              action={() => navigate(level.back!)}
            />
          )
        )}
        <div className="flux-heading">
          <strong>
            {sample
              ? "Vector nodes"
              : parent
                ? parent.title +
                  " · " +
                  (tables ? "ER diagram" : children.length)
                : (s?.title ?? "Flux")}
          </strong>
          <small>
            {sample
              ? vectors.length + " examples · choose a node"
              : connection === "connected"
                ? (parent?.inside ?? s?.source)
                : "Connecting to BB…"}
          </small>
        </div>
        {!sample && (
          <>
            <Tool
              icon="Undo"
              title={isMac ? "Undo · ⌘Z" : "Undo · Ctrl+Z"}
              disabled={!s?.canUndo}
              action={() => step("undo")}
            />
            <Tool
              icon="Redo"
              title={isMac ? "Redo · ⇧⌘Z" : "Redo · Ctrl+Shift+Z"}
              disabled={!s?.canRedo}
              action={() => step("redo")}
            />
            <Tool
              icon="Shapes"
              title="Node gallery"
              action={() => choose(vectors[0])}
            />
          </>
        )}
        <Tool
          icon={voice ? "Volume2" : "VolumeX"}
          pressed={voice}
          title={voice ? "Turn off speech" : "Read agent updates aloud"}
          action={() => {
            setError("");
            if (voice) {
              setVoice(false);
              window.speechSynthesis.cancel();
            } else setVoice(say(s?.say || "Speech is on.", report));
          }}
        />
        <Tool
          icon={play ? "Pause" : "Play"}
          title={play ? "Pause animations" : "Resume animations"}
          action={() => setPlay(!play)}
        />
        <Tool
          icon="Maximize"
          title="Toggle full screen / Esc"
          action={() => {
            const el = host.current;
            if (!el) return;
            void (
              document.fullscreenElement
                ? document.exitFullscreen()
                : el.requestFullscreen()
            ).catch(report);
          }}
        />
      </div>
      <div className="flux-stage">
        {s && (
          <MapView
            fitRequest={fitRequest}
            covered={!!sample || !s.nodes.length}
            threadId={threadId}
            visibleTab={visible}
            key={level.id ?? ""}
            level={level}
            navigate={navigate}
            s={s}
            svg={svg}
            play={play && visible}
            selected={active?.id}
            select={select}
            send={async (edit) => {
              host.current?.focus({ preventScroll: true });
              await send(edit);
            }}
          />
        )}
        {s && !s.nodes.length && !sample && (
          <div className="flux-start">
            <Icon name="Layers" />
            <strong>What would you like to explore?</strong>
            <span>Dictate a request in BB or open the example.</span>
            <Button
              variant="outline"
              onClick={() => {
                host.current?.focus({ preventScroll: true });
                void send({ rev: s.rev, ...demo });
              }}
            >
              Show request path
            </Button>
          </div>
        )}
        {sample && (
          <div className="flux-gallery">
            <div className="flux-samples">
              {vectors.map((v) => (
                <button
                  type="button"
                  key={v.id}
                  aria-label={v.title}
                  aria-pressed={sample.id === v.id}
                  onClick={() => choose(v)}
                  style={{ color: colors[v.color] }}
                >
                  <span>{v.id}</span>
                  <svg aria-hidden="true" viewBox="-116 -102 232 204">
                    <Drawing node={v} play={play && visible} />
                  </svg>
                </button>
              ))}
            </div>
          </div>
        )}
        {error && (
          <div role="alert" className="flux-error">
            <span>{error}</span>
            <Tool icon="X" title="Close" action={() => setError("")} />
          </div>
        )}
      </div>
      <div className="flux-bottom">
        <div className="flux-info">
          {sample ? (
            <>
              <strong>
                {sample.title} · {sample.layers.length}{" "}
                {sample.layers.length === 1 ? "layer" : "layers"}
              </strong>
              <small>{sample.detail}</small>
            </>
          ) : active ? (
            <>
              <strong>{active.title}</strong>
              <small>
                {active.kind === "browser"
                  ? "Drag the title bar to move. Drag the bottom-right corner to resize."
                  : active.detail}
              </small>
            </>
          ) : tables ? (
            <span>
              PK — primary key · UQ — unique constraint · ? — nullable
            </span>
          ) : (
            <span>
              {s?.say || "Select a node and ask the agent a question"}
            </span>
          )}
        </div>
        {sample && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => void addVector().catch(report)}
          >
            <Icon name="Plus" />
            Add to map
          </Button>
        )}
        <Button
          size="sm"
          variant="outline"
          onClick={() => void ask().catch(report)}
        >
          <Icon name="MessageCircle" />
          Ask
        </Button>
      </div>
    </div>
  );
}
export default function Panel({ threadId }: { threadId: string }) {
  return <Board key={threadId} threadId={threadId} />;
}
