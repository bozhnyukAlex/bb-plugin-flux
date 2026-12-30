import { z } from "zod";

import { boardRef } from "./boards";

export const captureRequest = boardRef.extend({
  panel: z.uuid(),
  generation: z.number().int().nonnegative(),
});
export type CaptureRequest = z.infer<typeof captureRequest>;

export const captureTags = (input: CaptureRequest) => [
  "capture:" +
    input.thread +
    ":" +
    input.board +
    ":" +
    input.panel +
    ":" +
    input.generation,
];

// Only request IDs enter BB's shared query cache. Images travel by RPC.
export const captureContract = {
  captureQueue: {
    input: captureRequest,
    output: z.array(z.uuid()),
    tags: captureTags,
  },
};
