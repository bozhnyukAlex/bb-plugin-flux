import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";

import { cameraFromPlace, placeFromCamera } from "../../src/app/canvas/place";
import { type Level, useCamera } from "../../src/app/canvas/use-camera";
import type { Routes } from "../../src/shared/layout/routing";
import type { Item } from "../../src/shared/scene";
import { installDom } from "../dom";

const dom = installDom();

afterEach(() => {
  vi.unstubAllGlobals();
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

test("two panel cameras stay independent and only explicit human movement saves place", async () => {
  const node: Item = {
    id: "api",
    kind: "service",
    title: "API",
    color: "ice",
    x: 10,
    y: 20,
  };
  const routes = new Map() as Routes;
  const placeA = vi.fn();
  const placeB = vi.fn();
  const navigateA = vi.fn();
  const navigateB = vi.fn();
  let cameraA: ReturnType<typeof useCamera> | undefined;
  let cameraB: ReturnType<typeof useCamera> | undefined;
  function Panel({
    level,
    onPlace,
    navigate,
    assign,
  }: {
    level: Level;
    onPlace: (view: { x: number; y: number; k: number } | null) => void;
    navigate: (to: Level, explicit?: boolean) => void;
    assign: (camera: ReturnType<typeof useCamera>) => void;
  }) {
    const counts = new Map([["api", 1]]);
    const camera = useCamera({
      svg: { current: null } as never,
      level,
      navigate,
      onPlace,
      fitRequest: 0,
      visible: [],
      counts,
      routes,
      roomForNotes: false,
    });
    assign(camera);
    return null;
  }
  const view = await mount(
    createElement(
      "div",
      null,
      createElement(Panel, {
        level: {},
        onPlace: placeA,
        navigate: navigateA,
        assign: (camera: ReturnType<typeof useCamera>) => {
          cameraA = camera;
        },
      }),
      createElement(Panel, {
        level: {},
        onPlace: placeB,
        navigate: navigateB,
        assign: (camera: ReturnType<typeof useCamera>) => {
          cameraB = camera;
        },
      }),
    ),
  );
  const initialB = cameraB!.cam;
  // Zooming/panning in one panel saves its own place and leaves the other camera.
  await act(async () => {
    cameraA!.wheelZoom(1.2, { x: 0, y: 0 });
  });
  expect(placeA).toHaveBeenCalledTimes(1);
  expect(placeB).not.toHaveBeenCalled();
  expect(cameraB!.cam).toEqual(initialB);
  expect(cameraA!.cam).not.toEqual(initialB);
  // Panning commits only at pointer release, while setView itself stays local.
  placeA.mockClear();
  await act(async () => {
    cameraA!.setView({ x: 5, y: 6, k: 1.3 });
  });
  expect(placeA).not.toHaveBeenCalled();
  await act(async () => {
    cameraA!.commitView();
  });
  expect(placeA).toHaveBeenLastCalledWith({
    x: (0.5 - 5) / 1.3,
    y: (0.5 - 6) / 1.3,
    k: 1.3,
  });
  // Fit all saves the auto-fit point for the human, but not for a voice guide.
  placeA.mockClear();
  await act(async () => {
    cameraA!.fitAll();
  });
  expect(placeA).toHaveBeenLastCalledWith(null);
  placeA.mockClear();
  await act(async () => {
    cameraA!.fitAll(false);
  });
  expect(placeA).not.toHaveBeenCalled();
  // Level entry carries the explicit flag; guide navigation does not overwrite.
  await act(async () => {
    cameraA!.enter(node, undefined, false);
  });
  expect(navigateA).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: "api" }),
    false,
  );
  await act(async () => {
    cameraA!.enter(node);
  });
  expect(navigateA).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: "api" }),
    true,
  );
  // Guide framing/zoom is not human navigation; explicit frame is.
  placeA.mockClear();
  await act(async () => {
    cameraA!.frame([node], false, false);
  });
  expect(placeA).not.toHaveBeenCalled();
  await act(async () => {
    cameraA!.frame([node], false);
  });
  expect(placeA).toHaveBeenCalledTimes(1);
  expect(navigateB).not.toHaveBeenCalled();
  await view.cleanup();
});

test("place view keeps the map center and scale across panel widths", () => {
  const place = { x: 0, y: 0, k: 1 };
  const wide = cameraFromPlace(place, { width: 1600, height: 900 });
  expect(wide).toEqual({ x: 800, y: 450, k: 1 });
  const narrow = cameraFromPlace(place, { width: 400, height: 300 });
  expect(narrow).toEqual({ x: 200, y: 150, k: 1 });
  // World origin stays at the visible center in a narrow panel and back.
  expect(narrow.x + 0 * narrow.k).toBeGreaterThan(0);
  expect(narrow.x + 0 * narrow.k).toBeLessThan(400);
  expect(narrow.y + 0 * narrow.k).toBeGreaterThan(0);
  expect(narrow.y + 0 * narrow.k).toBeLessThan(300);
  expect(placeFromCamera(narrow, { width: 400, height: 300 })).toEqual(place);
  expect(cameraFromPlace(place, { width: 1600, height: 900 })).toEqual(wide);
});

test("useCamera restores map-space place after measurement and keeps center on resize", async () => {
  let observer: ResizeObserverCallback | undefined;
  class FakeResizeObserver {
    constructor(callback: ResizeObserverCallback) {
      observer = callback;
    }
    observe() {}
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  let camera: ReturnType<typeof useCamera> | undefined;
  function Panel() {
    const svg = useRef<SVGSVGElement | null>({
      nodeName: "svg",
    } as unknown as SVGSVGElement);
    camera = useCamera({
      svg,
      level: { place: { x: 0, y: 0, k: 1 } },
      navigate: vi.fn(),
      fitRequest: 0,
      visible: [],
      counts: new Map(),
      routes: new Map() as Routes,
      roomForNotes: false,
    });
    return null;
  }
  const view = await mount(createElement(Panel));
  const resize = (width: number, height: number) =>
    act(async () => {
      observer?.(
        [
          {
            contentRect: { width, height },
          } as ResizeObserverEntry,
        ],
        {} as ResizeObserver,
      );
    });
  await resize(1600, 900);
  expect(camera!.cam).toEqual({ x: 800, y: 450, k: 1 });
  await resize(400, 300);
  expect(camera!.cam).toEqual({ x: 200, y: 150, k: 1 });
  await resize(1600, 900);
  expect(camera!.cam).toEqual({ x: 800, y: 450, k: 1 });
  await view.cleanup();
});

test("animated framing saves place at action time and not at animation completion", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const frames = new Map<number, FrameRequestCallback>();
  let next = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++next, callback);
    return next;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    frames.delete(id);
  });
  const node: Item = {
    id: "api",
    kind: "service",
    title: "API",
    color: "ice",
    x: 10,
    y: 20,
  };
  const calls: string[] = [];
  let cameraA: ReturnType<typeof useCamera> | undefined;
  let cameraB: ReturnType<typeof useCamera> | undefined;
  function Panel({ which }: { which: "A" | "B" }) {
    const camera = useCamera({
      svg: { current: null } as never,
      level: {},
      navigate: vi.fn(),
      onPlace: () => calls.push(which),
      fitRequest: 0,
      visible: [],
      counts: new Map([["api", 1]]),
      routes: new Map() as Routes,
      roomForNotes: false,
    });
    if (which === "A") cameraA = camera;
    else cameraB = camera;
    return null;
  }
  const view = await mount(
    createElement(
      "div",
      null,
      createElement(Panel, { which: "A" }),
      createElement(Panel, { which: "B" }),
    ),
  );
  await act(async () => {
    cameraA!.frame([node], true);
  });
  expect(calls).toEqual(["A"]);
  expect(frames.size).toBe(1);
  await act(async () => {
    cameraB!.frame([node], false);
  });
  expect(calls).toEqual(["A", "B"]);
  let guard = 0;
  while (frames.size && guard++ < 100) {
    const pending = [...frames.entries()];
    frames.clear();
    await act(async () => {
      for (const [, callback] of pending) callback(performance.now() + 1000);
    });
  }
  // The delayed P1 animation completed but did not issue a newer place write.
  expect(calls).toEqual(["A", "B"]);
  await view.cleanup();
});
