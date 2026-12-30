import { createServer } from "node:http";

import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, test as baseTest } from "@playwright/test";

import { renderFrame } from "../../src/app/canvas/snapshot";
import plugin from "../../src/server";
import { browserWindows } from "../../src/server/browser";
import { board } from "../../src/server/history";
import { demo } from "../../src/shared/examples/demo";
import { vectors } from "../../src/shared/examples/vectors";
import { browserBar, type Patch, type Scene } from "../../src/shared/scene";
import { createMap, threadSdk } from "../maps";
import { calculator, scenario } from "../widgets";

const isMac = process.platform === "darwin";
const undoLabel = isMac ? "Undo · ⌘Z" : "Undo · Ctrl+Z";
const redoLabel = isMac ? "Redo · ⇧⌘Z" : "Redo · Ctrl+Shift+Z";

// Real RPC handlers and SQLite in an isolated host, never the user's scene.
const test = baseTest.extend<{
  flux: {
    board: string;
    current: Scene;
    patch: (edit: Patch) => Promise<void>;
  };
}>({
  flux: async ({ page }, runTest) => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "flux",
      sdk: threadSdk(),
    });
    try {
      plugin(bb);
      const thread = process.env.BB_THREAD_ID ?? "e2e-thread";
      const { id: boardId } = await createMap(harness, thread, "E2E");
      const flux = {
        board: boardId,
        current: board.parse(
          await harness.behavior.callRpc("read", {
            thread,
            board: boardId,
          }),
        ),
        async patch(edit: Patch) {
          flux.current = board.parse(
            await harness.behavior.callRpc("patch", {
              thread,
              board: boardId,
              edit,
            }),
          );
        },
      };
      await page.route("**/plugins/flux/rpc/**", async (route) => {
        const method = new URL(route.request().url()).pathname
          .split("/")
          .pop()!;
        try {
          const result = await harness.behavior.callRpc(
            method,
            route.request().postDataJSON(),
          );
          if (["read", "patch", "history"].includes(method))
            flux.current = board.parse(result);
          await route.fulfill({ json: { ok: true, result } });
        } catch (error) {
          await route.fulfill({
            status: 409,
            json: { ok: false, error: { message: String(error) } },
          });
        }
      });
      await runTest(flux);
    } finally {
      await harness.lifecycle.dispose();
    }
  },
});

test.use({ channel: "chrome", viewport: { width: 1480, height: 940 } });
test("the visible map watches CLI requests on BB's socket and returns a PNG", async ({
  page,
  flux,
}) => {
  const { BB_SERVER_URL: base, BB_THREAD_ID: threadId } = process.env;
  if (!threadId || !base)
    throw Error("Run in a BB thread with Flux installed.");
  await flux.patch({ ...demo, rev: 0 });
  const ticket = crypto.randomUUID();
  const changes: string[] = [];
  page.on("websocket", (socket) => {
    socket.on("framesent", ({ payload }) => {
      if (typeof payload !== "string" || !payload.includes("captureQueue"))
        return;
      const event = JSON.parse(payload);
      for (const target of event.targets ?? [event.target]) {
        if (
          target?.kind === "plugin-read" &&
          target.pluginId === "flux" &&
          target.method === "captureQueue" &&
          target.read.input.thread === threadId &&
          target.read.input.board === flux.board
        )
          changes.push(event.type);
      }
    });
  });
  await page.route("**/plugins/flux/rpc/captureQueue", (route) =>
    route.fulfill({ json: { ok: true, result: [ticket] } }),
  );
  // The panel's real board selection is enough for the frame ticket check.
  await page.goto(new URL("/threads/" + threadId, base).href, {
    waitUntil: "domcontentloaded",
  });
  const toggle = page
    .getByRole("button", { name: "Flux", exact: true })
    .first();
  const frame = page.waitForRequest("**/plugins/flux/rpc/frame");
  await toggle.click();
  expect((await frame).postDataJSON()).toMatchObject({
    thread: threadId,
    board: flux.board,
    ticket,
    png: expect.stringMatching(/^iVBORw0KGgo/),
  });
  await expect.poll(() => changes.at(-1)).toBe("subscribe");
  await toggle.click();
  await expect.poll(() => changes.at(-1)).toBe("unsubscribe");
});

test("the BB panel supports gestures, selection, conflict handling and animation controls", async ({
  page,
  flux,
}) => {
  const { BB_SERVER_URL: base, BB_THREAD_ID: id } = process.env;
  if (!id || !base)
    throw Error("Run this test in a BB thread with Flux installed");
  await flux.patch({ ...demo, rev: 0 });
  await page.goto(new URL("/threads/" + id, base).href, {
    waitUntil: "domcontentloaded",
  });
  const root = page.locator(".flux-root");
  await page.getByRole("button", { name: "Flux", exact: true }).click();
  const gateway = root.getByRole("button", { name: "AI Gateway", exact: true });
  await expect(gateway).toBeVisible();
  await gateway.click();
  await expect(root.locator(".flux-info")).toContainText("POST /chat");
  const rect = await gateway.boundingBox();
  if (!rect) throw Error("Node not found");
  async function drag(dx: number) {
    await page.mouse.move(
      rect!.x + rect!.width / 2,
      rect!.y + rect!.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      rect!.x + rect!.width / 2 + dx,
      rect!.y + rect!.height / 2 - 4,
      { steps: 5 },
    );
    await page.mouse.up();
  }
  await drag(36);
  await expect.poll(() => flux.current.rev).toBe(2);
  expect(flux.current.nodes[1].x).toBeGreaterThan(370);
  await flux.patch({ rev: 2, move: [{ id: "gateway", x: 380, y: 240 }] });
  await drag(-25);
  await expect(root.getByRole("alert")).toBeVisible();
  expect(flux.current.rev).toBe(3);
  await root.getByRole("button", { name: "Close", exact: true }).click();
  const zoom = root.locator(".flux-zoom");
  const initial = await zoom.innerText();
  await zoom.getByLabel("Zoom in").click();
  await expect(zoom).not.toHaveText(initial);
  await zoom.getByLabel("Fit all").click();
  await root.getByLabel("Pause animations").click();
  await expect(root.locator("animateMotion")).toHaveCount(0);
  await root.getByLabel("Resume animations").click();
  await expect(root.locator("animateMotion")).toHaveCount(6);
  await root.getByLabel("Toggle full screen / Esc").click();
  await expect
    .poll(() => page.evaluate(() => !!document.fullscreenElement))
    .toBe(true);
});

test("speech uses a local English voice and cancels playback when disabled", async ({
  page,
  flux,
}) => {
  const { BB_SERVER_URL: base, BB_THREAD_ID: id } = process.env;
  if (!id || !base)
    throw Error("Run this test in a BB thread with Flux installed");
  await flux.patch({ ...demo, rev: 0 });
  await page.goto(new URL("/threads/" + id, base).href, {
    waitUntil: "domcontentloaded",
  });
  const speech = await page.evaluateHandle(() => {
    const voices = [
      { localService: false, lang: "en-US" },
      { localService: true, lang: "fr-FR" },
    ];
    const calls: string[] = [];
    Object.defineProperty(window, "SpeechSynthesisUtterance", {
      value: class {
        constructor(public text: string) {}
      },
    });
    Object.defineProperty(window, "speechSynthesis", {
      value: {
        getVoices: () => voices,
        speak: (msg: SpeechSynthesisUtterance) =>
          calls.push(msg.voice?.lang + " " + msg.text),
        cancel: () => calls.push("cancel"),
      },
    });
    return { voices, calls };
  });
  await page.getByRole("button", { name: "Flux", exact: true }).click();
  const root = page.locator(".flux-root");
  await expect(root.locator(".flux-info")).toContainText(demo.say!);
  const enable = root.getByLabel("Read agent updates aloud");
  await enable.click();
  await expect(root.getByRole("alert")).toContainText("local English voice");
  expect(await speech.evaluate((state) => state.calls)).toEqual([]);

  await speech.evaluate(({ voices }) =>
    voices.push({ localService: true, lang: "en-GB" }),
  );
  await enable.click();
  await expect(root.getByRole("alert")).toHaveCount(0);
  await root.getByLabel("Turn off speech").click();
  await expect(enable).toHaveAttribute("aria-pressed", "false");
  expect(await speech.evaluate((state) => state.calls)).toEqual([
    "en-GB " + demo.say,
    "cancel",
  ]);
});

test("zoom opens the targeted node at any depth", async ({ page, flux }) => {
  const { BB_SERVER_URL: base, BB_THREAD_ID: id } = process.env;
  if (!id || !base)
    throw Error("Run this test in a BB thread with Flux installed");
  await flux.patch({
    ...demo,
    rev: 0,
    nodes: [
      ...demo.nodes!,
      {
        id: "access_keys",
        parent: "cache",
        kind: "table",
        x: 0,
        y: 0,
        title: "keys",
        color: "mint",
        columns: [{ name: "token_id", type: "uuid", key: "PK" }],
      },
      {
        id: "fn",
        parent: "access_keys",
        kind: "function",
        title: "verify()",
        x: 0,
        y: 0,
        color: "ice",
      },
    ],
  });
  await page.goto(new URL("/threads/" + id, base).href, {
    waitUntil: "domcontentloaded",
  });
  const root = page.locator(".flux-root");
  await page.getByRole("button", { name: "Flux", exact: true }).click();
  const layer = root.locator(".flux-map");
  const target = root.locator('[data-node="cache"]');
  await target.hover();
  const original = await root.locator(".flux-zoom").innerText();
  await page.mouse.wheel(0, -550);
  await expect(layer).toHaveAttribute("data-level", "cache");
  await expect(root.getByText("token_id", { exact: true })).toBeVisible();
  await expect(target).toHaveCount(0);
  const overview = await root.locator(".flux-zoom").innerText();
  for (let i = 0; i < 5; i++) {
    await page.mouse.wheel(0, -45);
    await page.waitForTimeout(100);
  }
  await expect(root.locator(".flux-zoom")).toHaveText(overview);
  await root.locator('[data-node="access_keys"]').dblclick();
  await expect(layer).toHaveAttribute("data-level", "access_keys", {
    timeout: 2000,
  });
  await root.getByLabel("Up one level").click();
  await expect(layer).toHaveAttribute("data-level", "cache");
  await page.waitForTimeout(450);
  await layer.hover();
  await page.mouse.wheel(0, 200);
  await expect(layer).toHaveAttribute("data-level", "");
  for (let i = 0; i < 5; i++) {
    await page.mouse.wheel(0, 25);
    await page.waitForTimeout(100);
  }
  await expect(root.locator(".flux-zoom")).toHaveText(original);
  // Keyboard + wheel produces the same ctrlKey wheel events as a trackpad pinch.
  await target.hover();
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -120);
  await page.keyboard.up("Control");
  await expect(layer).toHaveAttribute("data-level", "cache");
  await root.getByLabel("Up one level").click();
  await target.locator("[data-inside]").click();
  await expect(layer).toHaveAttribute("data-level", "cache");
  await root.getByLabel("Up one level").click();
  await root.locator('[data-node="gateway"]').hover();
  await page.mouse.wheel(0, -650);
  await expect(layer).toHaveAttribute("data-level", "");
  await expect(root.locator(".flux-zoom")).not.toHaveText(original);
  expect(flux.current.rev).toBe(1);
});

test("rapid undo and redo keep the camera fixed even across an empty map", async ({
  page,
  flux,
}) => {
  const { BB_SERVER_URL: base, BB_THREAD_ID: id } = process.env;
  if (!id || !base)
    throw Error("Run this test in a BB thread with Flux installed");
  const node = demo.nodes![0];
  for (let rev = 0; rev < 10; rev++) {
    await flux.patch({ rev, nodes: [{ ...node, x: rev * 10 }] });
  }
  await page.goto(new URL("/threads/" + id, base).href, {
    waitUntil: "domcontentloaded",
  });
  await page.getByRole("button", { name: "Flux", exact: true }).click();
  const root = page.locator(".flux-root");
  const tile = root.locator("[data-node]");
  await expect(tile).toHaveAttribute("transform", `translate(90 ${node.y})`);
  const map = root.locator(".flux-map");
  await root.getByLabel("Zoom in").click();
  const box = (await map.boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + 30);
  await page.mouse.down();
  await page.mouse.move(box.x + 50, box.y + 65, { steps: 4 });
  await page.mouse.up();
  const camera = () =>
    tile.evaluate((el) => {
      const m = (el.parentNode as SVGGElement).getScreenCTM()!;
      return [m.a, m.e, m.f];
    });
  const view = await camera();
  expect(flux.current.rev).toBe(10);
  for (let i = 0; i < 3; i++) await page.keyboard.press("ControlOrMeta+z");
  await expect(tile).toHaveAttribute("transform", `translate(60 ${node.y})`);
  expect(await camera()).toEqual(view);
  for (let i = 0; i < 7; i++) await page.keyboard.press("ControlOrMeta+z");
  await expect(root.getByText("What would you like to explore?")).toBeVisible();
  await expect(root.getByLabel(undoLabel)).toBeDisabled();
  for (let i = 0; i < 10; i++)
    await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect(tile).toHaveAttribute("transform", `translate(90 ${node.y})`);
  expect(await camera()).toEqual(view);
  expect(flux.current.rev).toBe(30);
  await expect(root.getByLabel(redoLabel)).toBeDisabled();
});

test("embedded Chrome supports input, scrolling, resizing without reloading and closing", async ({
  page,
  flux,
}) => {
  const { BB_SERVER_URL: base, BB_THREAD_ID: id } = process.env;
  if (!id || !base)
    throw Error("Run this test in a BB thread with Flux installed");
  const windows = browserWindows("temporary");
  let visits = 0;
  const site = createServer((req, res) => {
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (req.url === "/next") {
      res.end(`<body style="background:#0000ff"><input autofocus><script>
        document.querySelector('input').oninput = e => {
          if(e.target.value === 'x'.repeat(100001)+'конец') document.body.style.background='#00ff00'
        }
      </script></body>`);
      return;
    }
    if (req.url === "/") visits++;
    // Sample the scrolled content itself, without waiting for a scroll
    // handler to repaint a second frame in the screencast.
    res.end(`<!doctype html><style>
      html{background:#ff0000}html:has(input:valid){background:#00ff00}
      input{width:240px;height:60px}
      a{display:block;width:180px;height:60px}
      main{position:absolute;inset:200px 0 auto;height:2800px;background:#0000ff}
      </style><input required pattern="flux"><a href="/next">Next</a><main></main>`);
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  try {
    const addr = site.address();
    if (!addr || typeof addr === "string") throw Error("No port assigned");
    const node = {
      id: "web",
      kind: "browser",
      x: 0,
      y: 0,
      title: "Test",
      color: "ice",
      width: 720,
      height: 420,
      url: "http://127.0.0.1:" + addr.port,
    } as const;
    await flux.patch({ rev: 0, nodes: [node] });
    await page.routeWebSocket(
      /\/plugins\/flux\/http\/browser\?/,
      async (ws) => {
        const session = windows.connect(node);
        const client = {
          readyState: 1,
          send: (data: string | Uint8Array) =>
            ws.send(typeof data === "string" ? data : Buffer.from(data)),
          close: (code?: number, reason?: string) =>
            void ws.close({ code, reason }),
        };
        ws.onMessage((data) => session.onMessage!(client, data));
        ws.onClose(() => session.onClose!(client, { code: 1000, reason: "" }));
        await session.onOpen!(client);
      },
    );
    await page.goto(new URL("/threads/" + id, base).href, {
      waitUntil: "domcontentloaded",
    });
    await page.getByRole("button", { name: "Flux", exact: true }).click();
    const root = page.locator(".flux-root");
    const canvas = root.locator(".flux-viewport canvas");
    const color = () =>
      canvas.evaluate((el: HTMLCanvasElement) => {
        const [r, g, b] = el
          .getContext("2d")!
          .getImageData(300, 100, 1, 1).data;
        return [r, g, b].findIndex(
          (x, i, channels) => x > 200 && channels[(i + 1) % 3] < 50,
        );
      });
    // A cold second Chrome process can take longer than a frame update.
    await expect(canvas).toHaveAttribute("width", String(node.width), {
      timeout: 15_000,
    });
    await expect.poll(color).toBe(0);
    const box = (await canvas.boundingBox())!;
    await page.mouse.click(box.x + box.width * 0.1, box.y + box.height * 0.1);
    await page.keyboard.type("flux");
    await expect.poll(color).toBe(1);
    await page.keyboard.press("ControlOrMeta+z");
    // The pre-undo frame is also green. Observe undo before testing redo.
    await expect.poll(color).toBe(0);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expect.poll(color).toBe(1);
    expect(flux.current.rev).toBe(1);
    const initial = await root.locator(".flux-zoom").innerText();
    await canvas.hover();
    await page.mouse.wheel(0, 200);
    await expect.poll(color).toBe(2);
    await expect(root.locator(".flux-zoom")).toHaveText(initial);
    const grip = (await root.locator("[data-resize]").boundingBox())!;
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip.x - 45, grip.y - 35, { steps: 5 });
    await page.mouse.up();
    await expect.poll(() => flux.current.rev).toBe(2);
    const resized = flux.current.nodes[0];
    if (resized.kind !== "browser") throw Error("Browser window not found");
    expect(resized.width).toBeLessThan(node.width);
    expect(resized.x - resized.width / 2).toBe(-node.width / 2);
    await expect(canvas).toHaveAttribute("width", String(resized.width));
    await expect.poll(color).toBe(2);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(canvas).toHaveAttribute("width", String(node.width));
    expect(flux.current.nodes[0]).toEqual(node);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expect(canvas).toHaveAttribute("width", String(resized.width));
    expect(flux.current.nodes[0]).toEqual(resized);
    await expect.poll(color).toBe(2);
    await canvas.hover();
    await page.mouse.wheel(0, -500);
    await expect.poll(color).toBe(1);
    expect(visits).toBe(1);
    await root.getByLabel("Fit window").click();
    const focused = (await canvas.boundingBox())!;
    await page.mouse.click(
      focused.x + (focused.width * 40) / resized.width,
      focused.y + (focused.height * 97) / (resized.height - browserBar),
    );
    await expect.poll(color).toBe(2);
    await root.getByLabel("Go back").click();
    await expect.poll(color).toBe(1);
    await root.getByLabel("Go forward").click();
    await expect.poll(color).toBe(2);
    await canvas.evaluate((el) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", "x".repeat(100001) + "конец");
      el.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await expect.poll(color).toBe(1);
    await root.getByLabel("Close window").click();
    await expect(canvas).toHaveCount(0);
    expect(flux.current.nodes).toHaveLength(0);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(canvas).toHaveCount(1);
    expect(flux.current.nodes).toEqual([resized]);
    await root.getByLabel(redoLabel).click();
    await expect(canvas).toHaveCount(0);
  } finally {
    await windows.dispose();
    site.close();
  }
});

test("the gallery keeps the map intact and adds a layered drawing that can pause on the current frame", async ({
  page,
  flux,
}) => {
  const { BB_SERVER_URL: base, BB_THREAD_ID: id } = process.env;
  if (!id || !base)
    throw Error("Run this test in a BB thread with Flux installed");
  await flux.patch({ ...demo, rev: 0 });
  const before = flux.current;
  await page.goto(new URL("/threads/" + id, base).href, {
    waitUntil: "domcontentloaded",
  });
  await page.getByRole("button", { name: "Flux", exact: true }).click();
  const root = page.locator(".flux-root");
  const gallery = root.locator(".flux-gallery");
  const map = root.locator(".flux-map");
  await root.getByLabel("Node gallery").click();
  await gallery.getByLabel("Library section").selectOption("Анимации");
  await expect(gallery.locator(".flux-samples button")).toHaveCount(
    vectors.length,
  );
  await gallery.getByRole("button", { name: "Queue", exact: true }).click();
  expect(flux.current).toEqual(before);
  await root.getByRole("button", { name: "Add to map" }).click();
  await expect(gallery).toHaveCount(0);
  const node = flux.current.nodes.at(-1)!;
  expect(node.kind).toBe("vector");
  expect(flux.current.nodes.slice(0, -1)).toEqual(before.nodes);
  expect(flux.current.links).toEqual(before.links);
  const packet = map.locator('[data-layer="packet0"] path');
  const position = () =>
    packet.evaluate((el: SVGPathElement) => el.getCTM()!.e);
  await expect(packet).toHaveCount(1);
  const first = await position();
  await expect
    .poll(async () => Math.abs((await position()) - first))
    .toBeGreaterThan(1);
  await root.getByLabel("Pause animations").click();
  await expect
    .poll(() =>
      packet.evaluate((el: SVGPathElement) =>
        el.ownerSVGElement!.animationsPaused(),
      ),
    )
    .toBe(true);
  const stopped = await position();
  const frameErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error" && msg.text().includes("attribute transform"))
      frameErrors.push(msg.text());
  });
  const pausedFrame = await map.evaluate(renderFrame);
  await page.waitForTimeout(300);
  expect(await position()).toBeCloseTo(stopped, 3);
  expect((await map.evaluate(renderFrame)) === pausedFrame).toBe(true);
  expect(frameErrors).toEqual([]);
  await root.getByLabel("Resume animations").click();
  await expect
    .poll(async () => Math.abs((await position()) - stopped))
    .toBeGreaterThan(1);
  expect((await map.evaluate(renderFrame)) === pausedFrame).toBe(false);
  const block = map.locator('[data-node="' + node.id + '"]');
  const box = (await block.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(
    box.x + box.width / 2 - 26,
    box.y + box.height / 2 + 50,
    { steps: 4 },
  );
  await page.mouse.up();
  await expect.poll(() => flux.current.rev).toBe(3);
  expect(flux.current.nodes.at(-1)!.x).toBeLessThan(node.x);
  const moved = flux.current.nodes.at(-1);
  await root.getByLabel("Zoom in").click();
  const zoom = await root.locator(".flux-zoom").innerText();
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => flux.current.nodes.at(-1)).toEqual(node);
  await expect(root.locator(".flux-zoom")).toHaveText(zoom);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(block).toHaveCount(0);
  expect(flux.current.nodes).toEqual(before.nodes);
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect.poll(() => flux.current.nodes.at(-1)).toEqual(moved);
  await expect(root.locator(".flux-zoom")).toHaveText(zoom);
  const toggle = page
    .getByTestId("app-page-header-content-row")
    .getByRole("button", { name: "Flux", exact: true });
  // BB keeps hidden tabs mounted. Check the actual animation on hide and reveal.
  await toggle.click();
  await expect(map).toHaveAttribute("data-animate", "false");
  await toggle.click();
  await expect(map).toHaveAttribute("data-animate", "true");
  const resumed = await position();
  await expect
    .poll(async () => Math.abs((await position()) - resumed))
    .toBeGreaterThan(1);
});

test("widget controls keep local undo, dragging and map history independent", async ({
  page,
  flux,
}, testInfo) => {
  const { BB_SERVER_URL: base, BB_THREAD_ID: id } = process.env;
  if (!id || !base)
    throw Error("Run this test in a BB thread with Flux installed");
  const child = {
    id: "child",
    kind: "service",
    title: "Inside",
    parent: calculator.id,
    x: 0,
    y: 0,
    color: "ice",
  } as const;
  await flux.patch({ rev: 0, nodes: [calculator, child] });
  await page.goto(new URL("/threads/" + id, base).href, {
    waitUntil: "domcontentloaded",
  });
  await page.getByRole("button", { name: "Flux", exact: true }).click();
  const root = page.locator(".flux-root");
  const widget = root.getByRole("group", { name: "Calculator" });
  const a = widget.getByLabel("First");
  const result = widget.locator("output");
  await expect(result).toHaveText("21");
  await expect(widget.getByRole("button", { name: "÷" })).toBeInViewport({
    ratio: 0.99,
  });
  await expect(result).toBeInViewport({ ratio: 0.99 });
  await a.click();
  await expect(a).toBeFocused();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("12,5");
  await expect(result).toHaveText("15.5");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(a).toHaveValue("18");
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect(a).toHaveValue("12,5");
  await widget.getByRole("button", { name: "×" }).click();
  await expect(result).toHaveText("37.5");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(widget).toBeVisible();
  await expect(result).toHaveText("37.5");
  expect(flux.current.rev).toBe(1);
  await root.screenshot({ path: testInfo.outputPath("calculator.png") });
  await widget.locator("[data-inside]").click();
  await root.getByLabel("Up one level").click();
  await expect(result).toHaveText("37.5");
  await root.getByLabel("Zoom out").click();
  const bar = (await widget.locator(".flux-widget-bar").boundingBox())!;
  await page.mouse.move(bar.x + 36, bar.y + 18);
  await page.mouse.down();
  await page.mouse.move(bar.x + 69, bar.y + 28, { steps: 5 });
  await page.mouse.up();
  await expect.poll(() => flux.current.rev).toBe(2);
  expect(flux.current.nodes[0].x).toBeGreaterThan(0);
  await root.getByLabel(undoLabel).click();
  await expect.poll(() => flux.current.rev).toBe(3);
  expect(flux.current.nodes).toEqual([calculator, child]);
  await expect(result).toHaveText("37.5");
  await widget.getByLabel("Second").fill("0");
  await widget.getByRole("button", { name: "÷" }).click();
  await expect(result).toHaveText("Division by zero");
  await root.getByLabel(redoLabel).click();
  await expect.poll(() => flux.current.rev).toBe(4);
  await expect(result).toHaveText("Division by zero");
  await widget.getByLabel("Reset widget").click();
  await expect(result).toHaveText("21");
  expect(flux.current.rev).toBe(4);
  await a.fill("10");
  await root.getByLabel(undoLabel).click();
  await expect(result).toHaveText("13");
  await root.getByLabel(undoLabel).click();
  await expect(widget).toHaveCount(0);
  await root.getByLabel(redoLabel).click();
  await expect(result).toHaveText("21");
});

test("interactive diagram updates neighboring nodes and wires without persisting input", async ({
  page,
  flux,
}, testInfo) => {
  const { BB_SERVER_URL: base, BB_THREAD_ID: id } = process.env;
  if (!id || !base)
    throw Error("Run this test in a BB thread with Flux installed");
  await flux.patch(scenario);
  const original = flux.current;
  await page.goto(new URL("/threads/" + id, base).href, {
    waitUntil: "domcontentloaded",
  });
  await page.getByRole("button", { name: "Flux", exact: true }).click();
  const root = page.locator(".flux-root");
  const widget = root.getByRole("group", { name: "Client" });
  const api = root.locator('[data-node="api"]');
  const wire = root.locator('[data-link="call"]');
  const dots = wire.locator("animateMotion");
  await expect(dots).toHaveCount(2);
  await widget.getByRole("button", { name: "Failure" }).click();
  await expect(dots).toHaveCount(0);
  await expect(wire).toHaveText("503 Unavailable");
  await expect(api.locator("g[color]").first()).toHaveAttribute(
    "color",
    "#ff8499",
  );
  const path = widget.getByLabel("Path");
  await path.dblclick();
  await expect(path).toBeFocused();
  const frame = () => root.locator(".flux-map").evaluate(renderFrame);
  const before = await frame();
  await path.fill("/orders/123");
  await expect(api.locator("[data-detail]")).toHaveText("/orders/123");
  expect((await frame()) === before).toBe(true);
  await root.screenshot({ path: testInfo.outputPath("diagram.png") });
  await widget.getByLabel("Flow").selectOption("flow");
  await expect(dots.first()).toHaveAttribute("dur", "3.3s");
  const slider = widget.getByRole("slider", { name: "Clients" });
  await slider.press("ArrowRight");
  await expect(slider).toHaveValue("3");
  await widget.getByLabel("Show API").click();
  await expect(api).toHaveCount(0);
  await expect(wire).toHaveCount(0);
  await widget.getByLabel("Reset widget").click();
  await expect(api.locator("[data-detail]")).toHaveText("/orders");
  await expect(wire).toHaveText("200 OK");
  await expect(slider).toHaveValue("2");
  expect(flux.current).toEqual(original);
});
test("library inserts independent booking nodes, saves an editable copy and undoes one insertion", async ({
  page,
  flux,
}) => {
  const { BB_SERVER_URL: base, BB_THREAD_ID: id } = process.env;
  if (!base || !id) throw Error("Run in BB with Flux");
  await page.goto(new URL("/threads/" + id, base).href, {
    waitUntil: "domcontentloaded",
  });
  await page.getByRole("button", { name: "Flux", exact: true }).click();
  const root = page.locator(".flux-root");
  const gallery = root.locator(".flux-gallery");
  await root.getByLabel("Node gallery").click();
  await gallery.getByLabel("Find template").fill("бронирование");
  await gallery
    .getByRole("button", { name: "Бронирование", exact: true })
    .click();
  await gallery.getByRole("button", { name: "Add to map" }).click();
  await expect(root.locator("[data-node]")).toHaveCount(4);
  expect(flux.current.links).toHaveLength(4);
  const before = flux.current;
  await root.getByLabel("Node gallery").click();
  await gallery.getByRole("button", { name: "From selection" }).click();
  await gallery.getByLabel("Template name").fill("Visitor");
  await gallery.getByRole("button", { name: "Save template" }).click();
  await gallery.getByRole("button", { name: "Visitor" }).click();
  await gallery.getByLabel("Title", { exact: true }).fill("Второй гость");
  await gallery.getByRole("button", { name: "Add to map" }).click();
  await expect(root.locator("[data-node]")).toHaveCount(5);
  expect(flux.current.nodes.at(-1)?.title).toBe("Второй гость");
  expect(flux.current.nodes[0]).toEqual(before.nodes[0]);
  await root.getByLabel(undoLabel).click();
  await expect(root.locator("[data-node]")).toHaveCount(4);
  expect(flux.current.nodes).toEqual(before.nodes);
  await root.getByLabel("Node gallery").click();
  await gallery.getByLabel("Library section").selectOption("mine");
  await gallery.getByRole("button", { name: "Visitor" }).click();
  await gallery.getByRole("button", { name: "Delete template" }).click();
  await gallery.getByRole("button", { name: "Confirm deletion" }).click();
  await expect(gallery.getByRole("button", { name: "Visitor" })).toHaveCount(0);
});

test("gallery widget controls set initial values and canvas input stays local", async ({
  page,
  flux,
}) => {
  const { BB_SERVER_URL: base, BB_THREAD_ID: id } = process.env;
  if (!base || !id) throw Error("Run in BB with Flux");
  await page.goto(new URL("/threads/" + id, base).href, {
    waitUntil: "domcontentloaded",
  });
  await page.getByRole("button", { name: "Flux", exact: true }).click();
  const root = page.locator(".flux-root");
  const gallery = root.locator(".flux-gallery");
  await root.getByLabel("Node gallery").click();
  await gallery.getByLabel("Library section").selectOption("Управление");
  const edit = gallery.locator(".flux-editor");
  const select = async (name: string) => {
    await gallery.getByRole("button", { name, exact: true }).click();
    await expect(edit.locator(".flux-widget")).toBeVisible();
  };
  await expect(
    gallery.locator(".flux-thumbs svg[viewBox='0 0 144 84']"),
  ).toHaveCount(8);
  await expect(
    gallery.locator(".flux-thumbs :is(button,input,select)"),
  ).toHaveCount(0);
  await select("Число");
  await edit.getByLabel("Значение").fill("3,5");
  await select("Поле ввода");
  await edit.getByLabel("Текст").fill("Гость");
  await select("Калькулятор");
  await edit.getByLabel("Ночей").fill("4");
  await expect(edit.locator("output")).toHaveText("2000");
  await select("Счётчик");
  await edit.getByLabel("Количество").fill("4");
  await edit.getByRole("button", { name: "Сбросить" }).click();
  await expect(edit.getByLabel("Количество")).toHaveValue("0");
  await select("Кнопка");
  await edit.getByRole("button", { name: "Старт" }).click();
  await expect(edit.locator("output")).toHaveText("Готово");
  await select("Переключатель");
  await edit.getByRole("checkbox").uncheck();
  await select("Выбор");
  await edit.getByLabel("Вариант").selectOption("B");
  await select("Ползунок");
  const slider = edit.getByRole("slider", { name: "Уровень" });
  await slider.press("End");
  await expect(slider).toHaveValue("100");
  await edit.getByLabel("Reset widget").click();
  await expect(slider).toHaveValue("50");
  await slider.press("ArrowRight");
  await expect(slider).toHaveValue("51");
  expect(flux.current.nodes).toHaveLength(0);
  await edit.getByRole("button", { name: "Add to map" }).click();
  const live = root.locator(".flux-map").getByRole("slider");
  await expect(live).toHaveValue("51");
  expect(flux.current.nodes).toMatchObject([
    { kind: "widget", initial: { v: "51" } },
  ]);
  const before = flux.current;
  await live.press("ArrowRight");
  await expect(live).toHaveValue("52");
  expect(flux.current).toEqual(before);
  await root.getByLabel(undoLabel).click();
  await expect(live).toHaveCount(0);
});
