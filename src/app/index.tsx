import "./trace/sessions.css";
import "./work.css";
import "./app.css";
import "./annotations/annotations.css";
import "./canvas/canvas.css";
import "./browser/browser.css";
import "./voice/voice.css";
import "./live/live.css";
import "./live/settings.css";
import "./widgets/widget.css";

import { definePluginApp, experimental_lazy } from "@get-bb/plugin-sdk/app";

const tab = {
  id: "flux",
  context: { kind: "thread" },
  availability: "action",
} as const;
export default definePluginApp((app) => {
  app.slots.settingsSection({
    id: "voice",
    title: "Voice calls",
    description: "Applies to all Flux maps starting with your next call.",
    component: experimental_lazy(() => import("./live/settings")),
  });
  app.slots.experimental_tab({
    ...tab,
    title: "Flux",
    icon: "flux/layers",
    layout: "flush",
    component: experimental_lazy(() => import("./panel")),
  });
  app.slots.experimental_threadAction({
    id: "open-flux",
    title: "Flux",
    group: "flux",
    placement: "header",
    icon: "flux/layers",
    item: ({ panel }) => ({
      label: "Flux",
      detail: "Open the thread map",
      icon: "flux/layers",
      run: () => {
        panel.toggleTab({ tab });
      },
    }),
  });
});
