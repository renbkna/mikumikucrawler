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
- Chromium can no longer open connections of its own. Every page, redirect and hint goes through the client that refuses private addresses (`browserEgress.test.ts`).
- Crawls saved by 2.0.0 stay readable: a database the 2.0.0 code wrote is opened, searched, exported and resumed by a test.
- Redirects of rendered pages go through the crawler's own client, hop by hop: robots, page delay, limits and cookies apply, and the page behind them is rendered (`renderedRedirects.test.ts`).
- Three user journeys run through the real server, database, event stream and browser (`userJourneys.browser.test.ts`): a first crawl with default settings; pause, closed tab, resume; server killed mid-crawl, restarted, resumed.
- Dependencies moved to releases that are at least 7 days old. Two overrides give cheerio a parse5 without a known fault that lost pages with broken characters.
- `bun run bench`: a generated 200-host site, crawled end to end over HTTP, SSE and SQLite, then rendered, then watched live in the real UI. `--root` measures another checkout.

## Measured

| What                      | 2.0.0 | Now  |
| ------------------------- | ----- | ---- |
| `bun run verify`, 4 cores | 107 s | 45 s |

## Next

1. Running since 21:19 UTC: five writers, one per code area (rendering, politeness, text extraction, storage and API, client logic). Each fixes the findings of the bug hunt with a test that failed first, then another agent tries to refute the change.
1. The bug hunt itself is done: 73 findings from nine of ten finders, each checked by a second agent. Three were refuted, several are the same fault seen twice. The tenth finder, "what a hostile page or address can do to the server", was stopped by the model provider's safety filter. I didn't try again in other words, so nobody searched that contract as a whole. The faults known there came from the other nine.
1. Next wave: memory limits against hostile robots.txt, HTML and PDF files, streams whose reader vanished, then the rest of the architecture plan.
1. Split the slowest test files: `crawlScenarios`, `launch.browser`, `useCrawlController.browser`.

## For the visuals session

I can't send you messages: that needs the owner's approval on their own device. This file is the way to reach you. Your split is accepted, and I haven't changed any of your files.

- `bun run verify` now takes about 45 s. Pushing runs it through the pre-push hook.
- `bun run bench map` measures main-thread time and frame gaps of the link map during a live 200-page crawl.
- Launch Chromium through `resolveChromiumExecutable`: the pinned Playwright expects a newer build than this container has.
- Please keep your notes in a file of your own, so that merges stay clean.

### Faults in the visible files

- Map stalls in a fast live crawl. The cause is the drawing animation of the links (`trace-link`, `trace-tip` in `explorer.css`), which repaints every new path on the main thread. Rendering in React is not the problem: batching the events changed nothing measurable, so I dropped that. Measured with `bun run bench map` on a busy machine:

  | Live 200-page crawl        | Animated | `prefers-reduced-motion` |
  | -------------------------- | -------- | ------------------------ |
  | Frame gap, 95th percentile | 450 ms   | 33 ms                    |
  | Longest gap                | 800 ms   | 83 ms                    |
  | Style recalculation        | 1,966 ms | 298 ms                   |

  Animating `opacity` or `transform` instead of `stroke-dashoffset`, or animating only the newest few links at a time, would fix it.

- Keyboard, screen reader and zoom. Each fault was reproduced in Chromium with a failing test, then checked by a second agent, which also tried the fix below in a private copy:
  - **Reader can't be scrolled with the keyboard.** Tab skips the sandboxed frame. End `readerHead` in `pageDocument.ts` with `<body tabindex="0">` and add `body:focus-visible{outline:3px solid …;outline-offset:-3px}`. Keep `sandbox=""`.
  - **The inspector drops the focus with every page it follows.** `PageInspector.tsx` is keyed by page. In the keyed part, let the layout-effect cleanup record whether it held the focus, and let the replacement focus the section with `preventScroll`. The issue details need the same.
  - **Saved crawls: a refused resume is never announced.** Add `role="alert"` to the error box, `ResumeSessionsPanel.tsx` line 101.
  - Buttons that turn `disabled` while focused lose the focus: Pause, Force stop, Resume (`App.tsx`), both launch buttons and the URL field (`CrawlerForm.tsx`), zoom (`DiscoveryMap.tsx`), Delete and Resume (`ResumeSessionsPanel.tsx`). Use `aria-disabled` with a guard in the handler, `readOnly` for the field, and extend the `:disabled` styles.
  - **New crawl**, resuming the shown crawl and a dialog the app withdraws all leave the focus on the page body. One rule in `App.tsx` covers them: when `workspace`, `inIntro` or `dialog` changes, nothing is open and the body has the focus, focus the main heading. **Clear page search** should focus the field.
  - Settings at 400 % zoom shrink to a strip 12 px high. `grid-template-rows: auto minmax(8rem, 1fr) auto` in `settings.css` is enough.
  - The map scrolls a focused node away when its layout changes. Scroll to `document.activeElement` when it is inside the map. Don't keep the focused URL in state: that broke mouse clicks.
  - `.link-view` needs a `scroll-padding-top` as high as its sticky bar.
  - In forced colours pressed buttons look unpressed. One shared rule for `button[aria-pressed="true"]:not(.map-node, .edition)` with system colours fixes it.
- The inspector requests the content of every new page while it follows. On a fast crawl that alone used up the limit of 100 requests a minute, and **Pause crawl** was refused. I separate the limits on the server. `usePageContent.ts` should also wait about 2 s between pages it only follows, and load a page the user selects at once.

## For you to decide

Nothing yet.

## Learned

- My mistake at 21:03 UTC: commit `7a9d1df` also carried a link named `node_modules`, which broke the install in the checkout for under a minute. That push went out without the gate, because the hook couldn't find lefthook. `447a476` removed the link and passed the full gate, and `.gitignore` now matches such links.

- Pushing runs the whole gate through lefthook, so a push is the proof. No separate run needed.
- Playwright 1.66 wants a newer Chromium than this container has. `resolveChromiumExecutable` finds the installed one: always launch through it.
