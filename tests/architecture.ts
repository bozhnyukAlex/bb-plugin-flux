import type { GraphEdit } from "../src/shared/scene";

// The three increments of an agent's Flux overview. Keep the actual caption
// sizes and topology, without stored IDs, coordinates or drawing assets.
function batch(
  cards: [string, string, string][],
  edges: [string, string, string][],
): GraphEdit {
  return {
    action: "update",
    nodes: cards.map(([id, title, detail]) => ({
      id,
      title,
      detail,
      frame: "compact",
      kind: "vector",
      width: 208,
      height: 96,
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
    [
      ["human", "Человек", "Выбирает режим\nГоворит и правит"],
      ["panel", "Панель Flux", "Микрофон, звук\nХолст и указатель"],
      ["voice", "Голос OpenAI", "Realtime 2.1\nили GPT-Live 1.2"],
      ["executor", "Responses", "Только GPT-Live\nс доступом к карте"],
    ],
    [
      ["human", "panel", "Запрос и выбор"],
      ["panel", "voice", "WebRTC ↔ звук"],
      ["voice", "executor", "Live · поручение"],
    ],
  ),
  batch(
    [
      ["bridge", "Бэкенд Flux", "Сессия OpenAI\nПрава и аргументы"],
      ["channel", "Клиент карты", "В панели Flux\nВид и команды"],
      ["scene", "Общая карта", "Граф и рисунки\nrev · Undo / Redo"],
    ],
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
    [
      ["main", "Агент треда", "BB · своя карта\nБез run"],
      ["native", "API карты BB", "flux_canvas\nи правки flux_*"],
      ["worker", "Агент задачи", "BB · другой тред\nСвязь по run"],
      ["tasks", "Задачи BB", "Статус и запуск\nУправление по run"],
      ["memory", "Память карты", "Версии и источники\nВне Undo / Redo"],
    ],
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
