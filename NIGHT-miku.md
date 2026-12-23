# Night work on Miku Miku Crawler, 23–24 December 2026

Report: written at the end. Until then this file is the working memory.

## Rules I keep

- Branch `claude/miku-crawler-v2-solidity-74qm8h` only. No pull request, no push to main, no attribution lines.
- Look, colours, wording and launched features stay. Databases of 2.0.0 stay readable, so `server/storage/schema.sql` stays byte-identical: startup compares it exactly.
- Local fixtures only. One heavy run at a time. `bun run verify` passes before a part counts as done.
- Stop at 10:30 UTC on 24 December: push, write the report.

## Done

- Gate: static checks run together and tests use one worker per core. Same 1,023 tests with coverage.
- `bun run bench`: a generated 200-host site, crawled end to end over HTTP, SSE and SQLite, then rendered, then watched live in the real UI. `--root` measures another checkout.

## Measured

| What                      | 2.0.0 | Now  |
| ------------------------- | ----- | ---- |
| `bun run verify`, 4 cores | 107 s | 45 s |

## Next

1. Running: ten finders, one per contract, each finding refuted by another agent. Reproductions sit in the scratchpad under `hunt/`.
2. Map jank during a live crawl: every log line re-renders all 200 nodes. Batch events per frame, memoise the map.
3. Split the slowest test files: `crawlScenarios`, `launch.browser`, `useCrawlController.browser`.

## For you to decide

Nothing yet.

## Learned

- Pushing runs the whole gate through lefthook, so a push is the proof. No separate run needed.
- Playwright 1.66 wants a newer Chromium than this container has. `resolveChromiumExecutable` finds the installed one: always launch through it.
