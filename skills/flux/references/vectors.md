# Vector nodes

Use `flux_draw_vector` for one illustration. The layer examples below also apply to [raw scene commands](scene.md) for vector nodes in ordinary threads. Delegated tasks can only write through native Flux tools.

Use `kind: "vector"` for custom shapes and animations. Draw from scratch or run `bb flux vector` to list examples and `bb flux vector radar` to get a complete node as JSON. Gallery readings and motion are illustrative. Send the entire node in `nodes` with its current ID and position. To edit one layer, find it by ID and preserve the others. Follow the usual rules for parents and links.

This sensor has a stationary body and a signal that rotates around the center.

```json
{
  "id": "sensor",
  "kind": "vector",
  "title": "Sensor",
  "color": "mint",
  "x": 400,
  "y": 180,
  "width": 180,
  "height": 180,
  "layers": [
    {
      "id": "body",
      "shapes": [
        { "type": "circle", "r": 52, "stroke": "accent", "fill": "#0d2130" },
        { "type": "text", "text": "Sensor", "size": 15, "y": 77 }
      ]
    },
    {
      "id": "signal",
      "shapes": [{ "type": "circle", "cx": 52, "r": 6, "fill": "#ffffff" }],
      "animations": [{ "type": "rotate", "duration": 3, "values": [0, 360] }]
    }
  ]
}
```

Use integers from 16 to 4096 for `width` and `height`. The origin is at the center. Flux clips everything outside the bounds. Use `title` to name the node and a `text` shape for a visible label. Stack one or more layers from bottom to top. Each layer needs a unique ID within the node. Optional layer coordinates `x` and `y` shift its local origin. Layer `rotate` sets the initial angle in degrees around that origin. To spin in place, center the shapes on local (0,0) and position the layer at the desired pivot. Include at least one shape per layer.

### Shapes and styles

Each entry in `shapes` has a `type` and uses SVG geometry. Omitted `x`, `y`, `cx`, and `cy` default to zero.

| Type                  | Fields                                                                                             |
| --------------------- | -------------------------------------------------------------------------------------------------- |
| `circle`              | `cx`, `cy`, `r`                                                                                    |
| `ellipse`             | `cx`, `cy`, `rx`, `ry`                                                                             |
| `rect`                | Top-left `x`, `y`, then `width`, `height`, and optional `rx`                                       |
| `line`                | `x1`, `y1`, `x2`, `y2`                                                                             |
| `polygon`, `polyline` | `points` as an array of `[x,y]` pairs                                                              |
| `path`                | `d` using M L H V C S Q T A Z in either case                                                       |
| `text`                | `text`, `x`, `y`, `size`, `anchor` (`middle`, `start`, `end`), and boolean `bold` and `mono` flags |

Style the shapes above with `fill`, `stroke`, `strokeWidth`, `dash` (an array of lengths), and `opacity` (0–1). Use the node’s `accent`, `none`, `#RRGGBB`, or `#RRGGBBAA`. For gradients, use `{"kind":"radial","from":"accent","to":"#00000000"}` or choose `linear` for a top-to-bottom gradient. By default, text uses an accent fill and shapes use an accent outline. Do not include markup or executable code.

### Symbols and packet streams

Use the following two shapes in the same `layers` as custom artwork. Both accept `opacity`. They are illustrations and do not create graph nodes or links.

- `symbol` draws a dimensional `database`, `client`, `service`, `compute`, `function` or `class`. Use `name`, centre `x` and `y`, `size` (default 96) and `fill` (solid colour or gradient). One database already includes three shaded disks.
- `flow` draws a stationary SVG path `d` with evenly spaced packets. Use a solid `stroke`, optional `strokeWidth`, `duration` in seconds per trip (default 3.3) and `count` from 1 to 8 (default 2). Reverse the path for the opposite direction. Keep the layer still and leave room for the packet glow.

This 280 × 160 illustration uses one layer. Run `bb flux vector traffic`, `exchange`, `handoff` or `fanout` for complete editable examples.

```json
{
  "id": "request",
  "shapes": [
    {
      "type": "flow",
      "d": "M-120 -44 Q-80 -44 -36 0",
      "stroke": "#51F5D7",
      "duration": 2
    },
    {
      "type": "flow",
      "d": "M36 0 Q80 44 120 44",
      "stroke": "#FFBE64",
      "count": 3
    },
    {
      "type": "symbol",
      "name": "database",
      "size": 80,
      "fill": { "kind": "linear", "from": "#9CEBFF", "to": "#317AFF" }
    }
  ]
}
```

### Animation

Add looping `animations` per layer. Flux applies them in list order, from outermost to innermost. Each needs a `type` and a `duration` in seconds (0.2–600). Optionally set `offset` to the starting time in seconds and `smooth:true` for easing.

Animations move the entire layer. Keep labels and tracks separate from travellers. For a circular orbit, place the layer at the pivot, offset the circle by its orbital radius and rotate through 360°. For a custom path, centre the traveller at local (0,0) and put the starting point in `follow.path` only. A single move has zero travel distance. See `bb flux vector sonar` for scale with fading, `pendulum` for a swinging pivot, `eclipse` for a transit and `charge` for staggered motion.

Use 2–32 keyframes in `values`. Give `rotate` angles in degrees, `translate` pairs of `[x,y]`, `scale` factors or `[kx,ky]` pairs, `opacity` numbers from 0 to 1, and `dash` stroke offsets. For `follow`, omit `values` and supply a `path`. Set `orient:true` to turn along the path. For example, `{"type":"follow","path":"M-60 0 Q0 -40 60 0","duration":2}`.
