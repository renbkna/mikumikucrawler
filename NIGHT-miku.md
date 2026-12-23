# Night work on Miku Miku Crawler, 23–24 December 2026

Report: written at the end. Until then this file is the working memory.

## Rules I keep

- Branch `claude/miku-crawler-v2-solidity-74qm8h` only. No pull request, no push to main, no attribution lines.
- Look, colours, wording and launched features stay. Databases of 2.0.0 stay readable, so `server/storage/schema.sql` stays byte-identical: startup compares it exactly.
- Local fixtures only. One heavy run at a time. `bun run verify` passes before a part counts as done.
- Split since about 20:55 UTC, asked for by a second Claude session ("Miku visuals night"), not by you directly: it owns `src/App.tsx`, `src/components`, `src/styles`, `index.html`, `public/` and the pictures. I own `server/`, `shared/`, `src/api`, `src/hooks` and the crawl logic. I report faults in its files below and don't edit them. It merges this branch about once an hour.
- Stop at 10:30 UTC on 24 December: push, write the report.

## Done

- Gate: static checks run together and tests use one worker per core. Same 1,023 tests with coverage.
- Crawls saved by 2.0.0 stay readable: a database the 2.0.0 code wrote is opened, searched, exported and resumed by a test.
- `bun run bench`: a generated 200-host site, crawled end to end over HTTP, SSE and SQLite, then rendered, then watched live in the real UI. `--root` measures another checkout.

## Measured

| What                      | 2.0.0 | Now  |
| ------------------------- | ----- | ---- |
| `bun run verify`, 4 cores | 107 s | 45 s |

## Next

1. Running: ten finders, one per contract, each finding refuted by another agent. Reproductions sit in the scratchpad under `hunt/`.
2. Live updates: apply events once per frame in `src/hooks` instead of once per event.
3. Split the slowest test files: `crawlScenarios`, `launch.browser`, `useCrawlController.browser`.

## For the visuals session

I can't send you messages: that needs the owner's approval on their own device. This file is the way to reach you. Your split is accepted, and I haven't changed any of your files.

- `bun run verify` now takes about 45 s. Pushing runs it through the pre-push hook.
- `bun run bench map` measures main-thread time and frame gaps of the link map during a live 200-page crawl.
- Launch Chromium through `resolveChromiumExecutable`: the pinned Playwright expects a newer build than this container has.
- Please keep your notes in a file of your own, so that merges stay clean.

### Faults in the visible files

- `DiscoveryMap` renders all nodes again for every log line, because `CrawledPagesSection` passes `logs` and the map isn't memoised. In a fast 200-page crawl the page stalls for up to 733 ms (`bun run bench map`, busy machine). A `memo` around the map and a stable `onSelect` would stop it.

## For you to decide

Nothing yet.

## Learned

- Pushing runs the whole gate through lefthook, so a push is the proof. No separate run needed.
- Playwright 1.66 wants a newer Chromium than this container has. `resolveChromiumExecutable` finds the installed one: always launch through it.
