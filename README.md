# Flux

Flux gives you and your AI agent a shared, interactive canvas in [BB](https://getbb.app/). Trace a request across services, zoom into PostgreSQL to see its tables, then open a latency dashboard beside the API. Each thread keeps its own map.

![Tracing a checkout request in Flux, exploring PostgreSQL tables, and switching between p95 and p99 latency.](assets/flux-demo.gif)

## Install

Requires BB 0.52 or later and Git.

```sh
bb plugin install https://github.com/bozhnyukAlex/bb-plugin-flux.git
```

## Try it

1. Open **Flux** from the thread header or the **+** menu in the side panel.
2. On an empty canvas, click **Show request path**. Drag Redis to a new position and watch its connections follow.
3. Select **AI Gateway** and click the microphone at the bottom of the map. Speak your request, then click the arrow to send or **×** to discard it.

> Move the chart to the right of Redis. Speed up the flow to Inference.

## Explore the canvas

- **Nested diagrams.** Zoom in over a node with a numbered badge to explore its contents. Zoom out to return to the original layout.
- **Charts.** Plot metrics next to a service and hover over the line to inspect individual samples.
- **Animated drawings.** Pick a design from the **Node gallery** or ask the agent to draw one from scratch and animate individual layers.
- **Interactive widgets.** Ask the agent to combine inputs, buttons, sliders, menus, toggles, and calculated values. A widget can change how nearby nodes and links look. Drag its title bar to move it. Use ↻ to reset it.
- **Browser windows.** Open, move, and resize interactive pages such as GitLab or Grafana alongside your diagram.
- **Shared history.** Undo or redo each edit by you or the agent. Use ⌘Z and ⇧⌘Z on macOS, or Ctrl+Z and Ctrl+Shift+Z on Windows and Linux. Zooming and panning leave history untouched.
- **Voice.** Flux records from the default microphone and uses BB’s configured voice service to transcribe your request when you click send. The transcript goes to the current thread with the target you selected when recording began. If the agent is busy, BB queues the message. Your chat draft and fullscreen view stay in place. The speaker button reads short agent updates aloud using a local English voice.

Widget layouts and starting values belong to the shared map. Your input stays in the panel until you reset the widget, change its controls or starting values, remove it, or reopen the panel. Typing and clicking leave map history untouched. In a text field, ⌘Z or Ctrl+Z edits the text.

## Example prompts

- “Trace the checkout request from the HTTP handler to the database write. Label each function.”
- “Read the migrations and draw an ER diagram inside PostgreSQL.”
- “Build a calculator with two inputs and four operation buttons.”
- “Add Success and Failure buttons. On failure, turn the API red and stop the flow on its incoming link.”
- “Open the Order API latency dashboard from Grafana next to the service.”

The examples use sample data. For your own system, give the agent access to the relevant code or metrics.

> [!IMPORTANT]
> Browser windows require Google Chrome on the BB server. All Flux threads on that server share one dedicated Chrome profile. Sign in through the embedded window. Flux saves the URL with the map, so keep secrets out of links.

## Development

Clone the repository and use Node.js 22.19 or later.

```sh
npm ci
npm run check
bb plugin install .
```

`npm run check` verifies formatting and types, runs ESLint and unit tests, and builds Flux. Use `npm run format:fix` to sort imports and format files. Run `npm run e2e` separately in a BB thread with Flux installed and Chrome available.

After rebuilding, run `bb plugin reload flux`. See the [Flux skill](skills/flux/SKILL.md) for canvas commands, scene data, and animation examples.
