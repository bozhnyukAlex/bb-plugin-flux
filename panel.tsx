import { useCallback, useEffect, useRef, useState } from "react";
import {
  experimental_useTabVisible,
  useComposer,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import type { Patch, Scene } from "./scene";
import { MapView, Tool, renderFrame, type Level } from "./map";
import { demo } from "./demo";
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
  const rpc = useRpc<typeof rpcContract>();
  const visible = experimental_useTabVisible();
  const connection = useRealtimeConnectionState();
  const composer = useComposer();
  const [s, setScene] = useState<Scene>();
  const [error, setError] = useState("");
  const [selected, select] = useState<string>();
  const [level, setLevel] = useState<Level>({});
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
    (next: Scene) =>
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
  async function send(edit: Patch) {
    try {
      setError("");
      accept(await rpc.call("patch", { threadId, edit }));
    } catch (e) {
      report(e);
      await read().catch(report);
    }
  }
  const parent = s?.nodes.find((n) => n.id === level.id);
  const children = s?.nodes.filter((n) => n.parent === level.id) ?? [];
  const tables =
    children.length > 0 && children.every((n) => n.kind === "table");
  const active = s?.nodes.find(
    (n) => n.id === selected && n.parent === level.id,
  );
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
      subject
        ? `On the Flux canvas, for “${subject.title}” (id=${subject.id}), `
        : "On the Flux canvas, ",
      { at: "end", block: true },
    );
    composer.focus();
  }
  return (
    <div ref={host} className="flux-root">
      <div className="flux-bar">
        {level.back && (
          <Tool
            icon="Back"
            title="Up one level"
            action={() => navigate(level.back!)}
          />
        )}
        <div className="flux-heading">
          <strong>
            {parent
              ? parent.title + " · " + (tables ? "ER diagram" : children.length)
              : (s?.title ?? "Flux")}
          </strong>
          <small>
            {connection === "connected"
              ? (parent?.inside ?? s?.source)
              : "Connecting to BB…"}
          </small>
        </div>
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
        {s && s.nodes.length > 0 ? (
          <MapView
            key={level.id ?? ""}
            level={level}
            navigate={navigate}
            s={s}
            svg={svg}
            play={play && visible}
            selected={active?.id}
            select={select}
            send={send}
          />
        ) : s ? (
          <div className="flux-start">
            <Icon name="Layers" />
            <strong>What would you like to explore?</strong>
            <span>Dictate a request in BB or open the example.</span>
            <Button
              variant="outline"
              onClick={() => void send({ rev: s.rev, ...demo })}
            >
              Show request path
            </Button>
          </div>
        ) : null}
        {error && (
          <div role="alert" className="flux-error">
            <span>{error}</span>
            <Tool icon="X" title="Close" action={() => setError("")} />
          </div>
        )}
      </div>
      <div className="flux-bottom">
        <div className="flux-info">
          {active ? (
            <>
              <strong>{active.title}</strong>
              <small>{active.detail}</small>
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
