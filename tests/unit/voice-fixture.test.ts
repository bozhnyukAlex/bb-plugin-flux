import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { expect, test } from "vitest";

import plugin from "../../src/server";
import { defaultPreferences } from "../../src/shared/voice-settings";
import { openServerCall, switchCommand } from "../e2e/server-call";
import { createMap, threadSdk } from "../maps";

test("the browser fixture switch uses the server-issued live call ID through real RPCs", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    settings: { openaiApiKey: "test-only-secret" },
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) =>
        makeThreadResponse({ id: threadId, projectId: "p1" }),
      list: async ({ threadIds }: { threadIds?: string[] } = {}) =>
        (threadIds ?? []).map((id) =>
          makeThreadResponse({ id, projectId: "p1" }),
        ),
    }),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  let call: Awaited<ReturnType<typeof openServerCall>> | undefined;
  try {
    const A = (await createMap(host.harness, "map", "A")) as { id: string };
    const B = (await createMap(host.harness, "other", "B")) as { id: string };
    const panel = crypto.randomUUID();
    await rpc("saveVoiceSettings", {
      ...defaultPreferences,
      model: "gpt-realtime-2.1",
      mode: "canvas",
      snapshots: true,
    });
    const state = (await rpc("boardState", { thread: "map", panel })) as {
      lease: number;
    };
    await rpc("confirmPanel", {
      thread: "map",
      panel,
      lease: state.lease,
    });
    const query = new URLSearchParams({
      model: "gpt-realtime-2.1",
      voice: "marin",
      access: "on-warning",
      work: "memory",
      thread: "map",
      panel,
    });
    call = await openServerCall(
      host.harness,
      "/conversation?" + query.toString(),
    );
    expect(call.call).toBeTruthy();
    expect(call.call).not.toBe("rtc_test");
    const command = switchCommand({
      id: "voice-switch-1",
      version: 1,
      boardId: B.id,
      fromBoard: A.id,
      fromGeneration: 0,
      callId: call.call,
    });
    expect(command.callId).toBe(call.call);
    expect(command.command.action).toBe("switch");
    await rpc("voiceCall", { thread: "map", panel, call: call.call });
    const wrongCall = await rpc("reserveBoardSwitch", {
      thread: "map",
      panel,
      generation: 1,
      guard: {
        id: "voice-wrong",
        from: A.id,
        generation: 0,
        call: crypto.randomUUID(),
      },
    });
    expect(wrongCall).toMatchObject({ ticket: null });
    const reservation = (await rpc("reserveBoardSwitch", {
      thread: "map",
      panel,
      generation: 1,
      guard: {
        id: command.id,
        from: command.fromBoard,
        generation: command.fromGeneration,
        call: command.callId,
      },
    })) as { ticket: number | null };
    expect(reservation.ticket).not.toBeNull();
    const opened = (await rpc("openBoard", {
      thread: "map",
      board: B.id,
      generation: 1,
      panel,
      ticket: reservation.ticket,
      guard: {
        id: command.id,
        from: command.fromBoard,
        generation: command.fromGeneration,
        call: command.callId,
      },
    })) as { id: string; selected: boolean };
    expect(opened).toMatchObject({ id: B.id, selected: true });
    expect(await rpc("boardFor", "map")).toBe(B.id);
  } finally {
    await call?.close();
    await host.harness.lifecycle.dispose();
  }
});
