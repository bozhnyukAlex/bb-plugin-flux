import { act, createElement, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";

import { CanvasChannel } from "../../src/app/live/channel";
import { useGuide } from "../../src/app/live/guide";
import { annotation } from "../../src/shared/annotations";
import type { FromCanvas } from "../../src/shared/conversation";
import { scene } from "../../src/shared/scene";
import { mapView } from "../../src/shared/view";
import { installDom } from "../dom";

vi.mock("@get-bb/plugin-sdk/app", () => ({
  useRpc: () => ({ call: vi.fn(async () => ({})) }),
}));

const dom = installDom();
afterEach(() => {
  vi.restoreAllMocks();
  dom.document.body.childNodes = [];
});

async function mount(element: ReturnType<typeof createElement>) {
  const container = dom.document.createElement("div");
  dom.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => {
    root.render(element);
  });
  return {
    async cleanup() {
      await act(async () => {
        root.unmount();
      });
    },
  };
}

test("Live pointing at a saved note reports drawing ID and part, inspect returns its full text without snapshots or camera movement", async () => {
  const initial = scene.parse({
    rev: 1,
    title: "Saved question",
    source: "synthetic",
    say: "",
    nodes: [
      {
        id: "api",
        kind: "service",
        title: "API",
        color: "ice",
        x: 0,
        y: 0,
      },
    ],
    links: [],
    annotations: [
      annotation.parse({
        id: "question",
        title: "Open question",
        level: "",
        cases: [],
        parts: [
          {
            kind: "note",
            target: "api",
            title: "Open question",
            text: "Full saved question text without digits",
            source: "",
            quote: "",
            side: "auto",
          },
        ],
      }),
    ],
  });
  const frame = vi.fn();
  const fitAll = vi.fn();
  const enter = vi.fn();
  const navigate = vi.fn();
  const sent: FromCanvas[] = [];
  const channel: CanvasChannel = new CanvasChannel(
    (m) => sent.push(m),
    "map",
    (id) => channel.confirm(id),
  );
  let setMarks:
    ((next: NonNullable<typeof initial.annotations>) => void) | undefined;
  let guide: ReturnType<typeof useGuide> | undefined;
  const widgets = {
    hidden: new Set<string>(),
    values: vi.fn(),
    render: (n: object) => n,
    hasText: () => false,
    styles: () => ({}),
  };
  function Harness() {
    const ref = useRef<SVGSVGElement | null>(null);
    const [marks, set] = useState(initial.annotations ?? []);
    setMarks = set;
    const saved = initial.annotations ?? [];
    const ink = {
      view: mapView(initial, undefined),
      visible: marks,
      saved,
      temporary: marks.filter((mark) => !saved.includes(mark)),
      panel: undefined,
      manual: vi.fn(),
      move: vi.fn(),
      commit: vi.fn(),
      run: vi.fn(),
      select: vi.fn(),
      close: vi.fn(),
      pin: vi.fn(),
      remove: vi.fn(),
    };
    guide = useGuide({
      ink: ink as never,
      channel,
      boardId: "b1",
      generation: 0,
      scene: initial,
      widgets: widgets as never,
      camera: {
        ready: true,
        size: { width: 900, height: 600 },
        cam: { x: 0, y: 0, k: 1 },
        usable: { width: 900, height: 600 },
        cancelCamera: vi.fn(),
        frame,
        fitAll,
        enter,
        step: vi.fn(),
        focus: vi.fn(),
      } as never,
      level: { id: undefined } as never,
      navigate,
      selected: undefined,
      svg: ref,
      play: false,
      covered: false,
    });
    return createElement(
      "svg",
      { ref },
      createElement(
        "g",
        { "data-drawing": "question" },
        createElement("g", { "data-mark": "note", "data-part": "0" }),
      ),
    );
  }
  const view = await mount(createElement(Harness));
  try {
    expect(channel).toBeTruthy();
    // The saved note is visible on its level and its id/part can be pointed.
    const part = dom.document.querySelector('[data-part="0"]');
    expect(part).toBeTruthy();
    act(() => {
      guide!.pointer(part);
      channel.interrupt();
    });
    const pointed = sent
      .map((m) => (m.type === "view" ? JSON.parse(m.text) : null))
      .filter(Boolean)
      .find((c) => c.pointing === "question");
    expect(pointed).toMatchObject({ pointing: "question", pointedPart: 0 });

    // Model-initiated point by drawing ID also does not move the camera.
    const version = sent
      .filter(
        (m): m is Extract<FromCanvas, { type: "view" }> => m.type === "view",
      )
      .at(-1)!.version;
    await act(async () => {
      await channel.dispatch({
        type: "command",
        id: "point-note",
        version,
        boardId: "b1",
        command: { action: "point", targets: ["question"], option: "" },
      });
    });
    const pointResult = JSON.parse((sent.at(-1) as { text: string }).text) as {
      ok?: boolean;
      error?: string;
    };
    expect(pointResult).toMatchObject({ ok: true });
    expect(frame).not.toHaveBeenCalled();
    expect(fitAll).not.toHaveBeenCalled();
    expect(enter).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();

    // inspect [drawingId] returns the full saved note text without an image.
    const current = sent
      .filter(
        (m): m is Extract<FromCanvas, { type: "view" }> => m.type === "view",
      )
      .at(-1)!.version;
    await act(async () => {
      await channel.dispatch({
        type: "command",
        id: "inspect-note",
        version: current,
        boardId: "b1",
        command: { action: "inspect", targets: ["question"], option: "" },
      });
    });
    const result = sent.at(-1) as {
      type: string;
      text: string;
      image?: string;
    };
    expect(result.type).toBe("result");
    expect(result.image).toBeUndefined();
    const parsed = JSON.parse(result.text) as {
      ok: boolean;
      drawing: { id: string; parts: { kind: string; text?: string }[] };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.drawing.id).toBe("question");
    expect(parsed.drawing.parts[0]).toMatchObject({
      kind: "note",
      text: "Full saved question text without digits",
    });
    expect(frame).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();

    // Pointing at a temporary drawing and clearing it must not break rendering.
    const temporary = annotation.parse({
      id: "temp-question",
      title: "Temporary question",
      level: "",
      cases: [],
      parts: [
        {
          kind: "note",
          target: "api",
          title: "Temporary question",
          text: "Temporary question text",
          source: "",
          quote: "",
          side: "auto",
        },
      ],
    });
    await act(async () => {
      setMarks!([...(initial.annotations ?? []), temporary]);
    });
    const tempVersion = sent
      .filter(
        (m): m is Extract<FromCanvas, { type: "view" }> => m.type === "view",
      )
      .at(-1)!.version;
    await act(async () => {
      await channel.dispatch({
        type: "command",
        id: "point-temp",
        version: tempVersion,
        boardId: "b1",
        command: { action: "point", targets: ["temp-question"], option: "" },
      });
    });
    expect(JSON.parse((sent.at(-1) as { text: string }).text)).toMatchObject({
      ok: true,
    });
    await act(async () => {
      setMarks!(initial.annotations ?? []);
    });
    expect(guide?.guide).toBeUndefined();
    expect(frame).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  } finally {
    channel.close();
    await view.cleanup();
  }
});
