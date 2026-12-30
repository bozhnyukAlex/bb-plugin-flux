import { type KeyboardEvent, useEffect, useRef, useState } from "react";

import type { PageInput } from "../../server/browser";
import { browserBar, type BrowserNode } from "../../shared/scene";
import { Button } from "../components/ui/button";
import { Icon, type IconName } from "../components/ui/icon";

type Props = {
  node: BrowserNode;
  threadId: string;
  boardId: string;
  active: boolean;
  resize: boolean;
  focus: () => void;
  close?: () => void;
};

function position(
  el: HTMLCanvasElement,
  e: { clientX: number; clientY: number },
) {
  const r = el.getBoundingClientRect();
  const clip = (n: number) => Math.max(0, Math.min(1, n));
  return {
    x: clip((e.clientX - r.left) / r.width),
    y: clip((e.clientY - r.top) / r.height),
  };
}

function send(ws: WebSocket | null, event: PageInput) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(event));
}

function browserKey(e: KeyboardEvent): PageInput | undefined {
  const { key } = e;
  if (key.length === 1 && !e.metaKey && !e.ctrlKey)
    return { type: "text", text: key };
  if (
    !/^(?:Enter|Tab|Escape|Backspace|Delete|Home|End|PageUp|PageDown|Arrow(?:Up|Down|Left|Right)|[a-zA-Z0-9])$/.test(
      key,
    )
  )
    return;
  const combo = [
    e.metaKey && "Meta",
    e.ctrlKey && "Control",
    e.altKey && "Alt",
    e.shiftKey && "Shift",
    key,
  ];
  return { type: "key", key: combo.filter(Boolean).join("+") };
}

export function BrowserWindow({
  node,
  threadId,
  boardId,
  active,
  resize,
  focus,
  close,
}: Props) {
  const { id, url, width, height, title } = node;
  const canvas = useRef<HTMLCanvasElement>(null);
  const socket = useRef<WebSocket | null>(null);
  const [origin, setOrigin] = useState(new URL(url).origin);
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const [attempt, retry] = useState(0);

  useEffect(() => {
    const el = canvas.current!;
    const ctx = el.getContext("2d")!;
    const endpoint = new URL(
      "/api/v1/plugins/flux/http/browser",
      window.location.href,
    );
    endpoint.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    endpoint.searchParams.set("thread", threadId);
    endpoint.searchParams.set("board", boardId);
    endpoint.searchParams.set("node", id);
    const ws = new WebSocket(endpoint);
    socket.current = ws;
    let seq = 0,
      drawn = 0;
    ws.onmessage = async ({ data }) => {
      if (typeof data === "string") {
        setOrigin(data);
        return;
      }
      const frame = ++seq;
      const image = await createImageBitmap(data);
      if (socket.current === ws && frame > drawn) {
        if (el.width !== image.width || el.height !== image.height) {
          el.width = image.width;
          el.height = image.height;
        }
        ctx.drawImage(image, 0, 0);
        if (!drawn) setReady(true);
        drawn = frame;
      }
      image.close();
    };
    ws.onclose = (e) => {
      if (socket.current === ws)
        setError(e.reason || "Disconnected from Chrome");
    };
    const wheel = (e: WheelEvent) => {
      if (e.ctrlKey) return;
      e.stopPropagation();
      e.preventDefault();
      const k = e.deltaMode === 1 ? 18 : 1;
      const clamp = (n: number) => Math.min(10000, Math.max(-10000, n * k));
      send(ws, {
        type: "wheel",
        ...position(el, e),
        dx: clamp(e.deltaX),
        dy: clamp(e.deltaY),
      });
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => {
      socket.current = null;
      ws.close();
      el.removeEventListener("wheel", wheel);
    };
  }, [threadId, boardId, id, attempt]);

  useEffect(() => {
    if (ready && !resize)
      send(socket.current, { type: "resize", width, height });
  }, [ready, resize, width, height]);

  function control(icon: IconName, label: string, action: () => void) {
    return (
      <Button aria-label={label} variant="ghost" size="icon" onClick={action}>
        <Icon name={icon} />
      </Button>
    );
  }
  const reconnect = () => {
    setOrigin(new URL(url).origin);
    setError("");
    setReady(false);
    retry((i) => i + 1);
  };
  const clicks = useRef({ at: 0, x: 0, y: 0, n: 1 });
  return (
    <foreignObject x={-width / 2} y={-height / 2} width={width} height={height}>
      <div className="flux-browser" data-active={active}>
        <div className="flux-browser-bar" style={{ height: browserBar }}>
          {control("Back", "Go back", () =>
            send(socket.current, { type: "back" }),
          )}
          {control("Forward", "Go forward", () =>
            send(socket.current, { type: "forward" }),
          )}
          {control("Reload", "Reload page", () =>
            error ? reconnect() : send(socket.current, { type: "reload" }),
          )}
          <div className="flux-address" title={origin}>
            <strong>{title}</strong>
            <span>{origin}</span>
          </div>
          {control("Maximize", "Fit window", focus)}
          {close && control("X", "Close window", close)}
        </div>
        <div className="flux-viewport">
          <canvas
            ref={canvas}
            tabIndex={0}
            aria-label={"Page · " + title}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              const el = e.currentTarget;
              el.focus({ preventScroll: true });
              el.setPointerCapture(e.pointerId);
              const prev = clicks.current;
              const n =
                e.timeStamp - prev.at < 400 &&
                Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < 5
                  ? (prev.n % 3) + 1
                  : 1;
              clicks.current = {
                at: e.timeStamp,
                x: e.clientX,
                y: e.clientY,
                n,
              };
              send(socket.current, {
                type: "down",
                ...position(el, e),
                clicks: n,
              });
            }}
            onPointerMove={(e) =>
              send(socket.current, {
                type: "move",
                ...position(e.currentTarget, e),
              })
            }
            onPointerUp={(e) => {
              if (e.button === 0)
                send(socket.current, {
                  type: "up",
                  ...position(e.currentTarget, e),
                  clicks: clicks.current.n,
                });
            }}
            onPointerCancel={(e) =>
              send(socket.current, {
                type: "up",
                ...position(e.currentTarget, e),
              })
            }
            onKeyDown={(e) => {
              e.stopPropagation();
              if ((e.metaKey || e.ctrlKey) && e.code === "KeyV") return;
              const event = browserKey(e);
              if (!event) return;
              e.preventDefault();
              send(socket.current, event);
              if (e.key === "Escape") e.currentTarget.blur();
            }}
            onPaste={(e) => {
              e.preventDefault();
              e.stopPropagation();
              send(socket.current, {
                type: "text",
                text: e.clipboardData.getData("text/plain"),
              });
            }}
          />
          {(!ready || error) && (
            <div className="flux-browser-status">
              <Icon name="Globe" />
              {error || "Opening " + origin}
              {error && (
                <Button size="sm" onClick={reconnect}>
                  Retry
                </Button>
              )}
            </div>
          )}
        </div>
        <div className="flux-grip" title="Resize window" data-resize="" />
      </div>
    </foreignObject>
  );
}
