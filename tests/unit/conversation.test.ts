import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, test, vi } from "vitest";

import plugin from "../../src/server";
import { frameSize } from "../../src/shared/conversation";

const pcm = Buffer.alloc(frameSize * 2, 15).toString("base64");
const key = "test-only-secret";
const path = "/conversation?model=gpt-realtime-2.1&voice=marin";
const sockets: Provider[] = [];
class Provider {
  static OPEN = 1;
  readyState = 1;
  sent: Record<string, unknown>[] = [];
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;
  constructor(
    readonly url: string,
    readonly init: { headers: Record<string, string> },
  ) {
    sockets.push(this);
  }
  close() {
    this.readyState = 3;
  }
  send(text: string) {
    this.sent.push(JSON.parse(text));
  }
  emit(type: string, fields: Record<string, unknown> = {}) {
    this.onmessage?.({ data: JSON.stringify({ type, ...fields }) });
  }
}

function setup(secret = key) {
  vi.stubGlobal("WebSocket", Provider);
  const host = createFakePluginHost({
    pluginId: "flux",
    settings: { openaiApiKey: secret },
  });
  plugin(host.bb);
  return host.harness;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  sockets.length = 0;
});

test("a missing key and unknown models fail before connecting", async () => {
  const h = setup("");
  try {
    expect(await h.behavior.callRpc("voiceConfigured", null)).toBe(false);
    const missing = await h.behavior.experimental_openWebSocket(path);
    expect(missing.sent.join("")).toContain("OpenAI API key");
    expect(missing.closeCalls).toHaveLength(1);
    const unknown = await h.behavior.experimental_openWebSocket(
      path.replace("gpt-realtime-2.1", "other"),
    );
    expect(unknown.closeCalls).toHaveLength(1);
    expect(sockets).toHaveLength(0);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("Realtime waits for session.updated, truncates playback and ignores late audio", async () => {
  const h = setup();
  try {
    expect(await h.behavior.callRpc("voiceConfigured", null)).toBe(true);
    const client = await h.behavior.experimental_openWebSocket(path);
    const [api] = sockets;
    expect(api.url).toBe(
      "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1",
    );
    expect(api.init.headers.Authorization).toBe("Bearer " + key);
    api.onopen!();
    api.emit("session.created");
    const input = JSON.stringify({ type: "audio", pcm });
    await client.receive(input);
    expect(client.sent).toHaveLength(0);
    expect(api.sent).toMatchObject([
      {
        type: "session.update",
        session: {
          type: "realtime",
          audio: {
            input: { turn_detection: { interrupt_response: true } },
            output: { voice: "marin" },
          },
        },
      },
    ]);
    api.emit("session.updated");
    await client.receive(input);
    expect(api.sent[1]).toEqual({
      type: "input_audio_buffer.append",
      audio: pcm,
    });
    api.emit("response.output_audio.delta", { delta: pcm, item_id: "a" });
    api.emit("input_audio_buffer.speech_started");
    await client.receive(JSON.stringify({ type: "cut", item: "a", ms: 13 }));
    expect(api.sent[2]).toEqual({
      type: "conversation.item.truncate",
      item_id: "a",
      audio_end_ms: 13,
      content_index: 0,
    });
    api.emit("response.output_audio.delta", { delta: pcm, item_id: "a" });
    api.emit("response.output_audio.delta", { delta: pcm, item_id: "b" });
    expect(client.sent.map((v) => JSON.parse(String(v)))).toEqual([
      { type: "ready" },
      { type: "audio", pcm, item: "a" },
      { type: "interrupt" },
      { type: "audio", pcm, item: "b" },
    ]);
    await client.close();
    expect(api.readyState).toBe(3);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("GPT-Live streams its own protocol and closes the paid session", async () => {
  const h = setup();
  try {
    const client = await h.behavior.experimental_openWebSocket(
      "/conversation?model=gpt-live-1.2&voice=cedar",
    );
    const [api] = sockets;
    expect(api.url).toBe("wss://api.openai.com/v1/live/sessions");
    api.onopen!();
    expect(api.sent[0]).toMatchObject({
      type: "session.start",
      session: { model: "gpt-live-1.2", audio: { output: { voice: "cedar" } } },
    });
    api.emit("session.started");
    await client.receive(JSON.stringify({ type: "audio", pcm }));
    expect(api.sent[1]).toEqual({
      type: "session.input_audio.append",
      audio: pcm,
    });
    api.emit("session.output_audio.delta", { delta: pcm });
    api.emit("session.output_audio.delta", { delta: pcm });
    expect(client.sent.map((v) => JSON.parse(String(v)))).toEqual([
      { type: "ready" },
      { type: "audio", pcm, pts: 0 },
      { type: "audio", pcm, pts: frameSize },
    ]);
    const silence = Buffer.alloc(frameSize * 2).toString("base64");
    for (let i = 0; i < 100; i++)
      api.emit("session.output_audio.delta", { delta: silence });
    expect(JSON.parse(String(client.sent.at(-1)))).toEqual({
      type: "audio",
      pcm: "",
      pts: 22 * frameSize,
    });
    expect(client.sent).toHaveLength(24);
    api.emit("session.output_audio.delta", { delta: pcm });
    expect(JSON.parse(String(client.sent.at(-1))).pts).toBe(102 * frameSize);
    await client.receive('{"type":"end"}');
    expect(api.sent.at(-1)).toEqual({ type: "session.close" });
    api.emit("session.closed");
    expect(api.readyState).toBe(3);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("provider failures are sanitized and never cause a second connection", async () => {
  const h = setup();
  try {
    const client = await h.behavior.experimental_openWebSocket(path);
    sockets[0].emit("error", {
      error: { code: "invalid_api_key", message: key },
    });
    expect(client.sent.join("")).toContain("rejected");
    expect(client.sent.join("")).not.toContain(key);
    expect(client.closeCalls).toHaveLength(1);
    expect(sockets).toHaveLength(1);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("timeout and silence release the upstream socket", async () => {
  const h = setup();
  try {
    vi.useFakeTimers();
    const first = await h.behavior.experimental_openWebSocket(path);
    vi.advanceTimersByTime(16000);
    expect(first.closeCalls).toHaveLength(1);
    expect(sockets[0].readyState).toBe(3);
    const client = await h.behavior.experimental_openWebSocket(path);
    sockets[1].emit("session.updated");
    vi.advanceTimersByTime(310000);
    expect(client.closeCalls).toHaveLength(1);
    expect(sockets[1].readyState).toBe(3);
  } finally {
    await h.lifecycle.dispose();
  }
});
