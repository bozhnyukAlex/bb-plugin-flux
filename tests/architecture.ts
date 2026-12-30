import type { GraphEdit } from "../src/shared/scene";

// The three increments of an agent's Flux overview. Keep the actual caption
// sizes and topology, without stored IDs, coordinates or drawing assets.
function batch(ids: string[], edges: [string, string, string][]): GraphEdit {
  return {
    action: "update",
    nodes: ids.map((id) => ({
      id,
      title: id,
      kind: "vector",
      width: 208,
      height: 135,
      color: "ice",
      layers: [{ id: "mark", shapes: [{ type: "circle", r: 10 }] }],
    })),
    links: edges.map(([from, to, label]) => ({
      id: from + "-" + to,
      from,
      to,
      label,
    })),
  };
}
export const architecture = [
  batch(
    ["human", "panel", "voice", "executor"],
    [
      ["human", "panel", "Запрос и выбор"],
      ["panel", "voice", "WebRTC ↔ звук"],
      ["voice", "executor", "Live · поручение"],
    ],
  ),
  batch(
    ["bridge", "channel", "scene"],
    [
      ["voice", "bridge", "Realtime · вызов"],
      ["executor", "bridge", "Вызов через Live"],
      ["bridge", "channel", "WS · команда ↔ итог"],
      ["panel", "channel", "Выбор и указатель"],
      ["panel", "scene", "Чтение и правки"],
      ["channel", "scene", "RPC · patch"],
    ],
  ),
  batch(
    ["main", "native", "worker", "tasks", "memory"],
    [
      ["human", "main", "Чат BB"],
      ["panel", "main", "Диктовка → текст"],
      ["main", "native", "Своя карта"],
      ["worker", "native", "Карта по run"],
      ["native", "scene", "Чтение · запись с rev"],
      ["channel", "tasks", "tasks ↔ статусы"],
      ["channel", "memory", "memory · поиск, запись"],
      ["tasks", "worker", "Задание + run"],
      ["worker", "tasks", "flux_publish"],
      ["tasks", "memory", "Итог или прогресс"],
    ],
  ),
];
