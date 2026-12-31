# Thinking together on a shared canvas

Flux helps people understand a system and direct work as it happens. Reading one long agent response after another forces the reader to rebuild a mental picture after every update. Keep that picture visible, interactive and easy to return to.

## Design for this exchange

A developer asks an agent to draw the checkout path. They see the first verified hop while the agent investigates the rest. They point at the API and ask "What happens inside?" They can explore it, interrupt the explanation, return to the same layout and move the API by hand.

The developer asks another agent to put a cache below the API. If the API moved while the agent worked, the cache belongs below its new position. The developer can undo the addition and keep their move.

## Principles

- **Use voice and space together.** Speech carries questions and reasoning. The canvas shows relationships and changes. Reuse an existing path when it answers the question. A spoken answer can stand alone.
- **Let people steer early.** Keep partial results editable. Show who changed what and what is still running. Background work should leave the person's focus and conversation intact.
- **Make returning easy.** The map list shows project maps, recent activity, archived maps and safe saved-schema thumbnails. Archive only hides a map from the main list; Restore returns it and Delete asks for confirmation before erasing its results. On returning, **Since your last visit** summarizes what happened while the person was away, and **Show changes** highlights only that shown range without moving the camera, changing history or speaking automatically. A pointed saved note exposes its drawing and part so the assistant can read the full question without a snapshot.
- **Preserve spatial memory.** Extend a path nearby. Put internal detail inside its subject. Preserve manual positions and the way back. A cleaner layout alone is a poor reason to move familiar landmarks. Each panel keeps its own focus; the last explicit human movement on a map sets where that map opens next, without moving other panels or being overwritten by closing one. A removed level returns to the nearest existing level with a message.
- **Give people control.** Respect read-only requests. Save requested shared edits immediately and support selective undo. Keep navigation, widget input and temporary emphasis out of map history. Maps belong to the project and persist independently of threads: a person can return to a map after threads are deleted, while an explicit map deletion removes its results. In a Live call, a direct "switch to map ..." request opens that map in the same visible panel and conversation; asking about or editing another map does not move the screen. Interrupting speech or ending a call can leave a delegated task running. Stopping that run blocks later writes and preserves earlier work.
- **Keep claims checkable.** A link shows a possible path. Establishing what happened in a particular request needs evidence from that execution. Label sample metrics. Keep sources accessible without filling the canvas with excerpts.

## When to add a product concept

Ask which interaction existing tools cannot support. Flux owns guarantees that must hold across users and agents. Agents choose how to investigate, teach or compare designs.

For example, "Could the API call this service directly?" can use a proposal mark between existing nodes. Choosing **Keep** on a temporary mark makes it shared and undoable. The original route stays unchanged. Saving a proposal implies neither approval nor proof that the call exists.

Agents can compare options with ordinary groups and drawings. Several agents can develop one option. One agent can explore several. Avoid requiring a draft, a vote or a separate map per option.

## Review a change

Can the person see what changed, point to the next question and continue without rereading the chat? After an interruption, what remains visible, what can be undone and what continues independently?
