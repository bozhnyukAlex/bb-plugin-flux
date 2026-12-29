import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

import { traceKey } from "../shared/trace";
import { thread } from "../shared/work";
import { assignmentMarker } from "./tasks";

export const runQuery = traceKey.extend({ run: z.uuid() });
export const runDetail = z.object({
  worker: thread.nullable(),
  state: z.string(),
  requests: z.array(
    z.object({ seq: z.number(), at: z.number(), requestId: z.string() }),
  ),
  publications: z.array(
    z.object({ id: z.uuid(), time: z.number(), final: z.boolean() }),
  ),
});

// Resolve late spawns and publications on demand. A worker can take other
// assignments. Only link requests carrying this assignment's exact marker.
export function runReader(bb: BbPluginApi) {
  const db = bb.storage.database();
  const get = db.prepare<
    [string, string, string],
    { worker: string | null; state: string }
  >(`
 SELECT r.worker,r.state FROM runs r JOIN recordings s ON s.board=r.board
 WHERE s.board=? AND s.id=? AND r.id=? AND EXISTS(
 SELECT 1 FROM trace_events e WHERE e.session=s.id AND e.name LIKE 'bb.%'
 AND json_extract(e.body,'$.run')=r.id)`);
  const publications = db.prepare<[string, string], { header: string }>(`
 SELECT header FROM materials WHERE board=? AND json_extract(header,'$.run')=? ORDER BY rowid`);
  return async ({ board, session, run }: z.infer<typeof runQuery>) => {
    const job = get.get(board, session, run);
    if (!job) throw Error("Run unavailable in this recording.");
    const requests = [];
    if (job.worker) {
      let afterSeq = 0;
      for (;;) {
        const page = await bb.sdk.threads.events.list({
          threadId: job.worker,
          afterSeq,
          types: ["client/turn/requested"],
          limit: 100,
        });
        for (const event of page) {
          if (
            event.type === "client/turn/requested" &&
            event.data.originPluginId === "flux" &&
            event.data.input.some(
              (item) =>
                item.type === "text" &&
                item.text.split("\n\n", 2)[1] === assignmentMarker(run),
            )
          )
            requests.push({
              seq: event.seq,
              at: event.createdAt,
              requestId: event.data.requestId,
            });
        }
        if (page.length < 100) break;
        afterSeq = page.at(-1)!.seq;
      }
    }
    return runDetail.parse({
      ...job,
      requests,
      publications: publications
        .all(board, run)
        .map((row) => JSON.parse(row.header)),
    });
  };
}
