# Developing Flux

People, voice assistants and BB agents edit the same canvas in a BB thread.

**Use English only for all repository content.** This includes file names, identifiers, comments, scripts, skills, prompts, tool descriptions, UI labels, errors, logs, search terms, documentation, examples, tests and fixtures.

## Read by task

- [Product](docs/product.md) for user-visible behavior and design decisions.
- [Architecture](docs/architecture.md) for state ownership, edit paths, voice, tasks and recording.
- [Layout](src/shared/layout/AGENTS.md) for placement, routing and review, including their callers.
- [Testing](tests/AGENTS.md) for focused checks, fixtures and BB setup.

`skills/flux/SKILL.md` governs canvas use. Plugin development alone does not authorize live map edits, agent launches, recordings or paid calls.

## Development rules

- Share domain logic in `src/shared`. The panel may import only types from `src/server`. Keep server-only BB APIs, credentials and persistence there.
- Route saved edits through the revisioned store. Keep camera, widget input and temporary marks out of history. Verify uncertain writes before retrying.
- Avoid duplicate implementations, silent substitutions and arbitrary limits.
- On a fresh checkout run `npm ci`. For code changes run `npm run check`. Browser tests run separately. Report the revision, checks and unverified behavior.
