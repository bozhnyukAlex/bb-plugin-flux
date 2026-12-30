# Browser windows

Use [raw scene commands](scene.md) in ordinary threads. Delegated tasks can only write through native Flux tools.

Open a site only at the user’s request. Use the supplied link or find the page through a verified source. For Grafana, find the dashboard, verify the panel title and ID, and get a direct link through Grafana MCP. Use the requested time range and environment.

Use HTTP(S) URLs without passwords, keys, or temporary tokens. Flux saves the URL in the scene. The user signs in through a separate Chrome profile. Never ask for a password or copy cookies. A snapshot shows the frame, title, and original domain. It cannot confirm whether the page loaded its data.

```json
{
  "id": "web",
  "kind": "browser",
  "title": "Documentation",
  "url": "https://example.org/",
  "x": 600,
  "y": 0,
  "width": 840,
  "height": 480,
  "color": "ice"
}
```

Use integer dimensions, 360–1920 wide and 240–1280 high. To resize or navigate, send the complete current node in `nodes` with the same ID and the desired changes. Respect manual placement. To extend the right edge, shift the center right by half the increase in width. Close the window with `drop`.
