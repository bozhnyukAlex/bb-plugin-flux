import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";

import { empty } from "../../src/shared/scene";
import { installDom } from "../dom";

const hoisted = vi.hoisted(() => ({
  rpc: {
    call: vi.fn(async (method: string) => {
      if (method === "read")
        return {
          ...empty,
          boardId: "A",
          rev: 0,
          canUndo: false,
          canRedo: false,
        };
      throw Error("unexpected " + method);
    }),
  },
  enabled: new Map<string, boolean>(),
}));

vi.mock("@get-bb/plugin-sdk/app", () => ({
  useRpc: () => hoisted.rpc,
  useRealtime: () => {},
  useRealtimeConnectionState: () => "connected",

  experimental_useRpcQuery: ({
    input,
    enabled,
  }: {
    input: { panel: string };
    enabled?: boolean;
  }) => {
    hoisted.enabled.set(input.panel, enabled === true);
    return { data: undefined };
  },
}));

const dom = installDom();
const { useScene } = await import("../../src/app/use-scene");

afterEach(() => {
  hoisted.enabled.clear();
  vi.clearAllMocks();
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
    async rerender(next: ReturnType<typeof createElement>) {
      await act(async () => {
        root.render(next);
      });
    },
    async cleanup() {
      await act(async () => {
        root.unmount();
      });
    },
  };
}

test("a panel does not advertise snapshot availability before place restore and view mount", async () => {
  const gateA = { current: false };
  const gateB = { current: true };
  const panelA = "11111111-1111-4111-8111-111111111111";
  const panelB = "22222222-2222-4222-8222-222222222222";
  const report = () => {};
  function App({ gate }: { gate: { current: boolean } }) {
    const svg = useRef<SVGSVGElement | null>({
      nodeName: "svg",
    } as unknown as SVGSVGElement);
    useScene({
      threadId: "t1",
      board: "A",
      panel: panelA,
      generation: 0,
      visible: true,
      captureGate: gate,
      svg,
      report,
    });
    return null;
  }
  function AppB({ gate }: { gate: { current: boolean } }) {
    const svg = useRef<SVGSVGElement | null>({
      nodeName: "svg",
    } as unknown as SVGSVGElement);
    useScene({
      threadId: "t1",
      board: "A",
      panel: panelB,
      generation: 0,
      visible: true,
      captureGate: gate,
      svg,
      report,
    });
    return null;
  }
  const viewA = await mount(createElement(App, { gate: gateA }));
  const viewB = await mount(createElement(AppB, { gate: gateB }));
  await vi.waitFor(() => expect(hoisted.rpc.call).toHaveBeenCalled());
  await vi.waitFor(() => expect(hoisted.enabled.get(panelB)).toBe(true));
  expect(hoisted.enabled.get(panelA)).toBe(false);
  gateA.current = true;
  await viewA.rerender(createElement(App, { gate: gateA }));
  await vi.waitFor(() => expect(hoisted.enabled.get(panelA)).toBe(true));
  await viewA.cleanup();
  await viewB.cleanup();
});
