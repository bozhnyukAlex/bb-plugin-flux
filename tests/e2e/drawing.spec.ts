import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { expect, type Page, test, type WebSocketRoute } from "@playwright/test";

import { renderFrame } from "../../src/app/canvas/snapshot";
import plugin from "../../src/server";
import { mergeChanges, prepare } from "../../src/server/editor";
import { board } from "../../src/server/history";
import type {
  Diagram,
  DrawingCommand,
  Part,
} from "../../src/shared/annotations";
import { demo } from "../../src/shared/examples/demo";
import { traffic } from "../../src/shared/examples/traffic";
import { builtins } from "../../src/shared/library/catalog";
import {
  defaultPreferences,
  type VoicePreferences,
} from "../../src/shared/voice-settings";
import { architecture } from "../architecture";
import { booking } from "../booking";
import { threadSdk } from "../maps";
import { voicePeer } from "./peer";

test.use({
  channel: "chrome",
  serviceWorkers: "block",
  viewport: { width: 1370, height: 840 },
});

const sketch: Diagram = {
  kind: "diagram",
  target: "gateway",
  title: "Cache lookup",
  mode: "hypothesis",
  side: "auto",
  blocks: [
    { id: "cache", label: "Check", shape: "diamond", color: "#6A55FA" },
    { id: "hit", label: "Read", shape: "cylinder" },
    { id: "miss", label: "Compute" },
  ],
  paths: [
    { from: "cache", to: "hit", label: "fresh", color: "#00DDFF", both: true },
    { from: "cache", to: "miss", label: "miss" },
  ],
};

const art: Part = {
  kind: "vector",
  title: "Orbit",
  target: "",
  mode: "explanation",
  side: "overlay",
  color: "#AA44FF",
  width: 200,
  height: 136,
  layers: [
    {
      id: "planet",
      x: -20,
      rotate: 10,
      shapes: [
        {
          type: "circle",
          r: 28,
          fill: { kind: "linear", from: "#52C2DC", to: "accent" },
        },
      ],
    },
    {
      id: "satellite",
      shapes: [{ type: "path", d: "M30 -8 L50 0 L30 8 Z", fill: "#FFCC00" }],
      animations: [{ type: "rotate", duration: 20, values: [0, 360] }],
    },
  ],
};

async function call(page: Page, temporary = false) {
  const root = page.locator(".flux-root");
  await page.evaluate(() => {
    const ctx = new AudioContext(),
      dest = ctx.createMediaStreamDestination();
    navigator.mediaDevices.getUserMedia = async () => dest.stream;
  });
  let send: (frame: object) => void;
  let latest = "";
  let boardId = "";
  let sceneRevision: number | undefined;
  let version = 0,
    seq = 0;
  const results = new Map<
    string,
    {
      ok: boolean;
      run?: string;
      state?: string;
      id?: string;
      items?: { id: string }[];
      body?: string;
      error?: string;
      drawing?: unknown;
      warnings?: string[];
      image?: string;
    }
  >();
  const peer = await voicePeer(page);
  await page.routeWebSocket(/plugins\/flux\/http\/conversation/, (ws) => {
    send = (frame) => ws.send(JSON.stringify(frame));
    peer.listen(ws, (data) => {
      const m = JSON.parse(String(data));
      if (m.type === "view") {
        version = m.version;
        latest = m.text;
        try {
          const context = JSON.parse(m.text);
          if (typeof context.boardId === "string") boardId = context.boardId;
          if (typeof context.sceneRevision === "number")
            sceneRevision = context.sceneRevision;
        } catch {
          // A view context is always JSON produced by the panel.
        }
      }
      if (m.type === "result")
        results.set(m.id, { ...JSON.parse(m.text), image: m.image });
    });
  });
  await root.getByRole("button", { name: /^Voice mode/ }).click();
  await expect.poll(() => version).toBeGreaterThan(0);
  async function command(command: object, rev = version) {
    const id = String(++seq);
    const action = (command as { action?: string }).action;
    const edit = action === "graph" || action === "marks";
    send({
      type: "command",
      id,
      version: rev,
      boardId,
      ...(edit && sceneRevision !== undefined ? { rev: sceneRevision } : {}),
      command,
    });
    await expect.poll(() => results.has(id)).toBe(true);
    return results.get(id)!;
  }
  return {
    command,
    version: () => version,
    context: () => JSON.parse(latest),
    interrupt: () => send({ type: "interrupt" }),
    draw: (
      action: DrawingCommand["action"],
      groups: string[] = [],
      parts: DrawingCommand["parts"] = [],
      rev = version,
    ) =>
      command(
        { action: "marks", edit: { action, groups, parts, temporary } },
        rev,
      ),
  };
}

async function openPair(
  page: Page,
  preferences: Partial<VoicePreferences> = {},
  initial = demo,
) {
  const context = page.context();
  test.setTimeout(60000);
  page.setDefaultTimeout(7500);
  const { BB_SERVER_URL: base, BB_THREAD_ID: threadId } = process.env;
  if (!base || !threadId)
    throw Error("Run in a BB thread with Flux installed.");
  const children: ReturnType<typeof makeThreadResponse>[] = [];
  const worker = makeThreadResponse({
    id: "worker",
    title: "Recovery · Price",
  });
  const workerRecord = { ...worker, hasPendingInteraction: true };
  const records = () => [workerRecord, ...children];
  const { bb, harness } = createFakePluginHost({
    pluginId: "flux",
    settings: { openaiApiKey: "test-only" },
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) =>
        threadId === worker.id ? worker : makeThreadResponse({ id: threadId }),
      list: async (args: { threadIds?: string[] } = {}) => {
        if (!args.threadIds) return records();
        const wanted = new Set(args.threadIds);
        return records().filter((record) => wanted.has(record.id));
      },
      getPluginMetadata: async () => ({}),
      spawn: async ({ title }: { title?: string }) => {
        const child = makeThreadResponse({
          id: "agent" + children.length,
          title,
          runtime: { displayStatus: "active", failure: null },
        });
        children.push(child);
        return child;
      },
    }),
  });
  plugin(bb);
  try {
    const { id: boardId } = (await harness.behavior.callRpc("createBoard", {
      thread: threadId,
      name: "E2E",
    })) as { id: string };
    await harness.behavior.callRpc("saveVoiceSettings", {
      ...defaultPreferences,
      mode: "canvas",
      ...preferences,
    });
    // Keep scene writes and broadcasts inside an isolated SQLite host. Relay
    // its actual plugin signals over the BB sockets of these two pages only.
    const sockets = new Set<WebSocketRoute>();
    await context.routeWebSocket(/\/ws$/, (ws) => {
      ws.connectToServer();
      sockets.add(ws);
    });
    const read = async () =>
      board.parse(
        await harness.behavior.callRpc("read", {
          thread: threadId,
          board: boardId,
        }),
      );
    let lostReply = false;
    let concurrentEdit: object | undefined;
    function broadcast(signals: number) {
      for (const signal of harness.inspection.realtimeSignals.slice(signals)) {
        for (const ws of sockets)
          ws.send(
            JSON.stringify({
              type: "plugin-signal",
              pluginId: "flux",
              ...signal,
            }),
          );
      }
    }

    await context.route("**/plugins/flux/rpc/**", async (route) => {
      const method = new URL(route.request().url()).pathname.split("/").pop()!;
      const signals = harness.inspection.realtimeSignals.length;
      if (method === "patch" && concurrentEdit) {
        const edit = concurrentEdit;
        concurrentEdit = undefined;
        await harness.behavior.callRpc("patch", {
          thread: threadId,
          board: boardId,
          edit,
        });
      }
      const result = await harness.behavior.callRpc(
        method,
        route.request().postDataJSON(),
      );
      if (method !== "read") broadcast(signals);
      if (method === "patch" && lostReply) {
        lostReply = false;
        return route.abort();
      }
      await route.fulfill({ json: { ok: true, result } });
    });
    await harness.behavior.callRpc("patch", {
      thread: threadId,
      board: boardId,
      edit: { rev: 0, ...initial },
    });
    const open = async (p: Page) => {
      await p.goto(new URL("/threads/" + threadId, base).href, {
        waitUntil: "domcontentloaded",
      });
      const trigger = p.getByRole("button", { name: "Flux", exact: true });
      await trigger.waitFor();
      const root = p.locator(".flux-root");
      if (
        !(await root
          .getByRole("button", { name: "Toggle full screen / Esc" })
          .isVisible())
      )
        await trigger.click();
      await expect(root.locator('[data-node="gateway"]')).toBeVisible();
      return root;
    };
    const second = await context.newPage();
    const [root, peer] = await Promise.all([open(page), open(second)]);
    await page.bringToFront();
    await root.getByLabel("Toggle full screen / Esc").click();
    return {
      root,
      peer,
      read,
      boardId,
      children,
      async edit(index: number, run: string, rev: number, group: string) {
        const signals = harness.inspection.realtimeSignals.length;
        const { id: threadId, projectId } = children[index];
        expect(await harness.behavior.callRpc("boardFor", threadId)).toBeNull();
        await harness.behavior.callAgentTool(
          "flux_edit_graph",
          {
            run,
            boardId,
            rev,
            group,
            nodes: [
              { id: "edge", template: "gateway", title: "Gateway" },
              { id: "service", template: "service", title: group },
            ],
            links: [{ id: "route_" + group, from: "edge", to: "service" }],
          },
          { threadId, projectId },
        );
        broadcast(signals);
      },
      async publish(index: number, run: string, final: boolean, title: string) {
        const signals = harness.inspection.realtimeSignals.length;
        await harness.behavior.callAgentTool(
          "flux_publish",
          {
            run,
            boardId,
            entry: {
              title,
              body: "7 из 11",
              source: "Recovery sample",
              targets: ["model"],
            },
            final,
          },
          {
            threadId: children[index].id,
            projectId: children[index].projectId,
          },
        );
        broadcast(signals);
      },
      beforePatch: (edit: object) => {
        concurrentEdit = edit;
      },
      loseReply: () => {
        lostReply = true;
      },
      dispose: () => harness.lifecycle.dispose(),
    };
  } catch (e) {
    await harness.lifecycle.dispose();
    throw e;
  }
}

test("draw, edit, interrupt, save immediately and synchronize shared history across two tabs", async ({
  page,
}) => {
  const { root, peer, read, dispose } = await openPair(page);
  try {
    const voice = await call(page);
    const { draw } = voice;
    const covering = await draw(
      "put",
      ["cover"],
      [
        {
          ...art,
          target: "miss",
          scale: 1,
          layers: [
            {
              id: "names",
              shapes: [
                { type: "text", text: "A label", y: -15 },
                { type: "text", text: "Other label", y: -15 },
              ],
            },
          ],
        },
      ],
    );
    expect(covering.warnings?.join()).toContain("label of miss");
    expect(covering.warnings?.join()).toMatch(
      /shapes\.0 overlaps parts\.0.*shapes\.1/,
    );
    await draw("remove", ["cover"]);
    const ring = {
      kind: "ring",
      target: "model",
      color: "#FF0000",
      shape: "box",
      style: { width: 5, pattern: "dotted", glow: true },
    } as const;
    const note = {
      kind: "note",
      target: "model",
      source: "model",
      quote: "GPU · 4 replicas",
      title: "Model",
      text: "4 replicas",
      side: "auto",
    } as const;
    expect(
      (await draw("put", ["gpu"], [ring, { ...note, text: "5 replicas" }])).ok,
    ).toBe(false);
    await expect(root.locator("[data-drawing]")).toHaveCount(0);
    expect((await draw("put", ["gpu"], [ring, note])).ok).toBe(true);
    const outline = "[data-drawing] [data-outline=box]";
    await expect(root.locator(outline)).toHaveCSS("stroke", "rgb(255, 0, 0)");
    await expect(root.locator(outline + " rect").last()).toHaveCSS(
      "stroke-width",
      "5px",
    );
    await expect(root.locator(outline + " rect").last()).toHaveAttribute(
      "stroke-dasharray",
      "1.25 10.75",
    );
    const card = root.locator('[data-card="note"]');
    await card.click();
    const controls = root.getByRole("complementary", {
      name: "Drawing controls",
    });
    await expect(controls.getByRole("dialog")).toHaveCount(0);
    await expect(controls).not.toContainText(
      /Drawings|Details|gpu|Model|replicas|marks|notes/,
    );
    await expect(root.locator("[data-selected] [data-mark]")).toHaveCount(2);
    await expect(card.locator("title")).toContainText("GPU · 4 replicas");
    await controls.getByLabel("Close selection").click();
    const p = (await card.boundingBox())!;
    await page.mouse.move(p.x + 30, p.y + 18);
    await page.mouse.down();
    await page.mouse.move(p.x + 5, p.y + 44, { steps: 5 });
    await page.mouse.up();
    await expect
      .poll(async () => Math.round((await card.boundingBox())!.x - p.x))
      .toBe(-25);
    expect(
      (
        await draw(
          "put",
          ["route"],
          [{ kind: "arrow", target: "miss", label: "gRPC" }],
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await draw(
          "put",
          ["plan"],
          [
            sketch,
            {
              kind: "proposal",
              from: "model",
              to: "gateway",
              label: "return",
              both: true,
              bend: 110,
              color: "#BB33FF",
            },
          ],
        )
      ).ok,
    ).toBe(true);
    await expect(root.locator("[data-block]")).toHaveCount(3);
    await expect(root.locator("[data-block=cache] path")).toHaveCSS(
      "stroke",
      "rgb(106, 85, 250)",
    );
    await expect(
      root.locator("[data-mark=proposal] [marker-start][marker-end]"),
    ).toHaveCSS("stroke", "rgb(187, 51, 255)");
    await expect(
      root.locator("[data-card=diagram] [marker-start][marker-end]"),
    ).toHaveCSS("stroke", "rgb(0, 221, 255)");
    await expect(root.locator(".flux-annotations")).not.toContainText(
      /HYPOTHESIS|Hypothesis ·|EXPLANATION/,
    );
    const edited = {
      ...sketch,
      blocks: [...sketch.blocks, { id: "stale", label: "Refresh" }],
      paths: [...sketch.paths, { from: "cache", to: "stale", label: "stale" }],
    };
    const illustration = { ...art, side: "right" as const, target: "client" };
    expect((await draw("put", ["plan"], [edited, illustration])).ok).toBe(true);
    await expect(root.locator("[data-block]")).toHaveCount(4);
    expect(
      (
        await voice.command({
          action: "inspect",
          targets: ["plan"],
          option: "",
        })
      ).drawing,
    ).toMatchObject({ parts: [edited, illustration] });
    const old = voice.version();
    voice.interrupt();
    await expect.poll(voice.version).toBeGreaterThan(old);
    expect((await draw("clear", [], [], old)).ok).toBe(false);
    await expect(peer.locator("[data-drawing]")).toHaveCount(3);
    const saved = await read();
    expect(saved.annotations).toHaveLength(3);
    expect(
      saved.annotations!.find((a) => a.id === "gpu")?.offsets,
    ).toHaveLength(1);
    await expect(peer.locator(outline)).toHaveCSS("stroke", "rgb(255, 0, 0)");
    await expect(
      peer.locator("[data-card=vector] [data-layer=satellite] path"),
    ).toHaveCSS("fill", "rgb(255, 204, 0)");
    await card.click();
    await controls.getByText("Remove", { exact: true }).click();
    await expect(peer.locator("[data-drawing]")).toHaveCount(2);
    await peer.getByLabel(/^Undo ·/).click();
    await expect(card).toBeVisible();
    await expect(peer.locator("[data-block]")).toHaveCount(4);
    expect((await read()).rev).toBe(saved.rev + 2);
    const rev = (await read()).rev;
    expect(
      (
        await voice.command({
          action: "marks",
          edit: {
            action: "put",
            temporary: true,
            groups: ["explain"],
            parts: [ring],
          },
        })
      ).ok,
    ).toBe(true);
    await expect(root.locator("[data-drawing][data-temporary]")).toHaveCount(1);
    await expect(peer.locator("[data-drawing]")).toHaveCount(3);
    expect((await read()).rev).toBe(rev);
    await root.getByLabel("End conversation").click();
    await expect(root.locator("[data-temporary]")).toHaveCount(0);
    await expect(root.locator("[data-drawing]")).toHaveCount(3);
  } finally {
    await dispose();
  }
});

async function openEmptyMap(page: Page, snapshots = false) {
  const { BB_SERVER_URL: base, BB_THREAD_ID: threadId } = process.env;
  if (!base || !threadId)
    throw Error("Run in a BB thread with Flux installed.");
  const { bb, harness } = createFakePluginHost({
    pluginId: "flux",
    sdk: threadSdk(),
  });
  plugin(bb);
  page.on("close", () => void harness.lifecycle.dispose());
  await harness.behavior.callRpc("createBoard", {
    thread: threadId,
    name: "E2E",
  });
  await page.route("**/plugins/flux/rpc/**", async (route) => {
    const method = new URL(route.request().url()).pathname.split("/").pop();
    if (method === "layout") return route.continue();
    if (method === "voiceSettings")
      return route.fulfill({
        json: {
          ok: true,
          result: {
            configured: true,
            preferences: { ...defaultPreferences, mode: "canvas", snapshots },
          },
        },
      });
    if (method === "captureQueue" || method === "sessions")
      return route.fulfill({ json: { ok: true, result: [] } });
    if (
      !method ||
      ![
        "read",
        "patch",
        "history",
        "boardFor",
        "boards",
        "boardState",
        "confirmPanel",
        "closePanel",
        "reserveBoardSwitch",
        "startTraceResult",
        "place",
        "savePlace",
        "openBoard",
        "createBoard",
        "renameBoard",
        "archiveBoard",
        "deleteBoard",
        "visitBoard",
        "markBoardSeen",
        "changes",
        "workspace",
      ].includes(method)
    )
      return route.abort();
    const result = await harness.behavior.callRpc(
      method,
      route.request().postDataJSON(),
    );
    return route.fulfill({ json: { ok: true, result } });
  });
  await page.goto(new URL("/threads/" + threadId, base).href, {
    waitUntil: "domcontentloaded",
  });
  await page.getByRole("button", { name: "Flux", exact: true }).click();
  const root = page.locator(".flux-root");
  await root.getByLabel("Toggle full screen / Esc").click();
  return root;
}

test("an empty map accepts a standalone sketch and ordinary snapshots stay private", async ({
  page,
}) => {
  const root = await openEmptyMap(page);
  const { draw, command } = await call(page, true);
  const map = root.locator(".flux-map");
  const frame = await map.evaluate(renderFrame);
  expect((await draw("put", ["orbit"], [art])).ok).toBe(true);
  const vector = root.locator("[data-card=vector]");
  await expect(vector.locator("linearGradient stop").last()).toHaveCSS(
    "stop-color",
    "rgb(170, 68, 255)",
  );
  await expect(vector.locator("[data-layer=planet]")).toHaveAttribute(
    "transform",
    "translate(-20 0) rotate(10)",
  );
  await expect(vector.locator("animateTransform")).toHaveAttribute(
    "dur",
    "20s",
  );
  await root.getByLabel("Pause animations").click();
  expect(
    await vector
      .locator("svg")
      .evaluate((el) => (el as SVGSVGElement).animationsPaused()),
  ).toBe(true);
  await root.getByLabel("Resume animations").click();
  const sprite = vector.locator("[data-layer=satellite] path");
  const path = "0.layers.1.shapes.0.fill";
  const edit = (changes: DrawingCommand["changes"]) =>
    command({
      action: "marks",
      edit: { action: "edit", groups: ["orbit"], parts: [], changes },
    });
  expect(
    (
      await edit([
        { path, value: "#FF00AA" },
        { path: "0.target", value: "missing" },
      ])
    ).ok,
  ).toBe(false);
  await expect(sprite).toHaveCSS("fill", "rgb(255, 204, 0)");
  expect((await edit([{ path, value: "#FF00AA" }])).ok).toBe(true);
  await expect(sprite).toHaveCSS("fill", "rgb(255, 0, 170)");
  await expect(vector.locator("linearGradient stop").last()).toHaveCSS(
    "stop-color",
    "rgb(170, 68, 255)",
  );
  expect((await edit([{ path, value: "#FFCC00" }])).ok).toBe(true);
  await expect(sprite).toHaveCSS("fill", "rgb(255, 204, 0)");
  expect(
    (
      await draw(
        "put",
        ["plan"],
        [{ ...sketch, target: "", mode: "explanation" }],
      )
    ).ok,
  ).toBe(true);
  await expect(root.locator("[data-card=diagram]")).toBeVisible();
  expect((await map.evaluate(renderFrame)) === frame).toBe(true);
  expect((await draw("clear")).ok).toBe(true);
  const query = { ...art, width: 232, height: 168, layers: [traffic] };
  const parked = {
    ...query,
    layers: [
      {
        ...traffic,
        animations: [{ type: "follow" as const, path: "M83 0", duration: 1 }],
      },
    ],
  };
  expect((await draw("put", ["queries"], [parked])).error).toContain(
    "parts.0.layers.0.animations.0.path",
  );
  await expect(vector).toHaveCount(0);
  expect((await draw("put", ["queries"], [query])).ok).toBe(true);
  const tracks = vector.locator("[data-layer=traffic]");
  await expect(tracks.locator("animateMotion")).toHaveCount(6);
  await expect(tracks.locator("ellipse")).toHaveCount(7);
  await expect(tracks.locator("radialGradient")).toHaveCount(1);
  await expect(tracks.locator("linearGradient")).toHaveCount(1);
  await root.getByLabel("Pause animations").click();
  const positions = await tracks.evaluate((g) => {
    const svg = (g as SVGGElement).ownerSVGElement!;
    const packet = g.querySelector("animateMotion")!.parentNode as SVGGElement;
    const path = g.querySelector("path")!;
    return [0, 0.9].map((time) => {
      svg.setCurrentTime(time);
      const xy = (el: SVGGraphicsElement) => {
        const m = svg.getScreenCTM()!.inverse().multiply(el.getScreenCTM()!);
        return [m.e, m.f];
      };
      return { packet: xy(packet), track: xy(path) };
    });
  });
  expect(positions[0].track).toEqual(positions[1].track);
  expect(positions[0].packet[0]).toBeCloseTo(-102);
  expect(positions[1].packet[0]).toBeGreaterThan(-80);
  await root.getByLabel("Resume animations").click();
  const countPath = "0.layers.0.shapes.1.count";
  const changeCount = (value: number) =>
    command({
      action: "marks",
      edit: {
        action: "edit",
        groups: ["queries"],
        parts: [],
        changes: [{ path: countPath, value }],
      },
    });
  expect((await changeCount(0)).error).toContain(countPath);
  const noDistance = await command({
    action: "marks",
    edit: {
      action: "edit",
      groups: ["queries"],
      parts: [],
      changes: [{ path: "0.layers.0.shapes.1.d", value: "M0 0 L0 0" }],
    },
  });
  expect(noDistance.error).toContain("parts.0.layers.0.shapes.1.d");
  await expect(tracks.locator("animateMotion")).toHaveCount(6);
  expect((await changeCount(3)).ok).toBe(true);
  await expect(tracks.locator("animateMotion")).toHaveCount(7);
  expect(await map.evaluate(renderFrame)).toBe(frame);
  await root.getByLabel("End conversation").click();
  await expect(root.locator(".flux-start")).toBeVisible();
});

test("map artwork scales as a whole by voice, pointer and camera, and reports clipped motion", async ({
  page,
}) => {
  const root = await openEmptyMap(page, true);
  const { draw, command } = await call(page);
  const edit = (path: string, value: number) =>
    command({
      action: "marks",
      edit: {
        action: "edit",
        groups: ["test_art"],
        parts: [],
        changes: [{ path, value }],
      },
    });
  const item: Part = {
    ...art,
    side: "auto",
    width: 720,
    height: 320,
    layers: [
      {
        id: "cache",
        shapes: [
          { type: "symbol", name: "client", size: 96, x: -240 },
          { type: "symbol", name: "database", size: 96, x: 240 },
          { type: "text", text: "База данных", x: 240, y: 75, size: 18 },
          { type: "flow", d: "M-185 0 Q0 -42 185 0" },
        ],
      },
    ],
  };
  const first = await draw("put", ["test_art"], [item]);
  expect(first.warnings).toEqual([]);
  expect(first.image).toBeUndefined();
  const v = root.locator("[data-mark=vector]");
  const client = v.locator("[data-shape=symbol]").first();
  const sizes = () =>
    v
      .locator("[data-shape]")
      .evaluateAll((els) => els.map((e) => e.getBoundingClientRect().width));
  const original = await sizes();
  const resize = await command({
    action: "marks",
    edit: {
      action: "edit",
      groups: ["test_art"],
      parts: [],
      changes: [
        { path: "0.width", value: 540 },
        { path: "0.height", value: 240 },
      ],
    },
  });
  expect(resize.warnings).toEqual([]);
  (await sizes()).forEach((w, i) =>
    expect(w / original[i]).toBeCloseTo(0.75, 2),
  );
  await expect(v).not.toContainText("EXPLANATION");
  await expect(v.locator("[data-card] > rect")).toHaveCount(0);
  expect((await edit("0.scale", 0)).ok).toBe(false);
  const before = (await client.boundingBox())!;
  await client.click();
  const handle = root.locator("[data-resize]");
  await expect(handle).toBeVisible();
  const corner = (await handle.boundingBox())!;
  await page.mouse.move(corner.x + 7, corner.y + 7);
  await page.mouse.down();
  await page.mouse.move(corner.x - 128, corner.y - 53, { steps: 5 });
  await page.mouse.up();
  await expect
    .poll(async () => (await client.boundingBox())!.width / before.width)
    .toBeCloseTo(0.75, 1);
  await root.getByLabel(/^Undo ·/).click();
  await expect
    .poll(async () => (await client.boundingBox())!.width)
    .toBeCloseTo(before.width, 1);
  await page.mouse.move(before.x + 28, before.y + 30);
  await page.mouse.down();
  await page.mouse.move(before.x + 58, before.y + 50, { steps: 6 });
  await page.mouse.up();
  await expect
    .poll(async () => (await client.boundingBox())!.x - before.x)
    .toBeCloseTo(30, 0);
  await root.getByLabel("Zoom in", { exact: true }).click();
  await expect
    .poll(async () => (await client.boundingBox())!.width)
    .toBeGreaterThan(before.width);
  await root.getByLabel("Fit all", { exact: true }).click();
  const clipped = await edit("0.layers.0.shapes.2.x", 350);
  expect(clipped.warnings?.join()).toMatch(/shapes\.2 .*text.*right/);
  expect(clipped.warnings?.join()).toContain("0.layers.0.shapes.2.x=");
  expect(clipped.image).toMatch(/^iVBOR/);
  const orbit = await draw(
    "put",
    ["test_art"],
    [{ ...art, width: 150, height: 64 }],
  );
  expect(orbit.warnings?.join()).toMatch(/layers\.1.*clipped/);
  expect(orbit.image).toMatch(/^iVBOR/);
  expect((await draw("clear")).image).toBeUndefined();
});

test("clean drawings only send a snapshot when explicitly requested", async ({
  page,
}) => {
  const root = await openEmptyMap(page, true);
  const { draw, command } = await call(page);
  const response = await draw(
    "put",
    ["check"],
    [{ ...art, layers: art.layers.slice(0, 1) }],
  );
  expect(response.warnings).toEqual([]);
  expect(response.image).toBeUndefined();
  expect(
    (await command({ action: "snapshot", targets: [], option: "" })).image,
  ).toMatch(/^iVBOR/);
  await root.getByLabel("End conversation").click();
});

test("voice reviews a nested branch without navigation or an extra history step", async ({
  page,
}) => {
  const { root, read, dispose } = await openPair(
    page,
    {},
    {
      ...demo,
      nodes: [
        ...demo.nodes!,
        ...["a", "b"].map((id) => ({
          id,
          title: id,
          kind: "service" as const,
          color: "ice" as const,
          x: 0,
          y: 0,
          parent: "gateway",
        })),
      ],
    },
  );
  try {
    const { command, version } = await call(page);
    const start = version();
    const check = (targets: string[], option = "") =>
      command({ action: "review", targets, option });
    expect(await check([])).toMatchObject({
      ok: true,
      layout: { levels: 1, total: 0 },
    });
    expect(await check(["gateway"])).toMatchObject({
      ok: true,
      level: null,
      layout: {
        levels: 1,
        total: 1,
        level: "gateway",
        issues: [{ level: "gateway", ids: ["a", "b"] }],
      },
    });
    expect(await check([], "subtree")).toMatchObject({
      ok: true,
      layout: { levels: 2, total: 1 },
    });
    expect(await check(["a"])).toMatchObject({ ok: false });
    expect(version()).toBe(start);
    await expect(root.locator("[data-node=gateway]")).toBeVisible();
    expect((await read()).rev).toBe(1);
  } finally {
    await dispose();
  }
});

test("voice compares a rebased edit with the commit immediately before it", async ({
  page,
}) => {
  const { beforePatch, read, dispose } = await openPair(page);
  try {
    const { command } = await call(page);
    const card = {
      kind: "service",
      title: "Worker",
      color: "ice",
      x: 1250,
      y: 500,
    };
    beforePatch({
      rev: 1,
      nodes: [
        { ...card, id: "worker1" },
        { ...card, id: "worker2" },
      ],
    });
    const result = await command({
      action: "graph",
      edit: { action: "update", nodes: [{ ...card, id: "voice", x: 1700 }] },
    });
    expect(result).toMatchObject({
      ok: true,
      sceneRevision: 3,
      layout: { basis: "current", status: "issues", total: 1, changes: [] },
    });
    expect(result).not.toHaveProperty("prior");
    expect(await read()).not.toHaveProperty("prior");
  } finally {
    await dispose();
  }
});

test("voice reroutes immediately, handles lost acknowledgements and rejects invalid batches", async ({
  page,
}) => {
  const { root, peer, read, loseReply, dispose } = await openPair(page, {
    snapshots: true,
  });
  try {
    const { command } = await call(page);
    const change = (edit: object) => command({ action: "graph", edit });
    const insert = {
      action: "update",
      nodes: [
        {
          id: "buffer",
          kind: "service",
          title: "Buffer",
          color: "ice",
          x: 626,
          y: 103,
        },
      ],
      links: [
        { id: "enqueue", from: "gateway", to: "buffer" },
        { id: "work", from: "buffer", to: "model" },
      ],
      drop: ["miss"],
    };
    const added = "[data-node=buffer]";
    const original = "[data-link=miss]";
    const map = root.locator(".flux-map");
    const shared = await map.evaluate(renderFrame);
    const result = await change(insert);
    expect(result.ok).toBe(true);
    expect(result).toMatchObject({
      layout: {
        basis: "current",
        status: "issues",
        rev: 2,
        changes: expect.arrayContaining([
          {
            kind: "node_overlap",
            ids: ["buffer", "cache"],
            severity: "error",
            change: "new",
          },
        ]),
      },
    });
    expect(result.warnings).toEqual([]);
    expect(result.image).toBeUndefined();
    const beforeReview = await map.evaluate(renderFrame);
    const review = await command({ action: "review", targets: [], option: "" });
    expect(review).toMatchObject({
      ok: true,
      sceneRevision: 2,
      layout: {
        levels: 1,
        level: null,
        basis: "current",
        fitScale: expect.any(Number),
        issues: expect.arrayContaining([
          expect.objectContaining({ ids: ["buffer", "cache"] }),
        ]),
      },
    });
    expect(review.image).toBeUndefined();
    expect(review).not.toHaveProperty("nodes");
    expect(await map.evaluate(renderFrame)).toBe(beforeReview);
    await expect(root.locator(original)).toHaveCount(0);
    await expect(root.locator(added)).toBeVisible();
    await expect(peer.locator(added)).toBeVisible();
    expect(await map.evaluate(renderFrame)).not.toBe(shared);
    await expect(peer.locator(original)).toHaveCount(0);
    expect((await read()).rev).toBe(2);
    const moved = await change({
      action: "update",
      move: [{ id: "buffer", x: 899, y: 335 }],
    });
    expect(moved).toMatchObject({
      layout: {
        changes: expect.arrayContaining([
          expect.objectContaining({
            change: "resolved",
            ids: ["buffer", "cache"],
          }),
        ]),
      },
    });
    expect(moved.warnings).toEqual([]);
    expect(moved.image).toBeUndefined();
    expect(
      await command({ action: "inspect", targets: ["buffer"], option: "" }),
    ).toMatchObject({
      details: {
        node: { x: 899, y: 335 },
        links: [{ id: "enqueue" }, { id: "work" }],
      },
    });
    await root.getByLabel(/^Undo ·/).click();
    await expect(root.locator(added)).toHaveAttribute(
      "transform",
      "translate(626 103)",
    );
    await root.getByLabel(/^Undo ·/).click();
    await expect(peer.locator(original)).toBeVisible();
    await expect(root.locator(added)).toHaveCount(0);
    loseReply();
    expect((await change(insert)).ok).toBe(true);
    await expect(root.getByRole("alert")).toHaveCount(0);
    await expect(peer.locator(added)).toBeVisible();
    expect((await read()).rev).toBe(6);
    const invalid = await change({
      action: "update",
      drop: ["cache"],
      links: [{ id: "bad", from: "buffer", to: "missing" }],
    });
    expect(invalid.ok).toBe(false);
    expect((await read()).rev).toBe(6);
    await expect(peer.locator("[data-node=cache]")).toBeVisible();
  } finally {
    await dispose();
  }
});

test("watch a Recovery thread and reuse sourced memory from another tab in a new call", async ({
  page,
}, info) => {
  const { root, peer, read, dispose } = await openPair(page);
  try {
    const before = await read();
    await root.getByLabel("Tasks and memory").click();
    await root.getByText("+ Watch thread").click();
    await root.getByLabel("Choose thread").selectOption("worker");
    await expect(
      root.locator(".flux-work").getByText("needs input", { exact: true }),
    ).toBeVisible();
    await root.getByLabel("Close workspace").click();
    await expect(root.getByLabel("Tasks and memory")).toContainText("1");
    await peer.getByLabel("Tasks and memory").click();
    await peer.getByText("Memory 0", { exact: true }).click();
    await peer.getByText("+ Add material").click();
    await peer.getByLabel("Material title").fill("Recovery · Цена");
    await peer.getByLabel("Source", { exact: true }).fill("Synthetic run A");
    await peer
      .getByLabel("Material text")
      .fill("В 2 из 4 случаев после поиска запрос вернулся к модели.");
    await peer.getByText("Save material").click();
    await expect(peer.getByText("Memory 1", { exact: true })).toBeVisible();
    await root.getByLabel("Tasks and memory").click();
    await root.getByText("Memory 1", { exact: true }).click();
    await expect(root.getByText("Recovery · Цена")).toBeVisible();
    await root.screenshot({ path: info.outputPath("memory.png") });
    await root.getByLabel("Close workspace").click();
    const { command, draw, context } = await call(page);
    await expect
      .poll(() => context().tasks)
      .toMatchObject({ total: 1, needsInput: 1 });
    expect(JSON.stringify(context())).not.toContain("Recovery · Price");
    const listed = await command({
      action: "tasks",
      request: "read-only",
      edit: { action: "list" },
    });
    expect(listed).toMatchObject({
      ok: true,
      tasks: [{ title: "Recovery · Price", status: "needs input" }],
    });
    expect(JSON.stringify(listed)).not.toContain('"step":');
    const found = await command({
      action: "memory",
      edit: { action: "search", query: "после поиска" },
    });
    const id = found.items![0].id;
    const note = {
      kind: "note",
      title: "Цена",
      text: "2 из 4 возвратов к модели в сценарии «Цена».",
      source: "memory:" + id,
      quote: "2 из 4",
      target: "model",
      side: "auto",
    } as const;
    expect(
      (
        await command({
          action: "tasks",
          request: "denied",
          edit: { action: "start", prompt: "blocked" },
        })
      ).ok,
    ).toBe(false);
    expect((await draw("put", ["price"], [note])).ok).toBe(false);
    expect(
      (await command({ action: "memory", edit: { action: "read", id } })).body,
    ).toContain("2 из 4");
    expect(await read()).toEqual(before);
    await expect(root.locator("[data-drawing]")).toHaveCount(0);
    const result = await draw("put", ["price"], [note]);
    expect(result.ok).toBe(true);
    expect(result.warnings?.join(" ")).not.toContain("overlaps label");
    await expect.poll(async () => (await read()).rev).toBe(before.rev + 1);
    await expect(peer.locator('[data-card="note"]')).toContainText("2 из 4");
  } finally {
    await dispose();
  }
});

test("voice can inspect two native agent edits and cite interim evidence on the live canvas", async ({
  page,
}) => {
  const { root, peer, children, read, edit, publish, dispose } = await openPair(
    page,
    { mode: "agents" },
  );
  try {
    const { command, context, draw } = await call(page, true);
    const launch = (name: string) =>
      command({
        action: "tasks",
        request: name,
        edit: { action: "start", prompt: name },
      });
    const [a, b] = await Promise.all([launch("auth"), launch("cache")]);
    const i = children.findIndex((t) => t.title === "auth");
    const start = (await read()).rev;
    await Promise.all([
      edit(i, a.run!, start, "auth"),
      edit(1 - i, b.run!, start, "cache"),
    ]);
    await expect(root.locator("[data-worker]")).toHaveCount(2);
    await root.locator("[data-worker]").first().click();
    await expect(root.getByLabel("Map workspace")).toBeVisible();
    await root.getByLabel("Close workspace").click();
    await expect(peer.locator("[data-frame]")).toHaveCount(2);
    await expect.poll(() => context().sceneRevision).toBe(start + 2);
    await publish(i, a.run!, false, "Price sample");
    await expect.poll(() => context().memory.count).toBe(1);
    const id = context().memory.latest;
    expect(context().tasks.active).toContainEqual(
      expect.objectContaining({ title: "auth", materialId: id }),
    );
    expect(
      JSON.stringify(
        await command({ action: "inspect", targets: [], option: "" }),
      ),
    ).toContain("cache");
    const evidence = await command({
      action: "memory",
      edit: { action: "read", id },
    });
    expect(evidence).toMatchObject({
      body: "7 из 11",
      items: [{ source: "Recovery sample", final: false }],
    });
    expect(
      (
        await draw(
          "put",
          ["explanation"],
          [
            {
              kind: "note",
              title: "Interim",
              text: "7 из 11",
              target: "model",
              side: "auto",
              source: "memory:" + id,
              quote: "7 из 11",
            },
          ],
        )
      ).ok,
    ).toBe(true);
    await expect(root.locator("[data-card=note]")).toContainText("7 из 11");
    await expect(peer.locator("[data-card=note]")).toHaveCount(0);
    expect((await read()).rev).toBe(start + 2);
    await publish(i, a.run!, true, "Price result");
    await expect(root.locator("[data-worker]")).toHaveCount(1);
    await expect(root.locator("[data-frame]")).toHaveCount(2);
  } finally {
    await dispose();
  }
});

test("parallel voice jobs publish silently across tabs, including after hangup", async ({
  page,
}) => {
  const { root, peer, children, read, publish, dispose } = await openPair(
    page,
    { mode: "agents" },
  );
  try {
    const before = await read();
    const { command, interrupt, version } = await call(page);
    const start = (request: string) =>
      command({
        action: "tasks",
        request,
        edit: { action: "start", prompt: request },
      });
    const [a, b] = await Promise.all([start("price"), start("reviews")]);
    expect(a.state).toBe("starting");
    expect(b.run).not.toBe(a.run);
    expect((await start("price")).run).toBe(a.run);
    expect(children).toHaveLength(2);
    await expect(root.getByLabel("Tasks and memory")).toContainText("2");
    const v = version();
    interrupt();
    await expect.poll(version).toBeGreaterThan(v);
    expect(
      (await command({ action: "inspect", targets: [], option: "" })).ok,
    ).toBe(true);
    await peer.getByLabel("Tasks and memory").click();
    const first = children.findIndex((t) => t.title === "price");
    await publish(first, a.run!, false, "Price sample");
    await peer.getByText("Memory 1", { exact: true }).click();
    await expect(peer.getByText("Price sample")).toBeVisible();
    expect(
      (
        await command({
          action: "memory",
          edit: { action: "search", query: "price" },
        })
      ).items,
    ).toHaveLength(1);
    await root.getByLabel("End conversation").click();
    await publish(1 - first, b.run!, true, "Reviews result");
    await publish(first, a.run!, true, "Price result");
    await expect(peer.getByText("Memory 3", { exact: true })).toBeVisible();
    await root.getByLabel("Tasks and memory").click();
    await expect(root.getByText("complete", { exact: true })).toHaveCount(2);
    await root
      .locator(".flux-work .work-row")
      .filter({ hasText: "Price result" })
      .getByText("Result", { exact: true })
      .click();
    await expect(root.getByText("Price result")).toBeVisible();
    await expect(root.getByText("Price sample")).toBeVisible();
    await expect(root.getByText("Reviews result")).toHaveCount(0);
    await expect(root.locator("[data-drawing]")).toHaveCount(0);
    expect(await read()).toEqual(before);
  } finally {
    await dispose();
  }
});

test("settings in another window apply after hangup and leave an active call unchanged", async ({
  page,
}) => {
  const { root, peer, children, dispose } = await openPair(page);
  try {
    const { command } = await call(page);
    await peer.getByLabel("Open Flux settings").click();
    const settings = peer.page().getByRole("list", { name: "Voice settings" });
    await settings.getByLabel("OpenAI model").selectOption("gpt-live-1.2");
    await settings.getByRole("button", { name: "Canvas + BB" }).click();
    await expect(settings.getByLabel("OpenAI model")).toBeEnabled();
    await expect(root.locator(".flux-call-state small")).toHaveText(
      "Marin · Realtime 2.1",
    );
    const result = await command({
      action: "tasks",
      request: "blocked",
      edit: { action: "start", prompt: "blocked" },
    });
    expect(result.ok).toBe(false);
    expect(children).toHaveLength(0);
    await root.getByLabel("End conversation").click();
    await expect(
      root.getByRole("button", { name: "Voice mode · Canvas + BB" }),
    ).toHaveAttribute("title", /GPT-Live 1.2/);
  } finally {
    await dispose();
  }
});

test("saved edits and cascading deletes appear together on the peer and in snapshots", async ({
  page,
}) => {
  const { root, peer, read, dispose } = await openPair(page);
  try {
    const { command } = await call(page);
    const update = () =>
      command({
        action: "graph",
        edit: {
          action: "update",
          drop: ["gateway"],
          updates: [{ id: "cache", title: "New cache" }],
          links: [{ id: "miss", from: "client", to: "model" }],
        },
      });
    const map = root.locator(".flux-map");
    const before = await map.evaluate(renderFrame);
    expect((await update()).ok).toBe(true);
    await expect(root.locator("[data-node=gateway]")).toHaveCount(0);
    await expect(peer.locator("[data-node=gateway]")).toHaveCount(0);
    await expect(root.locator("[data-node=cache]")).toContainText("New cache");
    const after = await map.evaluate(renderFrame);
    expect(after).not.toBe(before);
    await expect(peer.locator("[data-node=gateway]")).toHaveCount(0);
    expect(await read()).toMatchObject({
      rev: 2,
      links: [{ id: "miss", from: "client", to: "model" }],
    });
    await root.getByLabel(/^Undo ·/).click();
    await expect(peer.locator("[data-node=gateway]")).toBeVisible();
    await expect(root.locator("[data-node=cache]")).toContainText("Redis");
    await root.getByLabel(/^Redo ·/).click();
    await expect(peer.locator("[data-node=gateway]")).toHaveCount(0);
    expect((await read()).rev).toBe(4);
  } finally {
    await dispose();
  }
});

test("routes, captions and linked annotations agree during a drag, on a peer and after history navigation", async ({
  page,
}) => {
  const { root, peer, read, dispose } = await openPair(page);
  try {
    const { draw } = await call(page);
    const result = await draw(
      "put",
      ["anchored"],
      [
        { kind: "arrow", target: "miss", label: "" },
        {
          kind: "note",
          target: "miss",
          title: "Вызов модели",
          text: "gRPC",
          source: "",
          quote: "",
          side: "auto",
        },
        { ...art, target: "miss", x: 260, y: -120 },
      ],
    );
    expect(result.error).toBeUndefined();
    expect(result.ok).toBe(true);
    const geometry = async (panel: typeof root) =>
      panel
        .locator(".flux-map")
        .evaluate((svg) =>
          Array.from(svg.querySelectorAll("[data-link]"), (g) => [
            g.getAttribute("data-link"),
            g.querySelector("path[marker-end]")?.getAttribute("d"),
            g.querySelector("[data-label]")?.getAttribute("transform"),
          ]),
        );
    const offsets = async () =>
      root.locator(".flux-map").evaluate((svg) => {
        const line = svg.querySelector<SVGPathElement>(
          "[data-link=miss] path[marker-end]",
        )!;
        const arrow = svg.querySelector<SVGPathElement>(
          "[data-mark=arrow] path[marker-end]",
        )!;
        const note = svg.querySelector<SVGCircleElement>(
          ".flux-annotations > g > circle",
        )!;
        const vector = svg.querySelector<SVGGElement>("[data-card=vector]")!;
        const pos = line.getPointAtLength(line.getTotalLength() / 2);
        const inverse = line.getScreenCTM()!.inverse();
        const origin = new DOMPoint(
          note.cx.baseVal.value,
          note.cy.baseVal.value,
        )
          .matrixTransform(note.getScreenCTM()!)
          .matrixTransform(inverse);
        const topLeft = new DOMPoint()
          .matrixTransform(vector.getScreenCTM()!)
          .matrixTransform(inverse);
        return [
          line.getAttribute("d") === arrow.getAttribute("d"),
          Math.round(Math.abs(origin.x - pos.x)),
          Math.round(Math.abs(origin.y - pos.y)),
          Math.round(topLeft.x - pos.x),
          Math.round(topLeft.y - pos.y),
        ];
      });
    await expect(peer.locator("[data-card=vector]")).toHaveCount(1);
    const before = await geometry(root);
    const attached = await offsets();
    expect(attached).toEqual([true, 0, 0, 160, -188]);
    const gateway = root.locator("[data-node=gateway]");
    const box = (await gateway
      .locator("[data-decoration]")
      .first()
      .boundingBox())!;
    const x = box.x + box.width / 2,
      y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 55, y + 44, { steps: 6 });
    await expect.poll(() => geometry(root)).not.toEqual(before);
    const preview = await geometry(root);
    expect(await offsets()).toEqual(attached);
    expect(await geometry(peer)).toEqual(before);
    await page.mouse.up();
    await expect.poll(() => geometry(peer)).toEqual(preview);
    expect((await read()).rev).toBe(3);
    expect(await geometry(root)).toEqual(preview);
    expect(await offsets()).toEqual(attached);
    await root.getByLabel(/^Undo ·/).click();
    await expect.poll(() => geometry(peer)).toEqual(before);
    expect(await geometry(root)).toEqual(before);
    await root.getByLabel(/^Redo ·/).click();
    await expect.poll(() => geometry(peer)).toEqual(preview);
    expect(await geometry(root)).toEqual(preview);
    expect(await offsets()).toEqual(attached);
  } finally {
    await dispose();
  }
});

test("booking layout uses the built BB ranker, keeps four independent nodes and follows a drag", async ({
  page,
}) => {
  const root = await openEmptyMap(page);
  const { command, context } = await call(page);
  const map = root.locator(".flux-map");
  const before = await map.evaluate(renderFrame);
  const result = await command({ action: "graph", edit: booking });
  expect(result.error).toBeUndefined();
  expect(result.ok).toBe(true);
  expect(result.warnings).toEqual([]);
  await expect(map.locator("[data-node]")).toHaveCount(4);
  await expect(map.locator("[data-link]")).toHaveCount(4);
  const path = (id: string) =>
    map.locator(`[data-link=${id}] path[marker-end]`).getAttribute("d");
  expect(await path("search")).not.toBe(await path("prices"));
  const check = async () => {
    const boxes = await map.evaluate((svg) => {
      const frame = svg.getBoundingClientRect();
      return Array.from(
        svg.querySelectorAll(
          "[data-link] [data-label], [data-node] [data-decoration]",
        ),
      ).map((el) => {
        const b = el.getBoundingClientRect();
        return {
          text: el.textContent,
          x: b.left - frame.left,
          y: b.top - frame.top,
          w: b.width,
          h: b.height,
          right: frame.right - b.right,
          bottom: frame.bottom - b.bottom,
        };
      });
    });
    expect(boxes).toHaveLength(8);
    for (const l of booking.links!)
      expect(boxes.some((b) => b.text === l.label)).toBe(true);
    for (const a of boxes) {
      expect(Math.min(a.x, a.y, a.right, a.bottom)).toBeGreaterThanOrEqual(0);
      for (const b of boxes)
        if (a !== b)
          expect(
            a.x < b.x + b.w &&
              a.x + a.w > b.x &&
              a.y < b.y + b.h &&
              a.y + a.h > b.y,
          ).toBe(false);
    }
  };
  await check();
  if (process.env.BB_THREAD_STORAGE)
    await map.screenshot({
      path: process.env.BB_THREAD_STORAGE + "/flux-layout-booking.png",
    });
  expect(await map.evaluate(renderFrame)).not.toBe(before);
  const agent = map.locator("[data-node=agent]");
  const guest = map.locator("[data-node=guest]");
  const at = await agent.getAttribute("transform"),
    fixed = await guest.getAttribute("transform");
  const rect = (await agent.locator("ellipse").first().boundingBox())!;
  const original = await path("search");
  await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
  await page.mouse.down();
  await page.mouse.move(
    rect.x + rect.width / 2 + 40,
    rect.y + rect.height / 2 + 40,
    { steps: 5 },
  );
  await page.mouse.up();
  await expect(agent).not.toHaveAttribute("transform", at!);
  await expect(guest).toHaveAttribute("transform", fixed!);
  expect(await path("search")).not.toBe(original);
  await expect.poll(() => context().sceneRevision).toBe(2);
  const moved = await agent.getAttribute("transform");
  const add = await command({
    action: "graph",
    edit: {
      action: "update",
      nodes: [
        {
          id: "pay",
          kind: "service",
          color: "ice",
          title: "Оплата",
          placement: { relativeTo: "booking", side: "below" },
        },
      ],
      links: [{ id: "payment", from: "booking", to: "pay", label: "оплатить" }],
    },
  });
  expect(add.error).toBeUndefined();
  expect(add.ok).toBe(true);
  await expect(map.locator("[data-node=pay]")).toBeVisible();
  await expect(agent).toHaveAttribute("transform", moved!);
  await root.getByLabel(/^Undo ·/).click();
  await expect(map.locator("[data-node=pay]")).toHaveCount(0);
  // Resize the panel itself. BB switches to the mobile shell and unmounts
  // desktop plugins when the entire browser is this narrow.
  await root.getByLabel("Toggle full screen / Esc").click();
  await expect
    .poll(() => map.evaluate((el) => el.clientWidth))
    .toBeLessThan(900);
  await root.locator(".flux-stage").evaluate((el) => {
    el.style.width = "390px";
    el.style.flexShrink = "0";
    el.style.maxWidth = "390px";
  });
  await expect.poll(() => map.evaluate((el) => el.clientWidth)).toBe(390);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await check();
  if (process.env.BB_THREAD_STORAGE)
    await map.screenshot({
      path: process.env.BB_THREAD_STORAGE + "/flux-layout-narrow.png",
    });
  await root.getByLabel(/^Undo ·/).click();
  await root.getByLabel(/^Undo ·/).click();
  await expect(map.locator("[data-node]")).toHaveCount(0);
});
test("voice tools expand a fragment and apply two free placements in one undo", async ({
  page,
}) => {
  const root = await openEmptyMap(page);
  const { command } = await call(page);
  const map = root.locator(".flux-map");
  const add = prepare("edit_graph", {
    fragments: [{ id: "trip", template: "booking" }],
  });
  const first = await command(add);
  expect(first.error).toBeUndefined();
  expect(first.warnings).toEqual([]);
  await expect(map.locator("[data-node]")).toHaveCount(4);
  await expect(map.locator("[data-link]")).toHaveCount(4);
  if (process.env.BB_THREAD_STORAGE)
    await map.screenshot({
      path: process.env.BB_THREAD_STORAGE + "/flux-library-booking.png",
    });
  const changes = ["payment", "note"].map((template) => {
    const op = prepare("edit_graph", { nodes: [{ id: "second", template }] });
    if (op.action !== "graph") throw Error("Expected graph");
    return op;
  });
  const result = await command(mergeChanges(changes));
  expect(result.error).toBeUndefined();
  expect(result.warnings).toEqual([]);
  await expect(map.locator("[data-node]")).toHaveCount(6);
  await root.getByLabel(/^Undo ·/).click();
  await expect(map.locator("[data-node]")).toHaveCount(4);
  const target = await map
    .locator("[data-node]")
    .first()
    .getAttribute("data-node");
  const marks = ["a", "b"].map((id, i) => {
    const op = prepare("annotate", {
      action: "put",
      groups: [id],
      parts: [{ kind: "ring", target, shape: i ? "box" : "hand" }],
    });
    if (op.action !== "marks") throw Error("Expected annotations");
    return op;
  });
  expect((await command(mergeChanges(marks))).ok).toBe(true);
  await expect(map.locator("[data-drawing]")).toHaveCount(2);
  await root.getByLabel(/^Undo ·/).click();
  await expect(map.locator("[data-drawing]")).toHaveCount(0);
  const slider = prepare("edit_graph", {
    nodes: [{ id: "v", template: "slider" }],
  });
  expect((await command(slider)).ok).toBe(true);
  const control = root.getByRole("slider", { name: "Уровень" });
  await expect(control).toHaveValue("50");
  await control.press("ArrowRight");
  await expect(control).toHaveValue("51");
  await root.getByLabel(/^Undo ·/).click();
  await expect(control).toHaveCount(0);
  const joint = mergeChanges([changes[0], marks[0]]);
  expect((await command(joint)).ok).toBe(true);
  await expect(map.locator("[data-node]")).toHaveCount(5);
  await expect(map.locator("[data-drawing]")).toHaveCount(1);
  await root.getByLabel(/^Undo ·/).click();
  await expect(map.locator("[data-node]")).toHaveCount(4);
  await expect(map.locator("[data-drawing]")).toHaveCount(0);
});

test("History reverses a voice rename while preserving the other tab's move", async ({
  page,
}) => {
  const { root, peer, read, dispose } = await openPair(page);
  try {
    const { command } = await call(page);
    const before = await read();
    const cache = before.nodes.find((n) => n.id === "cache")!;
    expect(
      (
        await command({
          action: "graph",
          edit: {
            action: "update",
            updates: [{ id: "cache", title: "New title" }],
          },
        })
      ).ok,
    ).toBe(true);
    await expect(peer.locator("[data-node=cache]")).toContainText("New title");
    const box = (await peer.locator("[data-node=cache]").boundingBox())!;
    const mouse = peer.page().mouse;
    await mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await mouse.down();
    await mouse.move(box.x + box.width / 2 + 50, box.y + box.height / 2, {
      steps: 4,
    });
    await mouse.up();
    await expect.poll(async () => (await read()).rev).toBe(3);
    const moved = (await read()).nodes.find((n) => n.id === "cache")!;
    expect(moved.x).not.toBe(cache.x);
    await root.getByLabel("Tasks and memory").click();
    await root.getByRole("button", { name: "History" }).click();
    await expect(root.locator(".flux-work")).toContainText("#2 · voice");
    await root.getByLabel("Undo change 2").click();
    await expect(peer.locator("[data-node=cache]")).toContainText(cache.title);
    expect((await read()).nodes.find((n) => n.id === "cache")).toEqual({
      ...cache,
      x: moved.x,
      y: moved.y,
    });
  } finally {
    await dispose();
  }
});

test("linked Gateway views, group drag, merge and link visibility stay editable on a live board", async ({
  page,
}) => {
  const root = await openEmptyMap(page);
  const { command, context } = await call(page);
  const update = async (edit: object) => {
    const result = await command({
      action: "graph",
      edit: { action: "update", ...edit },
    });
    expect(result.error).toBeUndefined();
  };
  const arrange = async (op: object) => {
    const result = await command(prepare("organize", op));
    expect(result.error).toBeUndefined();
  };
  const nodes = ["client", "gateway", "iam", "redis", "postgres"].map(
    (id, i) => ({
      ...builtins.find(
        (t) => t.id === ["screen", "gateway", "lock", "cache", "database"][i],
      )!.nodes[0],
      title: ["Клиент", "Gateway", "IAM", "Redis", "PostgreSQL"][i],
      id,
      x: [0, 295, 295, 1000, 1000][i],
      y: i === 2 || i === 4 ? 310 : 0,
      color: ["ice", "mint", "rose", "gold", "violet"][i],
      group: i < 3 ? "Auth" : "Cache",
    }),
  );
  await update({
    nodes,
    links: [
      { id: "login", from: "client", to: "gateway" },
      { id: "verify", from: "gateway", to: "iam" },
      { id: "db", from: "redis", to: "postgres" },
    ],
  });
  await arrange({
    action: "reference",
    ids: ["gateway"],
    name: "Cache",
    newId: "copy",
  });
  await update({
    move: [{ id: "copy", x: 700, y: 0 }],
    links: [{ id: "lookup", from: "copy", to: "redis" }],
  });
  await expect(root.locator("[data-component=gateway]")).toHaveCount(2);
  const header = root.locator("[data-frame=Auth]");
  const at = (id: string) =>
    root.locator("[data-node=" + id + "]").getAttribute("transform");
  const initial = await at("client"),
    fixed = await at("redis");
  const box = (await header.boundingBox())!;
  await page.mouse.move(box.x + 40, box.y + 13);
  await page.mouse.down();
  await page.mouse.move(box.x + 54, box.y + 28, { steps: 5 });
  await page.mouse.up();
  await expect.poll(() => context().sceneRevision).toBe(4);
  expect(await at("client")).not.toBe(initial);
  expect(await at("redis")).toBe(fixed);
  const anchor = await at("gateway");
  if (process.env.BB_THREAD_STORAGE)
    await root.locator(".flux-map").screenshot({
      animations: "disabled",
      path: process.env.BB_THREAD_STORAGE + "/flux-test-areas.png",
    });
  await arrange({
    action: "merge",
    ids: ["gateway", "copy"],
    name: "Auth and cache",
  });
  await expect(root.locator("[data-node]")).toHaveCount(5);
  await expect(root.locator("[data-link]")).toHaveCount(4);
  expect(await at("gateway")).toBe(anchor);
  if (process.env.BB_THREAD_STORAGE)
    await root.locator(".flux-map").screenshot({
      animations: "disabled",
      path: process.env.BB_THREAD_STORAGE + "/flux-test-merged.png",
    });
  await root.getByLabel("Tasks and memory").click();
  await root.getByRole("button", { name: "Layers", exact: true }).click();
  await root.getByLabel("Hide lookup").click();
  await expect(root.locator("[data-link]")).toHaveCount(3);
  await root.getByLabel("Show lookup").click();
  await expect(root.locator("[data-link]")).toHaveCount(4);
  expect(await at("gateway")).toBe(anchor);
  await root.getByLabel("Close workspace").click();
  for (let i = 0; i < 3; i++) await root.getByLabel(/^Undo ·/).click();
  await expect(root.locator("[data-frame]")).toHaveCount(2);
  await expect(root.locator("[data-node]")).toHaveCount(6);
});

test("recording captures local frames and browsing them never edits the map", async ({
  page,
}, info) => {
  const { root, peer, read, dispose } = await openPair(page);
  try {
    const dialog = root.getByRole("dialog", { name: "Sessions" });
    const open = () => root.getByRole("button", { name: /^Sessions/ }).click();
    await open();
    await expect(dialog.getByText("Stop recording")).toHaveCount(0);
    await dialog.getByText("Start recording").click();
    await expect(dialog.getByText("Stop recording")).toBeVisible();
    await dialog.getByLabel("Close sessions").click();
    await expect(peer.getByLabel("Sessions · recording")).toBeVisible();
    const { command } = await call(page);
    const update = (x: number, y: number) =>
      command({
        action: "graph",
        edit: { action: "update", move: [{ id: "gateway", x, y }] },
      });
    expect((await update(626, 103)).ok).toBe(true);
    const captured = page.waitForRequest(
      (r) =>
        r.url().endsWith("/rpc/record") &&
        r.postDataJSON().name === "frame" &&
        r.postDataJSON().data.id === "2",
    );
    expect((await update(899, 335)).ok).toBe(true);
    await (await captured).response();
    await open();
    await dialog.getByText("Stop recording").click();
    await dialog.getByText(/Stopped ·/).click();
    const filter = dialog.getByLabel("Filter events");
    await filter.selectOption("Frames");
    const frames = dialog.locator(".flux-events button");
    await expect(frames.nth(2)).toBeVisible();
    await frames.last().click();
    await expect(dialog.locator("img")).toBeVisible();
    const after = await dialog.locator("img").getAttribute("src");
    await dialog.screenshot({ path: info.outputPath("timeline.png") });
    await dialog.getByText(/^Before #/).click();
    await expect(dialog.locator("img")).not.toHaveAttribute("src", after!);
    await filter.selectOption("Issues");
    await expect(dialog.getByText("No matching events")).toBeVisible();
    await dialog.getByLabel("All sessions").click();
    await dialog.getByText("Delete", { exact: true }).click();
    await dialog.getByText("Confirm deletion").click();
    await expect(dialog.locator(".flux-session")).toHaveCount(0);
    await dialog.getByLabel("Close sessions").click();
    expect(await read()).toMatchObject({
      rev: 3,
      nodes: expect.arrayContaining([
        expect.objectContaining({ id: "gateway", x: 899, y: 335 }),
      ]),
    });
  } finally {
    await dispose();
  }
});

test("voice preserves a relative instruction across a concurrent move in another tab", async ({
  page,
}) => {
  const { root, peer, read, beforePatch, dispose } = await openPair(
    page,
    {},
    { nodes: [demo.nodes![1]] },
  );
  try {
    const { command } = await call(page);
    beforePatch({ rev: 1, move: [{ id: "gateway", x: 1500, y: 420 }] });
    const result = await command({
      action: "graph",
      edit: {
        action: "update",
        nodes: [
          {
            kind: "database",
            title: "Cache",
            id: "redis",
            color: "ice",
            placement: { relativeTo: "gateway", side: "right" },
          },
        ],
        links: [{ id: "lookup", from: "gateway", to: "redis" }],
      },
    });
    expect(result).toMatchObject({
      ok: true,
      sceneRevision: 3,
      layout: { basis: "current", total: 0 },
    });
    await expect(peer.locator("[data-node=redis]")).toHaveCount(1);
    expect((await read()).nodes[1]).toMatchObject({ id: "redis", y: 420 });
    expect((await read()).nodes[1].x).toBeGreaterThan(1500);
    await root.getByLabel(/^Undo ·/).click();
    await expect(peer.locator("[data-node=redis]")).toHaveCount(0);
    expect((await read()).nodes).toMatchObject([
      { id: "gateway", x: 1500, y: 420 },
    ]);
  } finally {
    await dispose();
  }
});

test("voice layout arranges a selection on both panels in one reversible step", async ({
  page,
}) => {
  const initial = {
    nodes: demo
      .nodes!.slice(0, 4)
      .map((n) =>
        n.id === "model" ? { ...n, x: 2000 } : { ...n, x: 200, y: 300 },
      ),
    links: [
      { id: "a", from: "client", to: "gateway" },
      { id: "b", from: "gateway", to: "cache" },
    ],
  };
  const { root, peer, read, dispose } = await openPair(page, {}, initial);
  try {
    const { command } = await call(page);
    const organize = prepare("organize", {
      action: "layout",
      ids: ["client", "gateway", "cache"],
    });
    const start = await read();
    const other = peer.locator("[data-node=client]");
    const prev = await other.getAttribute("transform");
    const result = await command(organize);
    expect(result).toMatchObject({
      ok: true,
      sceneRevision: 2,
      layout: { total: 0 },
    });
    const changed = await read();
    expect(changed.nodes[3]).toEqual(start.nodes[3]);
    expect(changed.nodes[0].x).toBeLessThan(changed.nodes[1].x);
    expect(changed.nodes[1].x).toBeLessThan(changed.nodes[2].x);
    await expect.poll(() => other.getAttribute("transform")).not.toEqual(prev);
    expect(await command(organize)).toMatchObject({
      ok: true,
      sceneRevision: 2,
    });
    await root.getByLabel(/^Undo ·/).click();
    await expect.poll(() => other.getAttribute("transform")).toEqual(prev);
    expect((await read()).nodes).toEqual(start.nodes);
    await peer.getByLabel(/^Redo ·/).click();
    await expect.poll(async () => (await read()).nodes).toEqual(changed.nodes);
  } finally {
    await dispose();
  }
});

test("the built layout keeps an incremental architecture readable in both panel sizes", async ({
  page,
}) => {
  const root = await openEmptyMap(page);
  const { command } = await call(page);
  const map = root.locator(".flux-map");
  let prior: Record<string, string | null> = {};
  for (const edit of architecture) {
    const result = await command({ action: "graph", edit });
    expect(result).toMatchObject({ ok: true, layout: { total: 0 } });
    expect(
      await command({ action: "review", targets: [], option: "" }),
    ).toMatchObject({
      ok: true,
      layout: { total: 0, crossings: 0 },
    });
    const positions = await map
      .locator("[data-node]")
      .evaluateAll((elements) =>
        Object.fromEntries(
          elements.map((n) => [
            n.getAttribute("data-node"),
            n.getAttribute("transform"),
          ]),
        ),
      );
    expect(positions).toMatchObject(prior);
    prior = positions;
  }
  await expect(map.locator("[data-node]")).toHaveCount(12);
  await expect(map.locator("[data-link] [data-label]")).toHaveCount(19);
  for (const width of ["wide", "narrow"]) {
    if (width === "narrow")
      await root.getByLabel("Toggle full screen / Esc").click();
    await root.getByLabel("Fit all").click();
    await expect
      .poll(() =>
        map.evaluate((svg) => {
          const frame = svg.getBoundingClientRect();
          const boxes = Array.from(
            svg.querySelectorAll(
              "[data-link] [data-label] rect, [data-node] [data-decoration]",
            ),
            (e) => e.getBoundingClientRect(),
          );
          return {
            shown: boxes.length,
            clear: boxes.every(
              (a, i) =>
                a.left >= frame.left &&
                a.right <= frame.right &&
                a.top >= frame.top &&
                a.bottom <= frame.bottom &&
                boxes
                  .slice(0, i)
                  .every(
                    (b) =>
                      a.left >= b.right ||
                      a.right <= b.left ||
                      a.top >= b.bottom ||
                      a.bottom <= b.top,
                  ),
            ),
          };
        }),
      )
      .toEqual({ shown: 31, clear: true });
  }
});
