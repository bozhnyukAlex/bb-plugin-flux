import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";

type HostOptions = NonNullable<Parameters<typeof createFakePluginHost>[0]>;
type SdkOverrides = NonNullable<HostOptions["sdk"]>;

export function threadSdk(
  overrides: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
) {
  return {
    threads: {
      get: async ({ threadId }: { threadId: string }) =>
        makeThreadResponse({ id: threadId }),
      list: async (args: { threadIds?: string[] } = {}) =>
        (args.threadIds ?? []).map((id) => makeThreadResponse({ id })),
      getPluginMetadata: async () => ({}),
      ...extra,
      ...overrides,
    },
  } as unknown as SdkOverrides;
}

export async function createMap(
  h: {
    behavior: {
      callRpc: (name: string, input: unknown) => Promise<unknown>;
    };
  },
  thread: string,
  name?: string,
) {
  return (await h.behavior.callRpc("createBoard", { thread, name })) as {
    id: string;
    name: string;
    archived: boolean;
    selected: boolean;
  };
}
