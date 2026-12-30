# Testing Flux

Run from the repository root with Node 22.19+ (CI uses Node 24).

## Focused checks

```sh
./node_modules/.bin/vitest run tests/unit/collaboration.test.ts
npm run e2e -- --list
npm run e2e -- -g 'widget controls keep local undo'
```

`npm test` already selects all of `tests/unit`. Appending a filename can still run everything. CI runs `npm run check` for formatting, lint, types, unit tests and build. Run `npm run e2e` separately. `--list` only discovers tests.

| Change                    | `tests/unit/*.test.ts`                                                   | `tests/e2e/*.spec.ts`                                                                 |
| ------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| History, concurrent edits | `scene`, `edit`, `groups`, `collaboration`                               | `drawing` for two tabs and selective undo                                             |
| Placement and routing     | `layout`, `composition`, `route-quality`, `layout-review`, `layout-load` | `drawing` for booking, incremental layout, drag and selection                         |
| Tools and permissions     | `editor`, `agent-tools`, `voice-map`, `conversation`                     | `drawing` for lost replies and invalid batches, `voice` for interruption and teardown |
| Widgets and artwork       | `widget`, `library`, `annotations`, `scene`                              | `flux` for focus, native undo and gallery, `drawing` for clipping                     |
| Tasks and recordings      | `work`, `trace`, `agent-tools`, `capture`                                | `drawing` for publication, privacy and playback, `flux` for visible capture           |

Reuse `tests/architecture.ts`, `tests/booking.ts` and `tests/widgets.ts`. For widget changes, type with map redo available and assert the input changes while the scene revision and redo stay intact.

## Choose a regression case

Test the user-visible consequence at the narrowest boundary that can observe it. Use these examples when relevant.

- **Identity or storage.** Start with two ordinary threads and a worker bound to the first. Verify isolation, reopen, a follow-up rejecting the old run, and separate deletion of worker and owner. Check history, materials and recordings against the intended lifetime. Use `scene`, `work`, `agent-tools` and `trace` as starting points.
- **New interaction.** Check what a second panel sees and what survives undo. For example, keeping a proposal can save a drawing without adding a traversable link. A temporary highlight should leave redo available.
- **Edit feedback.** Separate a rejected write, a lost reply and an unavailable review after commit. Check the actual revision and history so a retry cannot silently duplicate work.

## Browser checks

- Require Chrome, `BB_SERVER_URL` and `BB_THREAD_ID` in the executing environment. Verify presence without printing values.
- Tests open the installed BB panel. Check the source with `bb plugin list --json`. A build alone cannot confirm the loaded version. Follow `README.md` under Development in an authorized test environment. Reloading can interrupt sessions.
- Check which RPCs, workers and media peers the fixture simulates. Real Chrome and the BB shell alone cannot establish live provider behavior or worker permissions.
- Keep the first failure, repeat the case in isolation, then rerun the original suite. Record expected and observed behavior separately from missing prerequisites. Keep credentials, private recordings and real board content out of fixtures and reports.
