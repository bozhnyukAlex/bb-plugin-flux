# Interactive widgets

For a standard control, use a library template. For custom widgets in ordinary threads, use [raw scene commands](scene.md). Delegated tasks can only write through native Flux tools.

Compose a `widget` in `nodes` for local demos. A button can set several variables together. A formula recomputes when either input changes. This calculator switches between addition and multiplication.

```json
{
  "id": "calc",
  "kind": "widget",
  "title": "Calculator",
  "color": "mint",
  "x": 0,
  "y": 0,
  "width": 340,
  "initial": { "a": "18", "b": "3", "result": ["+", "a", "b"] },
  "rows": [
    [{ "type": "output", "label": "Result", "bind": "result" }],
    [
      { "type": "number", "label": "First", "bind": "a" },
      { "type": "number", "label": "Second", "bind": "b" }
    ],
    [
      { "type": "button", "label": "+", "set": { "result": ["+", "a", "b"] } },
      { "type": "button", "label": "×", "set": { "result": ["*", "a", "b"] } }
    ]
  ]
}
```

- Declare 1–32 variables in `initial`. Names start with an ASCII letter and contain letters, digits or underscores. Values are strings (including numeric input) or formulas `[op, left, right]`. Use `+`, `-`, `*` or `/` with two scalar variable names or numeric constants. Formulas cannot reference other formulas. No code, markup, network requests or agent calls.
- Use 1–12 rows of 1–6 equal-width controls. Set `width` to an integer from 220 to 1600, at least 24 + 60 per column. Prefer 140 per input. Omit height. Allow 56 units plus 76 per row, or 52 for a row of just buttons, toggles and labels.
- Give each control a short `label`. Use `type:"label"` for static text, `button` with `set` for assignments, and `output` with `bind` to display a variable. Each scalar can have one input bound to it. Choose `text`, `number`, `slider` (integer `min` and `max` within ±1000000), `select` (2–32 distinct string `options`) or `toggle` (distinct `on` and `off` strings). Keep initial and button values valid for that input.

Use optional `bindings` to drive other objects at the same level. For example, with an existing service `api` and link `call`, add this node.

```json
{
  "id": "test",
  "kind": "widget",
  "title": "Simulate response",
  "color": "ice",
  "x": 0,
  "y": 300,
  "width": 310,
  "initial": { "tone": "mint", "flow": "fast" },
  "rows": [
    [
      {
        "type": "button",
        "label": "OK",
        "set": { "tone": "mint", "flow": "fast" }
      },
      {
        "type": "button",
        "label": "Error",
        "set": { "tone": "rose", "flow": "still" }
      }
    ]
  ],
  "bindings": [
    { "target": "api", "property": "color", "bind": "tone" },
    { "target": "call", "property": "motion", "bind": "flow" }
  ]
}
```

Bind a node's `color` or `detail`, a link's `label` or `motion`, or either object's `visible` (`"true"` or `"false"`). Each property can have one binding. Use buttons, toggles or menus for color, motion and visibility. Browser and widget nodes cannot be targets. Vectors have no visible detail. Dropping a target also removes its bindings.

Input stays local to the panel. Moving and navigating preserve it. Reset (↻), changing `rows` or `initial`, deletion and closing the panel clear it. Map undo/redo tracks edits to the definition and placement. Inside a text field, undo edits text. `read` returns the definition. Snapshots show control labels and visual effects but omit input, output and bound text. Keep secrets out of the scene.
