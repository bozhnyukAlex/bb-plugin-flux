import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";

import { type Level, useCamera } from "../../src/app/canvas/use-camera";
import type { Routes } from "../../src/shared/layout/routing";
import type { Item } from "../../src/shared/scene";
import { installDom } from "../dom";

const dom = installDom();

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
  expect(placeA).toHaveBeenLastCalledWith({ x: 5, y: 6, k: 1.3 });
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
