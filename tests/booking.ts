import { draftCommand } from "../src/shared/scene";

// Captions and directions from the original voice request.
export const booking = draftCommand.parse({
  action: "update",
  nodes: [
    { id: "guest", title: "Гость", color: "ice", kind: "client" },
    {
      id: "agent",
      title: "ИИ-агент",
      detail: "понимает запрос\nи выбирает вариант",
      color: "violet",
      kind: "compute",
    },
    {
      id: "hotels",
      title: "Отели",
      detail: "наличие и цены",
      color: "mint",
      kind: "database",
    },
    {
      id: "booking",
      title: "Бронь",
      detail: "подтверждена",
      color: "gold",
      kind: "service",
    },
  ],
  links: [
    { id: "request", from: "guest", to: "agent", label: "город, даты, бюджет" },
    { id: "search", from: "agent", to: "hotels", label: "поиск вариантов" },
    { id: "prices", from: "hotels", to: "agent", label: "цены и доступность" },
    {
      id: "reserve",
      from: "agent",
      to: "booking",
      label: "выбор и оформление",
    },
  ],
});
