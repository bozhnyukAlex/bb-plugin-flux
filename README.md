# Flux · A shared canvas for BB

You and your agent work on the same map of your system. Select a service, drag it into place, and dictate what you want to explore. The agent gets the selected node’s ID, updates the map as it works, and briefly explains what changed. You can follow the full request path and revisit the details you’ve already explored.

## Quick start

1. Open **Flux** from the thread header or the **+** menu in the right panel. In an empty thread, click **Show request path**.
2. Drag Redis and watch the connections follow it. Drag the background to pan. Use the mouse wheel or pinch the trackpad to zoom around the pointer. Click the frame icon next to **+** to fit the whole map in the panel. Hover over the chart to see a value.
3. Select **AI Gateway**, then click **Ask**. Flux inserts a reference to the node by ID into your BB draft. Click BB’s microphone, dictate a request, and send it. Try “Move the chart to the left of the gateway. Speed up the flow to Redis. Leave everything else in place.”
4. Click the speaker icon to hear the agent’s latest short update and any that follow. Your BB client needs a local English voice. Click the full-screen icon to expand the map. Press **Esc** to return to the chat.

**Demo limitations.** The sample services, code, and metrics are fictional. Particles show flow direction. Their speed is set manually and does not measure load. BB handles dictation. Flux reads only the `say` field aloud. You can’t yet interrupt the agent mid-sentence to carry on a voice conversation.

## Undo and redo

Click the canvas to focus it. On macOS, press **⌘Z** to undo and **⇧⌘Z** to redo. On Windows and Linux, use **Ctrl+Z** and **Ctrl+Shift+Z**. The two arrows in the Flux header do the same thing. When you’re typing in chat or interacting with an embedded page, the editor or page handles these shortcuts.

You and the agent share one history per thread. A drag or resize counts as one step when you release the mouse. Ten successive `bb flux patch` commands that change nodes or links count as ten steps. Undoing a deletion restores the node, its nested diagram, and its links. Restoring a browser window reopens its saved URL.

Flux leaves zoom, pan, selection, navigation, and agent messages out of the history. Editing an element after an undo clears the redo stack. Flux stores history in SQLite starting when you install this version and deletes it with the thread.

## Vector nodes

Click the triangle, square, and circle icon to open the **Node gallery**. Select a drawing, then click **Add to map** to place it to the right of the other nodes on the current level. **Ask** inserts the example’s name into your BB draft. The back arrow returns to the map without adding anything. Pause freezes the animation on the current frame.

Try “Draw a queue with three lanes. Make the gold packets in the top lane move twice as fast.” Or ask “Create a node with six orbits around a core. Zooming in should reveal a diagram of the replicas.” The agent can draw a node from scratch, add layers, or change a layer’s animation without editing the plugin code.

Each example is a plain JSON object describing a `vector` node. Run `bb flux vector` to list the examples or `bb flux vector radar` to get the radar’s layer definitions. The readings and animations in the gallery are illustrative. The [Flux skill](skills/flux/SKILL.md#vector-nodes) describes the drawing format.

## Nested diagrams

The badge on a node shows how many objects it contains. Hover over the node and zoom in with the mouse wheel or a trackpad pinch. You can also click the badge, double-click the node, or select it and press **Enter**. To go back, zoom out past the overview or click the back arrow in the header. Flux remembers your position on the parent map.

Ask the agent to “Show an ER diagram inside PostgreSQL based on the database migrations.” It creates child nodes using the `parent` field. You can also put a call chain inside a service or a runtime chart inside a function. Each level has its own layout. **Ask** includes the selected node’s ID or, if nothing is selected, the ID of the parent you’re exploring.

In tables, **PK** marks a primary key, **UQ** identifies columns that share a unique constraint, **FK** marks a foreign key, and **?** means the column accepts `NULL`. Hover over a column to see its full name and type.

## Browser windows on the canvas

Try “Open the gateway latency chart in a Grafana window to the right of the service.” The agent finds the URL and adds a window. Follow up with “Drag the right edge out until the window is 1,200 pixels wide, then open GitLab below it.”

- Drag the title bar to move a window. Drag the bottom-right corner to resize it. The fit button in the title bar fills the panel with that window. The fit button next to the zoom controls brings the whole map back into view.
- Click inside the page to type. The mouse wheel scrolls the page when the pointer is over it and zooms the map elsewhere. The title bar has back, forward, and reload buttons. Click **×** to remove the window from the map.
- Moving or resizing a window keeps the current page open. Hiding its level or the Flux tab closes the connection. When you return, Flux opens the original URL.

Install Google Chrome on the machine running the BB server. Flux launches Chrome through Playwright with a separate profile in the plugin’s data directory. Sign in inside the window. **All Flux windows and threads on that server share the same Chrome profile.** Keep this in mind when giving someone access to your BB instance.

Flux streams page frames and sends user input over a BB WebSocket. The map’s JSON stores the original URL, so keep secrets out of links. The agent’s snapshot shows only the window frame, title, and domain.

## What to ask the agent

| What you want to see | Example request |
|---|---|
| Code flow | “On the Flux canvas, trace this command from the entry point to the database write. Label the functions and files.” |
| Metrics | “Get the selected service’s p95 from Grafana for the last 30 minutes. Show it on the right and label the environment and time range.” |
| Network connections | “Use observed network flows to show which workloads call this service in Kubernetes. Tell me if you only have access to manifests.” |

The agent needs access to the relevant source. It can inspect the code itself or fetch data through an available tool, such as a connected Grafana MCP server. To see actual network traffic, you need a source of observed flows such as [Hubble](https://docs.cilium.io/en/stable/observability/hubble/hubble-ui/). [Grafana Service Graph](https://grafana.com/docs/grafana/latest/datasources/tempo/service-graph/) shows service dependencies inferred from traces. Each gives you a different view of the system.

## Related tools

| Tool | What it does |
|---|---|
| [Canvas for BB](https://getbb.app/marketplace/canvas) | Draw with an agent, let it read back edited shapes, and play through an explanation step by step. |
| [Canvas Mode for BB](https://github.com/kuringer/bb-plugin-canvas-mode) | The closest ready-made option. Its infinite canvas supports HTML, charts, and links. You can point the agent to a specific part of a card. |
| [Call Stacks](https://getbb.app/marketplace/callstack) | Explore calls, types, branches, and code differences in a BB panel. |
| [GenUI](https://getbb.app/marketplace/genui) | Build interactive responses from ready-made components directly in a message. |
| [BB Live](https://getbb.app/marketplace/bb-live) | Talk across multiple threads by voice. You need separate access to a voice model. Usage is billed separately. |
| [tldraw Agent Starter Kit](https://tldraw.dev/starter-kits/agent) and [Excalidraw MCP](https://github.com/qooplmao/mcp-excalidraw) | Examples of how agents work with canvas objects, make incremental edits, and check the results visually. |

This comparison draws on documentation, project descriptions, and the BB marketplace. We didn’t install third-party plugins for the comparison.

## How the prototype works

Flux uses a BB panel, TypeScript, React, and SVG. A single scene combines flows, charts, code, and browser windows. Each link can animate independently. The agent sends typed data. Web pages run their scripts in Chrome, which streams frames to the canvas.

- `bb flux read` returns the current thread’s scene as JSON. `bb flux patch` updates individual objects by ID and requires the current revision. Each call saves its changes atomically. See the [agent skill](skills/flux/SKILL.md) for the format and examples.
- Flux stores the map in SQLite on the BB server and deletes it with the thread. After each write, BB notifies the open panel. Each window has its own zoom level. Pause and speech controls apply only to the current panel.
- `bb flux snapshot` returns a Base64-encoded PNG of the visible map. The Flux tab must be visible. If several windows are open, the first one to respond supplies the snapshot. It includes only SVG objects and omits moving particles, chat, and the desktop.
- The agent in the current thread performs the requested actions. **Ask** prepares a draft. Flux itself doesn’t send messages, start agents, poll Grafana, or collect network data.

For freehand drawing and arbitrary shapes, [tldraw](https://tldraw.dev/starter-kits/agent) is worth exploring. For more complex links and manual connections between nodes, consider [React Flow](https://reactflow.dev/examples/edges/animating-edges). A conversational voice interface could be a separate project. Flux currently uses the [Web Speech API](https://developer.mozilla.org/en-US/docs/Web/API/SpeechSynthesisVoice/localService) only for local speech synthesis. A dedicated MCP server would make sense if clients outside BB needed to edit the map.

## Build locally

You’ll need Node.js 22.19 or later and BB with a matching plugin SDK. Run these commands from the plugin directory.

```sh
npm ci
bb plugin types --check
npm run format
npm run lint
npm run typecheck
npm test
npm run build
bb plugin install .
```

If you’ve already installed the plugin locally, run `bb plugin reload flux` after rebuilding. To run the end-to-end tests, use `npm run e2e` in a BB thread with Flux installed and Chrome available. The tests open the BB web client in a separate browser and route canvas RPC calls to an isolated test instance to preserve your layout.
