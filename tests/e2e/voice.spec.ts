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
