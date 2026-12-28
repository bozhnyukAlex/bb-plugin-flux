import { z } from "zod";

import { thread } from "./work";

export const captureTags = (threadId: string) => ["capture:" + threadId];

// Only request IDs enter BB's shared query cache. Images travel by RPC.
export const captureContract = {
  captureQueue: {
    input: thread,
    output: z.array(z.uuid()),
    tags: captureTags,
  },
};
