import { makeQueueEntry } from "@get-bb/plugin-sdk/testing";
import { expect, test } from "@playwright/test";

import { demo } from "../../src/shared/examples/demo";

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

test.beforeEach(async ({ page }) => {
  const { BB_SERVER_URL: base, BB_THREAD_ID: id } = process.env;
  if (!id || !base)
    throw Error("Run this test in a BB thread with Flux installed");
  // Keep all microphone uploads and agent turns inside the test.
  await page.route("**/system/voice-transcription", (route) => route.abort());
  await page.route("**/threads/*/send", (route) => route.abort());
  await page.route("**/plugins/flux/rpc/read", (route) =>
    route.fulfill({
      json: {
        ok: true,
        result: { ...demo, rev: 1, canUndo: false, canRedo: false },
      },
    }),
  );
  await page.goto(new URL("/threads/" + id, base).href, {
    waitUntil: "domcontentloaded",
  });
  await page.getByRole("button", { name: "Flux", exact: true }).click();
});

test("keeps the original target, focus and fullscreen when BB queues a request", async ({
  page,
}) => {
  const root = page.locator(".flux-root");
  const url = page.url();
  const threadId = process.env.BB_THREAD_ID!;
  const text = "Добавь кеш на пять минут";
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
          text: expect.stringContaining("gateway"),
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
});

test("cancel releases the microphone and an empty transcript never sends", async ({
  page,
}) => {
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
  const root = page.locator(".flux-root");
  await page.route("**/plugins/flux/rpc/voiceConfigured", (route) =>
    route.fulfill({ json: { ok: true, result: false } }),
  );
  await page.evaluate(() => {
    navigator.mediaDevices.getUserMedia = () => {
      throw Error("unexpected microphone request");
    };
  });
  const trigger = root.getByRole("button", { name: "Voice mode", exact: true });
  await trigger.click();
  const setup = root.getByRole("dialog", { name: "Voice mode" });
  await expect(setup.getByText("OpenAI API key")).toBeVisible();
  await expect(setup.getByText("Start conversation")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await trigger.click();
  await setup.getByRole("button", { name: "Open Flux settings" }).click();
  await expect(
    page.getByText("OpenAI API key", { exact: true }).first(),
  ).toBeVisible();
});

test("duplex audio, local interruption and mute stay in the current Flux tab", async ({
  page,
}) => {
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
  await page.route("**/plugins/flux/rpc/voiceConfigured", (route) =>
    route.fulfill({ json: { ok: true, result: true } }),
  );
  let speak: () => void;
  let frames = 0,
    voice = 0,
    cut = 0,
    ended = false;
  await page.routeWebSocket(/plugins\/flux\/http\/conversation/, (ws) => {
    expect(new URL(ws.url()).searchParams.get("voice")).toBe("cedar");
    ws.onMessage((data) => {
      const m = JSON.parse(String(data));
      if (m.type === "audio") {
        frames++;
        const bytes = Buffer.from(m.pcm, "base64");
        expect(bytes.length).toBe(960);
        if (bytes.some((b) => b !== 0)) voice++;
      } else if (m.type === "cut") cut = m.ms;
      else if (m.type === "end") ended = true;
    });
    speak = () => {
      const sound = Buffer.alloc(96000);
      for (let i = 0; i < 48000; i++)
        sound.writeInt16LE(5000 * Math.sin(i / 15), 2 * i);
      ws.send(
        JSON.stringify({
          type: "audio",
          item: "track",
          pcm: sound.toString("base64"),
        }),
      );
    };
    ws.send(JSON.stringify({ type: "ready" }));
  });
  await root.getByLabel("Toggle full screen / Esc").click();
  const trigger = root.getByRole("button", { name: "Voice mode", exact: true });
  await trigger.click();
  await root.getByRole("combobox", { name: "Voice" }).selectOption("cedar");
  await root.getByText("Start conversation").click();
  await expect(root.getByText("Listening", { exact: true })).toBeVisible();
  await expect.poll(() => frames).toBeGreaterThan(2);
  await expect(root.getByLabel("Start voice input")).toHaveCount(0);
  speak!();
  await expect(root.getByText("Speaking", { exact: true })).toBeVisible();
  await mic.evaluate(({ gain }) => (gain.gain.value = 0.3));
  await expect.poll(() => cut).toBeGreaterThan(0);
  expect(cut).toBeLessThan(2000);
  await expect.poll(() => voice).toBeGreaterThan(1);
  await root.getByLabel("Mute microphone", { exact: true }).click();
  await expect
    .poll(() => mic.evaluate(({ track }) => track.enabled))
    .toBe(false);
  await expect(root.getByText("Mic muted")).toBeVisible();
  const sent = voice;
  const count = frames;
  await expect.poll(() => frames).toBeGreaterThan(count + 5);
  expect(voice).toBe(sent);
  await root.getByLabel("Unmute microphone").click();
  await expect.poll(() => voice).toBeGreaterThan(sent);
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

test("a failed Live connection releases the mic and leaves dictation available", async ({
  page,
}) => {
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
  await page.route("**/plugins/flux/rpc/voiceConfigured", (route) =>
    route.fulfill({ json: { ok: true, result: true } }),
  );
  await page.routeWebSocket(/plugins\/flux\/http\/conversation/, (ws) => {
    expect(new URL(ws.url()).searchParams.get("model")).toBe("gpt-live-1.2");
    ws.send(JSON.stringify({ type: "error", message: "Model not available." }));
  });
  await root.getByLabel("Voice mode", { exact: true }).click();
  await root.getByLabel("OpenAI model").selectOption("gpt-live-1.2");
  await root.getByText("Start conversation").click();
  await expect(root.getByRole("alert")).toContainText("Model not available");
  expect(
    await mic.evaluate((tracks) => tracks.map((t) => t.readyState)),
  ).toEqual(["ended"]);
  await root.getByLabel("Close voice setup").click();
  await expect(root.getByLabel("Start voice input")).toBeEnabled();
});

test("cancelling while permission is pending releases a late microphone grant", async ({
  page,
}) => {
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
  await page.route("**/plugins/flux/rpc/voiceConfigured", (route) =>
    route.fulfill({ json: { ok: true, result: true } }),
  );
  await page.routeWebSocket(/plugins\/flux\/http\/conversation/, () => {
    connections++;
  });
  await root.getByLabel("Voice mode", { exact: true }).click();
  await root.getByText("Start conversation").click();
  await expect.poll(() => pending.evaluate((p) => p.requested())).toBe(true);
  await root.getByLabel("End conversation").click();
  await pending.evaluate((p) => p.grant());
  await expect
    .poll(() => pending.evaluate((p) => p.track.readyState))
    .toBe("ended");
  expect(connections).toBe(0);
  await expect(root.getByRole("alert")).toHaveCount(0);
});
