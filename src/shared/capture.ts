import { z } from "zod";

import { boardRef } from "./boards";

export const captureRequest = boardRef;

export const captureTags = (input: { thread: string; board: string }) => [
  "capture:" + input.thread + ":" + input.board,
];

// Only request IDs enter BB's shared query cache. Images travel by RPC.
export const captureContract = {
  captureQueue: {
    input: captureRequest,
    output: z.array(z.uuid()),
    tags: captureTags,
  },
};
