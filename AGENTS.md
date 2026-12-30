# Developing Flux

Flux lets a person and AI agents think together on a shared, interactive canvas in BB. Help the person understand what is happening and steer the next step without reconstructing the system from a chat transcript.

**Use English for all repository content**, including code, UI, logs, prompts, skills, examples and fixtures. Preserve the user's runtime language. Keep unrelated translation work out of feature changes.

## Read by task

Open the relevant guides before changing behavior, including when working from the repository root.

- [Product](docs/product.md) for user interactions, agent behavior or a proposed new concept. Identify what the person should be able to see, ask or change.
- [Architecture](docs/architecture.md) for state ownership, identity, persistence, edit paths, voice and privacy.
- [Layout](src/shared/layout/AGENTS.md) for placement, routing and review, including changes to their callers.
- [Testing](tests/AGENTS.md) for selecting checks, fixtures and BB setup.

[The Flux skill](skills/flux/SKILL.md) guides agents using the canvas. Live voice guidance lives in `src/server/conversation.ts` and `src/server/canvas-tools.ts`. Check the affected surfaces when changing a tool or interaction. Developing the plugin alone does not authorize live edits, agent launches, recordings or paid calls.

## Development rules

- Share domain logic in `src/shared`. Both app and shared code may import only types from `src/server`. Keep server-only BB APIs, credentials and persistence there.
- Route saved map edits through the revisioned store. Keep camera, widget input and temporary marks out of history. Verify uncertain writes before retrying.
- Surface unsupported operations instead of silently substituting behavior. Tie limits to a documented constraint or a measured failure.
- On a fresh checkout use `npm ci`. For code changes run `npm run check`. Browser tests run separately. Report the revision, checks and unverified behavior.
- Update the relevant guide when its contract changes. Keep specific agent tactics in the skill or voice instructions and enforce mechanical constraints in code or tests.
