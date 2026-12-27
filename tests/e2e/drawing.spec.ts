import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, type Page, test, type WebSocketRoute } from "@playwright/test";

import { renderFrame } from "../../src/app/canvas/snapshot";
import plugin from "../../src/server";
import { board } from "../../src/server/history";
import type {
  Diagram,
  DrawingCommand,
  Part,
} from "../../src/shared/annotations";
import { demo } from "../../src/shared/examples/demo";
import { empty } from "../../src/shared/scene";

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

async function call(page: Page) {
  const root = page.locator(".flux-root");
  await page.evaluate(() => {
    const ctx = new AudioContext(),
      dest = ctx.createMediaStreamDestination();
    navigator.mediaDevices.getUserMedia = async () => dest.stream;
  });
  let send: (frame: object) => void;
  let version = 0,
    seq = 0;
  const results = new Map<
    string,
    { ok: boolean; error?: string; drawing?: unknown }
  >();
  await page.routeWebSocket(/plugins\/flux\/http\/conversation/, (ws) => {
    send = (frame) => ws.send(JSON.stringify(frame));
    ws.onMessage((data) => {
      const m = JSON.parse(String(data));
      if (m.type === "view") version = m.version;
      if (m.type === "result") results.set(m.id, JSON.parse(m.text));
    });
    send({ type: "ready" });
  });
  await root.getByRole("button", { name: "Voice mode", exact: true }).click();
  await root.getByLabel("Share map").check();
  await root.getByText("Start conversation").click();
  await expect.poll(() => version).toBeGreaterThan(0);
  async function command(command: object, rev = version) {
    const id = String(++seq);
    send({ type: "command", id, version: rev, command });
    await expect.poll(() => results.has(id)).toBe(true);
    return results.get(id)!;
  }
  return {
    command,
    version: () => version,
    interrupt: () => send({ type: "interrupt" }),
    draw: (
      action: DrawingCommand["action"],
      groups: string[] = [],
      parts: DrawingCommand["parts"] = [],
      rev = version,
    ) => command({ action: "draw", edit: { action, groups, parts } }, rev),
  };
}

test("draw, edit, interrupt, save selectively and synchronize shared history across two tabs", async ({
  page,
  context,
}) => {
  test.setTimeout(60000);
  page.setDefaultTimeout(7500);
  const { BB_SERVER_URL: base, BB_THREAD_ID: threadId } = process.env;
  if (!base || !threadId)
    throw Error("Run in a BB thread with Flux installed.");
  const { bb, harness } = createFakePluginHost({ pluginId: "flux" });
  plugin(bb);
  try {
    // Keep scene writes and broadcasts inside an isolated SQLite host. Relay
    // its actual plugin signals over the BB sockets of these two pages only.
    const sockets = new Set<WebSocketRoute>();
    await context.routeWebSocket(/\/ws$/, (ws) => {
      ws.connectToServer();
      sockets.add(ws);
    });
    const read = async () =>
      board.parse(await harness.behavior.callRpc("read", threadId));
    let lostReply = false;
    await context.route("**/plugins/flux/rpc/**", async (route) => {
      const method = new URL(route.request().url()).pathname.split("/").pop()!;
      if (method === "voiceConfigured")
        return route.fulfill({ json: { ok: true, result: true } });
      const signals = harness.inspection.realtimeSignals.length;
      const result = await harness.behavior.callRpc(
        method,
        route.request().postDataJSON(),
      );
      if (method !== "read")
        for (const signal of harness.inspection.realtimeSignals.slice(
          signals,
        )) {
          for (const ws of sockets)
            ws.send(
              JSON.stringify({
                type: "plugin-signal",
                pluginId: "flux",
                ...signal,
              }),
            );
        }
      if (method === "patch" && lostReply) {
        lostReply = false;
        return route.abort();
      }
      await route.fulfill({ json: { ok: true, result } });
    });
    await harness.behavior.callRpc("patch", {
      threadId,
      edit: { rev: 0, ...demo },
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
    const voice = await call(page);
    const { draw } = voice;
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
    await expect(root.getByRole("dialog")).toContainText("GPU · 4 replicas");
    await root.getByLabel("Close drawings").click();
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
    await expect(root.locator('[data-card="diagram"]')).toContainText(
      "HYPOTHESIS",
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
    await expect(root.locator("[data-drawing][data-draft]")).toHaveCount(3);
    const beforeErase = voice.version();
    expect((await draw("remove", ["plan"])).ok).toBe(true);
    expect((await draw("put", ["plan"], [sketch], beforeErase)).ok).toBe(false);
    await expect(root.locator("[data-block]")).toHaveCount(0);
    await root.getByLabel("Undo drawing").click();
    await expect(root.locator("[data-block]")).toHaveCount(4);
    expect((await draw("preview_save", ["gpu"])).ok).toBe(true);
    await expect(root.getByLabel("Save gpu")).toBeChecked();
    await expect(root.getByLabel("Save plan")).not.toBeChecked();
    await root.getByLabel("Save plan").check();
    await expect(peer.locator("[data-drawing]")).toHaveCount(0);
    expect((await read()).rev).toBe(1);
    lostReply = true;
    await root.getByText("Save to map", { exact: true }).click();
    await expect(root.locator("[data-drawing][data-draft]")).toHaveCount(1);
    await expect(peer.locator("[data-drawing]")).toHaveCount(2);
    await expect(peer.locator(outline)).toHaveCSS("stroke", "rgb(255, 0, 0)");
    await expect(
      peer.locator("[data-card=vector] [data-layer=satellite] path"),
    ).toHaveCSS("fill", "rgb(255, 204, 0)");
    const saved = await read();
    expect(saved.rev).toBe(2);
    expect(saved.annotations).toHaveLength(2);
    expect(saved.annotations![0].offsets).toHaveLength(1);
    expect(saved.links).toHaveLength(demo.links!.length);
    await root.getByLabel("End conversation").click();
    await expect(root.locator("[data-drawing][data-draft]")).toHaveCount(1);
    await root.getByRole("button", { name: "Save", exact: true }).click();
    await peer.getByLabel(/^Undo ·/).click();
    await expect(root.locator("[data-drawing]")).toHaveCount(1);
    await expect(root.getByRole("alert")).toContainText("Map changed");
    await expect(root.getByText("Save to map", { exact: true })).toBeDisabled();
    await root.getByText("Cancel", { exact: true }).click();
    await peer.getByLabel(/^Redo ·/).click();
    await expect(root.locator("[data-drawing]")).toHaveCount(3);
    await root.getByLabel("Undo drawing").click();
    await expect(root.locator("[data-drawing][data-draft]")).toHaveCount(0);
    await expect(root.locator("[data-drawing]")).toHaveCount(2);
    await root.locator(".flux-ink-count").click();
    await root.getByText("Remove…").first().click();
    await root.getByText("Remove from map", { exact: true }).click();
    await expect(peer.locator("[data-drawing]")).toHaveCount(1);
    await expect(peer.locator("[data-block]")).toHaveCount(4);
    expect((await read()).rev).toBe(5);
  } finally {
    await harness.lifecycle.dispose();
  }
});

test("an empty map accepts a standalone sketch and ordinary snapshots stay private", async ({
  page,
}) => {
  const { BB_SERVER_URL: base, BB_THREAD_ID: threadId } = process.env;
  if (!base || !threadId)
    throw Error("Run in a BB thread with Flux installed.");
  await page.route("**/plugins/flux/rpc/**", (route) => {
    const method = new URL(route.request().url()).pathname.split("/").pop();
    if (method === "voiceConfigured")
      return route.fulfill({ json: { ok: true, result: true } });
    if (method !== "read") return route.abort();
    return route.fulfill({
      json: { ok: true, result: { ...empty, canUndo: false, canRedo: false } },
    });
  });
  await page.goto(new URL("/threads/" + threadId, base).href, {
    waitUntil: "domcontentloaded",
  });
  await page.getByRole("button", { name: "Flux", exact: true }).click();
  const root = page.locator(".flux-root");
  await root.getByLabel("Toggle full screen / Esc").click();
  const { draw, command } = await call(page);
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
      action: "draw",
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
  expect((await draw("undo")).ok).toBe(true);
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
  await root.getByLabel("End conversation").click();
  await expect(root.locator(".flux-start")).toHaveCount(0);
  await root.getByLabel("Clear drafts").click();
  await expect(root.locator(".flux-start")).toBeVisible();
});
