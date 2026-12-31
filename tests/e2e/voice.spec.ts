import {
  createFakePluginHost,
  makeQueueEntry,
} from "@get-bb/plugin-sdk/testing";
import { expect, type Page, test } from "@playwright/test";

import plugin from "../../src/server";
import { demo } from "../../src/shared/examples/demo";
import {
  defaultPreferences,
  type VoicePreferences,
} from "../../src/shared/voice-settings";
import { createMap, threadSdk } from "../maps";
import { openServerCall, voicePeer } from "./peer";

test.use({
  channel: "chrome",
  viewport: { width: 1480, height: 940 },
  launchOptions: {
    args: [
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
    ],
  },
  serviceWorkers: "block",
});

async function openFlux(
  page: Page,
  preferences: Partial<VoicePreferences> = {},
  configured = true,
) {
  const { BB_SERVER_URL: base, BB_THREAD_ID: id } = process.env;
  if (!id || !base)
    throw Error("Run this test in a BB thread with Flux installed");
  // Exercise the real settings RPCs without changing personal settings.
  const { bb, harness } = createFakePluginHost({
    pluginId: "flux",
    settings: { openaiApiKey: configured ? "test-only" : "" },
    sdk: threadSdk(),
  });
  plugin(bb);
  page.on("close", () => void harness.lifecycle.dispose());
  const { id: boardId } = await createMap(harness, id, "E2E");
  if (Object.keys(preferences).length)
    await harness.behavior.callRpc("saveVoiceSettings", {
      ...defaultPreferences,
      ...preferences,
    });
  for (const method of [
    "voiceSettings",
    "saveVoiceSettings",
    "voiceCall",
    "voiceCallEnd",
    "captureQueue",
    "boardFor",
    "boards",
    "boardState",
    "confirmPanel",
    "closePanel",
    "reserveBoardSwitch",
    "cancelBoardSwitch",
    "boardSwitchStatus",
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
    "startTrace",
    "startTraceResult",
    "sessions",
    "stopTrace",
    "record",
    "trace",
    "traceEvent",
    "traceImage",
  ]) {
    await page.route("**/plugins/flux/rpc/" + method, async (route) => {
      const result = await harness.behavior.callRpc(
        method,
        route.request().postDataJSON(),
      );
      await route.fulfill({ json: { ok: true, result } });
    });
  }

  // Keep all microphone uploads and agent turns inside the test.
  await page.route("**/system/voice-transcription", (route) => route.abort());
  await page.route("**/threads/*/send", (route) => route.abort());
  await page.route("**/plugins/flux/rpc/read", (route) =>
    route.fulfill({
      json: {
        ok: true,
        result: {
          ...demo,
          boardId,
          rev: 1,
          canUndo: false,
          canRedo: false,
          nodes: [
            ...demo.nodes!,
            {
              parent: "gateway",
              id: "service",
              title: "Router",
              kind: "service",
              x: 0,
              y: 0,
              color: "ice",
            },
            {
              parent: "gateway",
              id: "tools",
              title: "Tools",
              kind: "service",
              x: 360,
              y: 0,
              color: "gold",
            },
            {
              parent: "gateway",
              id: "scenario",
              title: "Scenario",
              kind: "widget",
              width: 310,
              x: 160,
              y: 260,
              color: "ice",
              initial: { search: "true" },
              rows: [
                [
                  { type: "button", label: "Цена", set: { search: "true" } },
                  {
                    type: "button",
                    label: "Без поиска",
                    set: { search: "false" },
                  },
                ],
              ],
              bindings: [
                { target: "tools", property: "visible", bind: "search" },
              ],
            },
          ],
          links: [
            ...demo.links!,
            { id: "lookup", from: "service", to: "tools" },
          ],
        },
      },
    }),
  );
  await page.goto(new URL("/threads/" + id, base).href, {
    waitUntil: "domcontentloaded",
  });
  await page.getByRole("button", { name: "Flux", exact: true }).click();
  return { harness, boardId };
}

test("keeps the original target, focus and fullscreen when BB queues a request", async ({
  page,
}) => {
  await openFlux(page);
  const root = page.locator(".flux-root");
  const url = page.url();
  const threadId = process.env.BB_THREAD_ID!;
  const text = "Добавь кеш на пять минут";
  await root.getByLabel("Sessions", { exact: true }).click();
  await root.getByText("Start recording").click();
  await expect(root.getByText("Stop recording")).toBeVisible();
  await root.getByLabel("Close sessions").click();
  let uploads = 0;
  const messages: unknown[] = [];
  await page.route("**/system/voice-transcription", (route) => {
    expect(route.request().postDataBuffer()!.length).toBeGreaterThan(500);
    uploads++;
    return route.fulfill({ json: { text } });
  });
  await page.route("**/threads/" + threadId + "/send", (route) => {
    messages.push(route.request().postDataJSON());
    return route.fulfill({
      json: {
        ok: true,
        delivery: "queued",
        queuedMessage: makeQueueEntry({ threadId }),
      },
    });
  });
  await root.getByRole("button", { name: "AI Gateway", exact: true }).click();
  await root.getByLabel("Toggle full screen / Esc").click();
  await root.getByLabel("Start voice input").click();
  await expect(root.locator(".flux-voice canvas")).toBeVisible();
  await root.getByRole("button", { name: "Redis", exact: true }).click();
  await expect(root.locator(".flux-info")).toContainText("AI Gateway");
  await expect(root.locator(".flux-voice time")).toHaveText(/0:0[1-9]/);
  await root.getByLabel("Send voice request").click();
  await expect(root.locator(".flux-info")).toContainText("Queued");
  await expect(root.locator(".flux-info")).toContainText(text);
  expect(uploads).toBe(1);
  expect(messages).toEqual([
    {
      mode: "queue-if-active",
      input: [
        { type: "text", text, mentions: [] },
        {
          type: "text",
          text: expect.stringMatching(
            /Flux skill.*gateway.*say field.*no writes/,
          ),
          mentions: [],
          visibility: "agent-only",
        },
      ],
    },
  ]);
  await expect(page).toHaveURL(url);
  await expect(root.getByLabel("Start voice input")).toBeFocused();
  expect(await root.evaluate((el) => document.fullscreenElement === el)).toBe(
    true,
  );
  await root.getByLabel("Sessions · recording").click();
  const dialog = root.getByRole("dialog", { name: "Sessions" });
  await dialog.getByText("Stop recording").click();
  await dialog.getByText(/Stopped ·/).click();
  await dialog.getByLabel("Filter events").selectOption("Voice");
  await dialog.getByText("Transcript", { exact: true }).click();
  await expect(dialog.locator(".flux-transcript")).toContainText(text);
  await expect(dialog.locator(".flux-events")).toContainText("queued");
});

test("cancel releases the microphone and an empty transcript never sends", async ({
  page,
}) => {
  await openFlux(page);
  const root = page.locator(".flux-root");
  const start = root.getByLabel("Start voice input");
  const tracks = await page.evaluateHandle(() => {
    const tracks: MediaStreamTrack[] = [];
    const devices = navigator.mediaDevices;
    const open = devices.getUserMedia.bind(devices);
    devices.getUserMedia = async (options) => {
      const stream = await open(options);
      tracks.push(...stream.getAudioTracks());
      return stream;
    };
    return tracks;
  });
  let uploads = 0,
    sends = 0;
  await page.route("**/system/voice-transcription", (route) => {
    uploads++;
    return route.fulfill({ json: { text: " " } });
  });
  await page.route("**/threads/*/send", (route) => {
    sends++;
    return route.abort();
  });
  await start.click();
  await expect(root.getByLabel("Send voice request")).toBeVisible();
  await root.getByLabel("Cancel voice input").click();
  await expect(start).toBeFocused();
  const states = () =>
    tracks.evaluate((items) => items.map((track) => track.readyState));
  await expect.poll(states).toEqual(["ended"]);
  expect(uploads).toBe(0);
  await start.click();
  await expect(root.locator(".flux-voice time")).toHaveText(/0:0[1-9]/);
  await root.getByLabel("Send voice request").click();
  await expect(root.getByRole("alert")).toContainText("No speech detected");
  expect(await states()).toEqual(["ended", "ended"]);
  expect(uploads).toBe(1);
  expect(sends).toBe(0);
});

test("late microphone permission cannot revive a cancelled recording", async ({
  page,
}) => {
  await openFlux(page);
  const root = page.locator(".flux-root");
  const pending = await page.evaluateHandle(async () => {
    const devices = navigator.mediaDevices;
    const stream = await devices.getUserMedia({ audio: true });
    const [track] = stream.getAudioTracks();
    let grant: () => void;
    const request = new Promise<MediaStream>((resolve) => {
      grant = () => resolve(stream);
    });
    devices.getUserMedia = () => request;
    return { track, grant: () => grant() };
  });
  const start = root.getByLabel("Start voice input");
  await start.click();
  await root.getByLabel("Cancel voice input").click();
  await pending.evaluate(({ grant }) => grant());
  await expect
    .poll(() => pending.evaluate(({ track }) => track.readyState))
    .toBe("ended");
  await expect(start).toBeFocused();
  await expect(root.getByRole("alert")).toHaveCount(0);
});

test("voice setup opens the secret setting without activating the microphone", async ({
  page,
}) => {
  await openFlux(page, {}, false);
  const root = page.locator(".flux-root");
  let micRequests = 0;
  await page.exposeFunction("requestMic", () => {
    micRequests++;
  });
  await page.evaluate(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      await (
        window as Window &
          typeof globalThis & { requestMic: () => Promise<void> }
      ).requestMic();
      throw Error("unexpected microphone request");
    };
  });
  const trigger = root.getByRole("button", { name: "Voice mode · Set up" });
  await trigger.click();
  await expect(
    page.getByRole("list", { name: "Voice settings" }),
  ).toBeVisible();
  await expect(
    page.getByText("OpenAI API key", { exact: true }).first(),
  ).toBeVisible();
  expect(micRequests).toBe(0);
});

test("duplex WebRTC audio and mute stay in the current Flux tab", async ({
  page,
}) => {
  await openFlux(page, {
    voices: { ...defaultPreferences.voices, "gpt-realtime-2.1": "cedar" },
  });
  const root = page.locator(".flux-root");
  const here = page.url();
  const mic = await page.evaluateHandle(async () => {
    const ctx = new AudioContext();
    const stream = ctx.createMediaStreamDestination();
    const oscillator = ctx.createOscillator();
    const gain = ctx.createGain();
    gain.gain.value = 0;
    oscillator.connect(gain).connect(stream);
    oscillator.start();
    navigator.mediaDevices.getUserMedia = async () => {
      await ctx.resume();
      return stream.stream;
    };
    return { gain, track: stream.stream.getAudioTracks()[0] };
  });
  const peer = await voicePeer(page);
  let ended = false;
  await page.routeWebSocket(/plugins\/flux\/http\/conversation/, (ws) => {
    expect(new URL(ws.url()).searchParams.get("voice")).toBe("cedar");
    expect(new URL(ws.url()).searchParams.has("access")).toBe(false);
    peer.listen(ws, (data) => {
      const m = JSON.parse(String(data));
      expect(["activity", "end"]).toContain(m.type);
      if (m.type === "end") ended = true;
    });
  });
  await root.getByLabel("Toggle full screen / Esc").click();
  const trigger = root.getByRole("button", { name: /^Voice mode/ });
  await trigger.click();
  await expect(root.getByText("Listening", { exact: true })).toBeVisible();

  await expect(root.getByLabel("Start voice input")).toHaveCount(0);
  await peer.speak(0.6);
  await expect(root.getByText("Speaking", { exact: true })).toBeVisible();
  await mic.evaluate(({ gain }) => (gain.gain.value = 0.3));
  await expect.poll(peer.energy).toBeGreaterThan(0);
  await expect(root.getByText("Listening", { exact: true })).toBeVisible();
  await root.getByLabel("Mute microphone", { exact: true }).click();
  await expect
    .poll(() => mic.evaluate(({ track }) => track.enabled))
    .toBe(false);
  await expect(root.getByText("Mic muted")).toBeVisible();
  const sent = await peer.energy();
  await root.getByLabel("Unmute microphone").click();
  await expect.poll(peer.energy).toBeGreaterThan(sent);
  await root.getByLabel("End conversation").click();
  await expect.poll(() => ended).toBe(true);
  await expect
    .poll(() => mic.evaluate(({ track }) => track.readyState))
    .toBe("ended");
  await expect(trigger).toBeFocused();
  await expect(page).toHaveURL(here);
  expect(await root.evaluate((el) => document.fullscreenElement === el)).toBe(
    true,
  );
});

test("voice menus show each model's presets and remember independent selections", async ({
  page,
}) => {
  await openFlux(page);
  const root = page.locator(".flux-root");
  await root.getByLabel("Open Flux settings").click();
  const settings = page.getByRole("list", { name: "Voice settings" });
  const model = settings.getByLabel("OpenAI model");
  const voice = settings.getByRole("combobox", { name: "Voice", exact: true });
  const snapshots = settings.getByRole("switch", {
    name: "Allow canvas snapshots",
  });
  await expect(snapshots).toBeDisabled();
  await settings.getByRole("button", { name: "Canvas", exact: true }).click();
  await snapshots.check();
  await settings.getByRole("button", { name: "Canvas + BB" }).click();
  await expect(settings).toContainText("after you hang up");
  await settings.getByRole("button", { name: "Audio only" }).click();
  await expect(snapshots).not.toBeChecked();
  await expect(snapshots).toBeDisabled();
  await settings.getByRole("button", { name: "Canvas", exact: true }).click();
  await expect(snapshots).toBeChecked();
  await settings.getByRole("button", { name: "Audio only" }).click();
  await expect(voice.locator("option")).toHaveCount(10);
  await expect(voice).toHaveValue("marin");
  await voice.selectOption("shimmer");
  await model.selectOption("gpt-live-1.2");
  await expect(voice.locator("option")).toHaveCount(48);
  await expect(voice).toHaveValue("marin");
  const executor = settings.getByLabel("Executor model");
  const parallel = settings.getByRole("switch", {
    name: "Parallel tool calls",
  });
  await expect(executor).toHaveValue("gpt-6-luna");
  await expect(parallel).toBeChecked();
  await executor.fill("test-executor");
  await settings.getByRole("button", { name: "Save model" }).click();
  await parallel.uncheck();
  await voice.selectOption("luciernaga");
  await model.selectOption("gpt-realtime-2.1");
  await expect(voice).toHaveValue("shimmer");
  await expect(voice.locator("option[value=luciernaga]")).toHaveCount(0);
  await model.selectOption("gpt-live-1.2");
  await expect(voice).toHaveValue("luciernaga");
  await expect(voice).toBeEnabled();
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(voice).toHaveValue("luciernaga");
  await expect(executor).toHaveValue("test-executor");
  await expect(parallel).not.toBeChecked();
  await page.goBack({ waitUntil: "domcontentloaded" });
  const peer = await voicePeer(page);
  await page.routeWebSocket(/plugins\/flux\/http\/conversation/, (ws) => {
    const params = new URL(ws.url()).searchParams;
    expect(params.get("model")).toBe("gpt-live-1.2");
    expect(params.get("voice")).toBe("luciernaga");
    expect(params.has("access")).toBe(false);
    peer.listen(ws);
  });
  const trigger = root.getByRole("button", { name: "Voice mode · Audio only" });
  await trigger.click();
  await expect(root.getByText("Listening", { exact: true })).toBeVisible();
  await expect(root.locator(".flux-call-state small")).toHaveText(
    "Luciernaga · GPT-Live 1.2",
  );
  await root.getByLabel("End conversation").click();
});

test("a failed mode change shows the saved value and lets the user retry", async ({
  page,
}) => {
  await openFlux(page);
  await page.locator(".flux-root").getByLabel("Open Flux settings").click();
  const settings = page.getByRole("list", { name: "Voice settings" });
  const agents = settings.getByRole("button", { name: "Canvas + BB" });
  await page.route("**/plugins/flux/rpc/saveVoiceSettings", (r) => r.abort(), {
    times: 1,
  });
  await agents.click();
  await expect(page.locator(".flux-settings").getByRole("alert")).toContainText(
    "Could not confirm",
  );
  await expect(
    settings.getByRole("button", { name: "Audio only" }),
  ).toHaveAttribute("aria-pressed", "true");
  await agents.click();
  await expect(agents).toBeEnabled();
  await expect(agents).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".flux-settings").getByRole("alert")).toHaveCount(
    0,
  );
});

test("a failed Live connection releases the mic and leaves dictation available", async ({
  page,
}) => {
  await openFlux(page, { model: "gpt-live-1.2" });
  const root = page.locator(".flux-root");
  const mic = await page.evaluateHandle(() => {
    const tracks: MediaStreamTrack[] = [];
    const open = navigator.mediaDevices.getUserMedia.bind(
      navigator.mediaDevices,
    );
    navigator.mediaDevices.getUserMedia = async (o) => {
      const stream = await open(o);
      tracks.push(...stream.getAudioTracks());
      return stream;
    };
    return tracks;
  });
  await page.routeWebSocket(/plugins\/flux\/http\/conversation/, (ws) => {
    expect(new URL(ws.url()).searchParams.get("model")).toBe("gpt-live-1.2");
    ws.send(JSON.stringify({ type: "error", message: "Model not available." }));
  });
  await root.getByRole("button", { name: /^Voice mode/ }).click();
  await expect(root.getByRole("alert")).toContainText("Model not available");
  expect(
    await mic.evaluate((tracks) => tracks.map((t) => t.readyState)),
  ).toEqual(["ended"]);
  await root.getByLabel("Dismiss voice error").click();
  await expect(root.getByLabel("Start voice input")).toBeEnabled();
});

test("cancelling while permission is pending releases a late microphone grant", async ({
  page,
}) => {
  await openFlux(page);
  const root = page.locator(".flux-root");
  const pending = await page.evaluateHandle(async () => {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const [track] = stream.getAudioTracks();
    let request: (s: MediaStream) => void;
    navigator.mediaDevices.getUserMedia = () =>
      new Promise((resolve) => (request = resolve));
    return {
      track,
      requested: () => Boolean(request),
      grant: () => request(stream),
    };
  });
  let connections = 0;
  await page.routeWebSocket(/plugins\/flux\/http\/conversation/, () => {
    connections++;
  });
  await root.getByRole("button", { name: /^Voice mode/ }).click();
  await expect.poll(() => pending.evaluate((p) => p.requested())).toBe(true);
  await root.getByLabel("End conversation").click();
  await pending.evaluate((p) => p.grant());
  await expect
    .poll(() => pending.evaluate((p) => p.track.readyState))
    .toBe("ended");
  expect(connections).toBe(0);
  await expect(root.getByRole("alert")).toHaveCount(0);
});

test("shared map follows voice commands, guards changing scenarios and freezes on barge-in", async ({
  page,
}) => {
  await openFlux(page, { mode: "canvas", snapshots: true });
  const root = page.locator(".flux-root");
  await page.evaluate(() => {
    const ctx = new AudioContext(),
      dest = ctx.createMediaStreamDestination();
    navigator.mediaDevices.getUserMedia = async () => dest.stream;
  });
  const peer = await voicePeer(page);
  let send: (data: object) => void;
  let version = 0,
    seq = 0;
  let latest = "";
  let boardId = "";
  let sceneRevision: number | undefined;
  const results = new Map<string, { text: string; image?: string }>();
  await page.routeWebSocket(/plugins\/flux\/http\/conversation/, (ws) => {
    expect(new URL(ws.url()).searchParams.get("access")).toBe("on-warning");
    expect(new URL(ws.url()).searchParams.get("work")).toBe("memory");
    send = (data) => ws.send(JSON.stringify(data));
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
      if (m.type === "result") results.set(m.id, m);
    });
  });
  async function command(
    action: string,
    targets: string[] = [],
    option = "",
    rev = version,
  ) {
    const id = String(++seq);
    const edit = action === "graph" || action === "marks";
    send({
      type: "command",
      id,
      version: rev,
      boardId,
      ...(edit && sceneRevision !== undefined ? { rev: sceneRevision } : {}),
      command: { action, targets, option },
    });
    await expect.poll(() => results.has(id)).toBe(true);
    return JSON.parse(results.get(id)!.text);
  }
  await root.getByLabel("Toggle full screen / Esc").click();
  await root.locator('[data-node="gateway"]').click();
  await root.getByRole("button", { name: /^Voice mode/ }).click();
  await expect.poll(() => version).toBeGreaterThan(0);
  expect(JSON.parse(latest).selected).toBe("gateway");
  expect(latest).not.toContain("Router");
  expect(await command("inside", ["gateway"])).toMatchObject({
    cases: [{ active: "Цена" }],
  });
  await expect(root.locator(".flux-map")).toHaveAttribute("data-level", "");
  expect(await command("enter", ["gateway"])).toMatchObject({
    cases: [{ active: "Цена" }],
  });
  const old = version;
  expect(await command("trace", ["lookup"])).toMatchObject({ ok: true });
  await expect(root.locator("[data-current=lookup]")).toHaveCount(1);
  expect(await command("choose", ["scenario"], "Без поиска")).toMatchObject({
    cases: [{ active: "Без поиска" }],
  });
  await expect(
    root.locator('[data-node="tools"],.flux-guide-overlay'),
  ).toHaveCount(0);
  expect((await command("trace", ["lookup"])).ok).toBe(false);
  expect((await command("choose", ["scenario"], "Цена", old)).ok).toBe(false);
  expect((await command("back")).ok).toBe(true);
  expect((await command("focus", ["cache"])).ok).toBe(true);
  await expect(root.locator(".flux-zoom")).toContainText("170%");
  expect((await command("fit")).ok).toBe(true);
  expect((await command("compare", ["client", "cache"])).ok).toBe(true);
  await expect(root.locator("[data-ring]")).toHaveCount(2);
  expect((await command("trace", ["hit", "api"])).ok).toBe(false);
  expect((await command("trace", ["api", "hit"])).ok).toBe(true);
  const overlay = root.locator(".flux-guide-overlay");
  await expect(overlay).toHaveAttribute("data-current", "api");
  // The route should finish even when the answer is shorter than one step.
  await peer.speak(0.25);
  await expect(overlay).toHaveAttribute("data-current", "hit");
  const before = version;
  await root.locator('[data-node="cache"]').hover();
  send!({ type: "interrupt" });
  await expect(overlay).toHaveAttribute("data-paused", "true");
  await expect.poll(() => JSON.parse(latest).pointing).toBe("cache");
  expect((await command("clear", [], "", before)).ok).toBe(false);
  await root.getByLabel("Previous step").click();
  await expect(overlay).toHaveAttribute("data-current", "api");
  expect((await command("snapshot")).ok).toBe(true);
  expect(results.get(String(seq))?.image).toMatch(/^iVBORw0KGgo/);
  await root.getByLabel("Clear highlights").click();
  await expect(overlay).toHaveCount(0);
  expect((await command("point", ["model"])).ok).toBe(true);
  await expect(overlay).toHaveAttribute("data-action", "point");
  await root.getByLabel("End conversation").click();
  await expect(overlay).toHaveCount(0);
  await expect(root.getByRole("group", { name: "Shared map" })).toHaveCount(0);
});

test("losing the control socket closes WebRTC and releases the mic", async ({
  page,
}) => {
  await openFlux(page);
  const root = page.locator(".flux-root");
  const mic = await page.evaluateHandle(async () => {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    navigator.mediaDevices.getUserMedia = async () => stream;
    return stream.getAudioTracks()[0];
  });
  const peer = await voicePeer(page);
  let disconnect: () => void;
  await page.routeWebSocket(/plugins\/flux\/http\/conversation/, (ws) => {
    disconnect = () => void ws.close();
    peer.listen(ws);
  });
  await root.getByRole("button", { name: /^Voice mode/ }).click();
  await expect(root.getByText("Listening", { exact: true })).toBeVisible();
  disconnect!();
  await expect(root.getByRole("alert")).toContainText("Voice connection ended");
  await expect.poll(() => mic.evaluate((t) => t.readyState)).toBe("ended");
  await expect.poll(peer.state).toBe("closed");
});

test("voice switch opens the named map in the same call and ends A's recording", async ({
  page,
}) => {
  const { harness, boardId: A } = await openFlux(page, {
    mode: "canvas",
    snapshots: true,
  });
  const B = (await harness.behavior.callRpc("createBoard", {
    thread: "e2e-other-thread",
    name: "Авторизация",
  })) as { id: string };
  const root = page.locator(".flux-root");
  const threadId = process.env.BB_THREAD_ID!;
  await page.evaluate(() => {
    const ctx = new AudioContext(),
      dest = ctx.createMediaStreamDestination();
    navigator.mediaDevices.getUserMedia = async () => dest.stream;
  });
  await page.route("**/plugins/flux/rpc/read", async (route) => {
    const input = route.request().postDataJSON() as { board?: string };
    await route.fulfill({
      json: {
        ok: true,
        result: {
          ...demo,
          boardId: input.board ?? A,
          rev: 1,
          canUndo: false,
          canRedo: false,
        },
      },
    });
  });
  await root.getByLabel("Sessions", { exact: true }).click();
  await root.getByText("Start recording").click();
  await expect(root.getByText("Stop recording")).toBeVisible();
  await root.getByLabel("Close sessions").click();
  await expect(root.getByLabel("Sessions · recording")).toBeVisible();

  const peer = await voicePeer(page);
  let connections = 0;
  let send: (data: object) => void = () => {};
  let version = 0;
  let boardId = "";
  let callId = "";
  let serverCall: Awaited<ReturnType<typeof openServerCall>> | undefined;
  const results: Record<string, string>[] = [];
  let forwardedBoard = "";
  await page.routeWebSocket(/plugins\/flux\/http\/conversation/, (ws) => {
    connections++;
    const url = new URL(ws.url());
    expect(url.searchParams.get("panel")).toBeTruthy();
    send = (data) => ws.send(JSON.stringify(data));
    peer.listen(
      ws,
      (data) => {
        const message = JSON.parse(String(data));
        if (message.type === "view") {
          version = message.version;
          try {
            const context = JSON.parse(message.text);
            if (typeof context.boardId === "string") {
              boardId = context.boardId;
              forwardedBoard = context.boardId;
            }
          } catch {
            // A view context is always JSON produced by the panel.
          }
        } else if (message.type === "result") results.push(message);
        if (
          serverCall &&
          (message.type === "view" ||
            message.type === "result" ||
            message.type === "activity")
        )
          void serverCall.session.receive(String(data));
      },
      async () => {
        serverCall = await openServerCall(
          harness,
          "/conversation" + url.search,
        );
        callId = serverCall.call;
        return callId;
      },
    );
  });
  await root.getByRole("button", { name: /^Voice mode/ }).click();
  await expect(root.getByText("Listening", { exact: true })).toBeVisible();
  await expect.poll(() => callId).toBeTruthy();
  await expect.poll(() => boardId).toBe(A);
  await expect.poll(() => forwardedBoard).toBe(A);
  await expect.poll(() => version).toBeGreaterThan(0);
  const provider = serverCall!.upstream;
  const sendProvider = (event: object) => {
    provider.onmessage?.({ data: JSON.stringify(event) });
  };
  const providerTurn = (
    responseId: string,
    callItemId: string,
    action: string,
    target: string,
  ) => {
    sendProvider({ type: "input_audio_buffer.speech_started" });
    sendProvider({
      type: "response.created",
      response: { id: responseId },
    });
    sendProvider({
      type: "response.output_item.done",
      response_id: responseId,
      item: {
        type: "function_call",
        name: "canvas",
        call_id: callItemId,
        arguments: JSON.stringify({
          action,
          boardId: target,
          targets: [],
          option: "",
        }),
      },
    });
    sendProvider({
      type: "response.done",
      response: { id: responseId, status: "completed" },
    });
  };
  const waitCommand = async (action: string, target: string) => {
    const from = serverCall!.session.sent.length;
    let command:
      | {
          type?: string;
          id?: string;
          boardId?: string;
          fromBoard?: string;
          fromGeneration?: number;
          fromOpening?: number;
          callId?: string;
          command?: { action?: string };
        }
      | undefined;
    await expect
      .poll(() => {
        command = serverCall!.session.sent
          .slice(from)
          .map((text) => JSON.parse(String(text)) as typeof command)
          .find(
            (message) =>
              message?.type === "command" &&
              message.command?.action === action &&
              message.boardId === target,
          );
        return !!command;
      })
      .toBe(true);
    return command!;
  };
  providerTurn("switch-response", "switch-b", "switch", B.id);
  const switchCommand = await waitCommand("switch", B.id);
  expect(switchCommand.fromBoard).toBe(A);
  expect(switchCommand.fromGeneration).toBe(0);
  expect(switchCommand.callId).toBe(callId);
  send(switchCommand);
  await expect.poll(() => results.length).toBeGreaterThan(0);
  expect(JSON.parse(results[0].text)).toMatchObject({
    ok: true,
    boardId: B.id,
    ready: true,
  });
  await expect.poll(() => boardId).toBe(B.id);
  await expect.poll(() => forwardedBoard).toBe(B.id);
  await expect(root.locator(".flux-heading strong")).toHaveText("Авторизация");
  await expect(root.getByText("Listening", { exact: true })).toBeVisible();
  expect(connections).toBe(1);
  // The recording on A was finished before switching; B starts none.
  await expect(root.getByLabel("Sessions", { exact: true })).toBeVisible();
  const sessionsB = (await harness.behavior.callRpc("sessions", {
    thread: threadId,
    board: B.id,
  })) as { ended: number | null }[];
  expect(sessionsB.filter((session) => session.ended === null)).toEqual([]);
  providerTurn("fit-response", "fit-b", "fit", B.id);
  const fitCommand = await waitCommand("fit", B.id);
  send(fitCommand);
  await expect
    .poll(() =>
      results.some(
        (item) => item.id === fitCommand.id && item.text?.includes('"ok":true'),
      ),
    )
    .toBe(true);
  expect(
    JSON.parse(results.find((item) => item.id === fitCommand.id)!.text),
  ).toMatchObject({ ok: true, boardId: B.id });
  await root.getByLabel("End conversation").click();
  await serverCall?.close();
});
