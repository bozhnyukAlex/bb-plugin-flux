import { z } from "zod";

import { vectors } from "../examples/vectors";
import {
  empty,
  type Item,
  type Link,
  link,
  node,
  scene,
  type WidgetNode,
} from "../scene";
import { drawingId } from "../vector";
import { glyphs } from "./glyphs";

export const properties = z.enum([
  "title",
  "color",
  "detail",
  "width",
  "height",
  "fields",
  "frame",
  "values",
  "unit",
  "start",
  "end",
  "columns",
  "initial",
]);
export type Property = z.infer<typeof properties>;
export function parameters(n: Item): Property[] {
  const common: Property[] = ["title", "color", "detail"];
  switch (n.kind) {
    case "vector":
      return [
        ...common,
        "width",
        "height",
        ...(n.frame ? (["fields", "frame"] as const) : []),
      ];
    case "chart":
      return [...common, "values", "unit", "start", "end"];
    case "table":
      return [...common, "columns"];
    case "widget":
      return ["title", "color", "initial"];
    default:
      return common;
  }
}

export const template = z
  .strictObject({
    id: drawingId,
    title: z.string().trim().min(1),
    category: z.string().trim().min(1),
    tags: z.string().optional(),
    nodes: z.array(node).min(1),
    links: z.array(link),
    editable: z.array(properties),
    preserve: z.boolean().optional(),
  })
  .superRefine((entry, ctx) => {
    const [first] = entry.nodes;
    if (
      entry.nodes.some((n) => n.kind === "browser" || n.parent || n.inside) ||
      !first ||
      entry.editable.some((k) => !parameters(first).includes(k)) ||
      (entry.nodes.length > 1 && entry.editable.length)
    )
      ctx.addIssue({
        code: "custom",
        message: "Unsupported content or parameters in template.",
      });
    const check = scene.safeParse({
      ...empty,
      nodes: entry.nodes,
      links: entry.links,
    });
    if (!check.success)
      ctx.addIssue({ code: "custom", message: check.error.issues[0].message });
  });
export type Template = z.infer<typeof template>;
export const customId = z.string().regex(/^user_[a-zA-Z0-9_-]+$/);
export const customTemplate = template.refine(
  (t) => customId.safeParse(t.id).success,
  "Expected user template ID",
);
function single(category: string, item: Item, tags?: string): Template {
  return {
    category,
    id: item.id,
    title: item.title,
    nodes: [item],
    links: [],
    ...(tags ? { tags } : {}),
    editable: parameters(item),
  };
}
const origin = { x: 0, y: 0 };
const icons = Object.entries(glyphs).flatMap(([category, items]) =>
  items.map(([id, title, color, art, tags]) =>
    single(
      category,
      {
        ...origin,
        id,
        title,
        color,
        kind: "vector",
        frame: "card",
        width: 208,
        height: 96,
        layers: [{ id: "icon", x: -40, y: -28, shapes: art }],
      },
      tags,
    ),
  ),
);
const data: Template[] = [
  ...(
    [
      ["metric", "Показатель"],
      ["line", "Линия"],
      ["bars", "Столбцы"],
      ["donut", "Доли"],
      ["dial", "Индикатор"],
      ["progress", "Прогресс"],
      ["heatmap", "Тепловая карта"],
    ] as const
  ).map(([id, title]) =>
    single(
      "Данные",
      {
        ...origin,
        id,
        title,
        color: "mint",
        kind: "chart",
        unit: "%",
        start: "A",
        end: "B",
        values: [15, 42, 38, 64, 49, 82],
        display: id,
        detail: "Пример",
      },
      "график chart метрика",
    ),
  ),
  single(
    "Данные",
    {
      ...origin,
      id: "table",
      title: "Таблица",
      kind: "table",
      color: "ice",
      columns: [
        { name: "id", type: "integer", key: "PK" },
        { name: "name", type: "text" },
      ],
    },
    "er sql",
  ),
];
function widget(
  id: string,
  title: string,
  color: WidgetNode["color"],
  initial: WidgetNode["initial"],
  ...rows: WidgetNode["rows"]
) {
  return single("Управление", {
    ...origin,
    id,
    title,
    kind: "widget",
    width: 284,
    initial,
    rows,
    color,
  });
}
const controls = [
  widget("slider", "Ползунок", "violet", { v: "50" }, [
    { type: "slider", label: "Уровень", bind: "v", min: 0, max: 100 },
  ]),
  widget("toggle", "Переключатель", "mint", { v: "on" }, [
    { type: "toggle", label: "Включено", bind: "v", on: "on", off: "off" },
  ]),
  widget("select", "Выбор", "ice", { v: "A" }, [
    { type: "select", label: "Вариант", bind: "v", options: ["A", "B", "C"] },
  ]),
  widget("counter", "Счётчик", "gold", { v: "0" }, [
    { type: "number", label: "Количество", bind: "v" },
    { type: "button", label: "Сбросить", set: { v: "0" } },
  ]),
  widget("number", "Число", "ice", { v: "0" }, [
    { type: "number", label: "Значение", bind: "v" },
  ]),
  widget("input", "Поле ввода", "mint", { v: "" }, [
    { type: "text", label: "Текст", bind: "v" },
  ]),
  widget("button", "Кнопка", "rose", { v: "—" }, [
    { type: "button", label: "Старт", set: { v: "Готово" } },
    { type: "output", label: "Статус", bind: "v" },
  ]),
  widget(
    "calc",
    "Калькулятор",
    "violet",
    { n: "3", price: "500", sum: ["*", "n", "price"] },
    [
      { type: "number", label: "Ночей", bind: "n" },
      { type: "number", label: "Цена", bind: "price" },
    ],
    [{ type: "output", label: "Итого", bind: "sum" }],
  ),
];
function fragment(
  id: string,
  title: string,
  items: [string, string][],
  edges: [number, number, string?][],
): Template {
  const nodes = items.map(([key, label], i) => ({
    ...icons.find((t) => t.id === key)!.nodes[0],
    id: "n" + i,
    title: label,
  }));
  const links: Link[] = edges.map(([a, b, label], i) => ({
    id: "l" + i,
    from: nodes[a].id,
    to: nodes[b].id,
    ...(label ? { label } : {}),
  }));
  return { id, title, category: "Фрагменты", nodes, links, editable: [] };
}
const fragments = [
  fragment(
    "booking",
    "Бронирование",
    [
      ["person", "Гость"],
      ["agent", "ИИ-агент"],
      ["hotel", "Отели"],
      ["calendar", "Бронь"],
    ],
    [
      [0, 1, "запрос"],
      [1, 2, "поиск"],
      [2, 1, "цены"],
      [1, 3, "выбор"],
    ],
  ),
  fragment(
    "rag",
    "Поиск по базе знаний",
    [
      ["chat", "Вопрос"],
      ["search", "Поиск"],
      ["database", "База"],
      ["model", "Модель"],
      ["screen", "Ответ"],
    ],
    [
      [0, 1],
      [2, 1],
      [1, 3],
      [3, 4],
    ],
  ),
  fragment(
    "branching",
    "Условие и исходы",
    [
      ["form", "Заявка"],
      ["decision", "Одобрено?"],
      ["payment", "Оплата"],
      ["notify", "Отказ"],
    ],
    [
      [0, 1],
      [1, 2, "да"],
      [1, 3, "нет"],
    ],
  ),
  fragment(
    "parallel",
    "Параллельные задачи",
    [
      ["gateway", "Диспетчер"],
      ["service", "Заказы"],
      ["service", "Каталог"],
      ["service", "Остатки"],
      ["merge", "Сводка"],
    ],
    [
      [0, 1],
      [0, 2],
      [0, 3],
      [1, 4],
      [2, 4],
      [3, 4],
    ],
  ),
  fragment(
    "events",
    "События и очередь",
    [
      ["service", "Сервис"],
      ["queue", "Очередь"],
      ["server", "Обработчик"],
      ["database", "Данные"],
    ],
    [
      [0, 1],
      [1, 2],
      [2, 3],
    ],
  ),
  fragment(
    "circuit",
    "Электрическая цепь",
    [
      ["battery", "Батарея"],
      ["switch", "Ключ"],
      ["bulb", "Лампа"],
    ],
    [
      [0, 1],
      [1, 2],
      [2, 0],
    ],
  ),
];
export const builtins = [
  ...icons,
  ...data,
  ...controls,
  ...fragments,
  ...vectors.map((v) => single("Анимации", { ...v, id: "art_" + v.id }, v.id)),
];
export function search(catalog: Template[], query: string) {
  const norm = (s: string) => s.toLowerCase().replaceAll("ё", "е");
  const terms = norm(query).trim().split(/\s+/);
  return catalog.filter((t) => {
    const words = norm([t.title, t.id, t.category, t.tags].join(" "));
    return terms.every((q) => words.includes(q));
  });
}
