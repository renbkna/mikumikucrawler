# Night work on Miku Miku Crawler, 23–24 December 2026

## Report

Version 2.0.0 crawls well on ordinary sites, but many things could end or falsify a crawl. About 150 commits on `claude/miku-crawler-v2-solidity-74qm8h` fix what I found. Look, wording and features are unchanged, and databases of 2.0.0 open as before.

**What works now that didn't before, and how to try it**

Start with `bun install --frozen-lockfile`. Every command below runs local test sites only.

| What works now                                                                                                                 | Command                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| Whole user journeys in a real browser: launch, limits, lost connection, second tab, crash, exports, keyboard only              | `bun test server/__tests__/*ourneys.browser.test.ts`                                                 |
| Hostile pages can't end the server or fill its memory or disk: pop-ups, damaged addresses, PDF and HTML bombs                  | `bun test server/__tests__/renderedPage.test.ts server/__tests__/hostileDocuments.test.ts`           |
| Rendered pages keep what a visitor sees: web components, lazily loaded parts, pages behind redirects, slow advertisement hosts | `bun test server/__tests__/rendered*.test.ts`                                                        |
| Politeness: page delay, `Retry-After` and robots.txt hold for every request, redirects included                                | `bun test server/__tests__/hostPacing.test.ts server/__tests__/robots*.test.ts`                      |
| Crawls survive a full disk, a crash after any write, a lost answer, an outage                                                  | `bun test server/__tests__/storageFailures.test.ts server/__tests__/crashRecovery.test.ts src/hooks` |
| Crawls saved by 2.0.0 open, search, export, resume and delete                                                                  | `bun test server/__tests__/savedCrawls200.test.ts`                                                   |
| Japanese, Chinese, Thai, Arabic and Hebrew text is saved and found, also from PDFs                                             | `bun test server/__tests__/pageText.test.ts server/processors server/storage`                        |
| Everything at once, the gate                                                                                                   | `bun run verify`                                                                                     |

The full list is under "Done".

**Measured**, this container, old and new alternating three times:

| What                                         | 2.0.0            | Now                                                 |
| -------------------------------------------- | ---------------- | --------------------------------------------------- |
| Static crawl, 200 hosts                      | 155 pages/s      | 177 pages/s                                         |
| Work per page in the server itself           | 15.7 ms          | 2.6 ms (reading documents moved to other processes) |
| Work per page in total                       | 15.7 ms          | 13.6 ms                                             |
| Rendered crawl                               | 8 pages/s        | 8 pages/s                                           |
| Memory of server and readers in a long crawl | 235–260 MB, flat | 250–270 MB, flat                                    |
| Search for "the" in 200 large pages          | 913 ms           | 34 ms                                               |
| Live map, main-thread time for 200 pages     | 4.3 s            | 3.3 s                                               |
| Tests                                        | 1,023            | 1,740                                               |

New and old versions work together: the new frontend completes a crawl on a 2.0.0 server, and the old one on the new server. The demo's two halves can be deployed in any order.

**What failed or is not proved**

- The part "what a hostile page can do to the server" was stopped by the model provider's safety filter as a search of its own. The faults fixed there came from the other nine searches and from reviews. It deserves a look by a person.
- No Docker image was built here, and nothing was tried on macOS or Windows.
- The rendered crawl is not faster: nearly all its time is Chromium.

**Unfinished, and where it is**

The branch itself is complete and passes the gate. What was still being written when the week's usage ran out is saved as patch files in `night-unfinished/`. None of it is needed for the branch to work. Delete the folder if you don't want to go on with it.

| Patch                             | What it does                                                                                                                                                    | State                    |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| `clientfix.patch`                 | A snapshot leaves out whether a crawl was rendered when a restarted server doesn't know. A tab that follows a crawl learns that the browser was lost on the way | Half written             |
| `renderfix.patch`                 | Splits the 2,129-line test of the renderer by subject                                                                                                           | Half written, tests only |
| `vismap.patch`, `vispanels.patch` | Last touches to how the map's lines are drawn and to a keyboard test                                                                                            | Small, not checked       |

Not checked by a second agent yet: the newest changes to the link map, the panels, redirect loops, waiting sites and the rendering time limits. They pass all tests.

**What is next:** see "Next". **What I need from you:** see "For you to decide". Each item has a recommendation, and none is urgent.

## Rules I keep

- Branch `claude/miku-crawler-v2-solidity-74qm8h` only. No pull request, no push to main, no attribution lines.
- Look, colours, wording and launched features stay. Databases of 2.0.0 stay readable, so `server/storage/schema.sql` stays byte-identical: startup compares it exactly.
- Local fixtures only. One heavy run at a time. `bun run verify` passes before a part counts as done.
- From 20:55 to 01:35 UTC the work was split, asked for by a second Claude session ("Miku visuals night"), not by you directly: it owns `src/App.tsx`, `src/components`, `src/styles`, `index.html`, `public/` and the pictures. I own `server/`, `shared/`, `src/api`, `src/hooks` and the crawl logic. That session has ended, so its files are mine again. Nothing of its branch `claude/miku-miku-crawler-visuals-ogjbq8` is in this one.
- Stop at 10:30 UTC on 24 December: push, write the report.

## Done

Every fix has a test that failed before it. A second agent tried to refute each lane, and what it found was fixed too.

**Crawls that no longer break**

- One page that answers with an odd status such as LinkedIn's 999, or one link to a host like `example.com...`, ended the whole crawl. Now it is one failed page or no link at all. Crawls that 2.0.0 paused with such links resume.
- A full disk or one failed write deleted the queue. Now the crawl is interrupted and can be resumed.
- Resuming a crawl that was paused during an outage deleted its queue. Now it works through it.
- If the answer to a launch or resume got lost, the crawl ran on without any control in the app. Now the app finds it again.
- A database at its storage limit can delete crawls again. Before, deleting or starting one failed with "disk is full". Starting a crawl there first frees unused space instead of deleting a saved crawl.
- If the database can't be opened, the server names the file and the real reason. Before, it always blamed another crawler process, or in development sometimes said nothing.
- If a shorter path to a waiting page shows up, its links count from there, so pages within the crawl depth are no longer lost.
- The server stops within about three seconds, also when a browser no longer reads its live stream.
- The app opens also after a fast crawl used up the 100 reads a minute. Before, a reload could show raw JSON.
- If another tab deleted the crawl, Resume says so and ends it. The map, the counters and the pages already opened stay.
- A client that read a lot could no longer press Pause or export. Commands, page contents (400 a minute) and other reads (100) have separate limits now.

**Rendered pages**

- A page that opened a pop-up could end the whole server process. Now pop-ups load nothing, and no late answer can end the process.
- One response that never ends, such as a live chat, withheld all other scripts of a page. Apps that load parts with their own CSS (Vite) stayed empty. Both render now.
- One damaged address in a page, such as an image from `http://xn--a/`, could end the whole server. It is refused now.
- Only a page's newest navigation decides what is saved. Before, a late 404 of an address the page had already left could replace it, and a page that keeps redirecting itself ran forever.
- The crawler pressed buttons like "Accept invitation" when a page mentioned cookie settings. Now it presses only the accept button of a visible cookie prompt.
- Pages built from web components are saved with the text and links inside them. Before, rendering lost all of it.
- Advertisement hosts that never answer no longer keep a page from loading its own scripts.
- A page could write files of any size to the server's disk by starting made-up downloads. They are refused now.
- A tab shows the end of a crawl at once. Before, it could show "Running" without a connection for a moment.
- The notice that a server can't render reaches the tab. Before, it was sent before the tab listened.
- Launching a crawl on a full disk deletes the oldest finished crawls or says that the disk is full. Exports survive a pause of the network.
- Leftover downloads stop once a page is saved. Collapsed `<details>` are searchable.
- Ctrl+C saves a running crawl while Chromium is open. Closing the terminal ends the server.

**Hostile and damaged documents**

- HTML, JSON and PDF files are read in separate processes that end at 512 MiB. A hostile file fails alone and the server stays up. Before, a PDF of a few MB could take gigabytes in the server itself.
- A small HTML page can't grow to gigabytes while it is parsed.

**Politeness**

- Every request, redirects included, asks one owner right before it leaves (`HostSchedule.ts`). 2.0.0 could send several pages at once after a slow robots.txt, and redirects could starve until pages failed.
- `Retry-After` on robots.txt is honoured. Known rules stay in force while robots.txt can't be read. A delay above 60 s counts as 60 s instead of none.
- robots.txt is matched by the rules of its standard (RFC 9309). Links with an empty query or differently written special characters are recognised as excluded, and a file over 512 KiB counts with its first 512 KiB instead of being ignored. A hostile file can no longer fill the memory or stop the server for seconds.
- Redirects to excluded places are skipped pages, not failures, so 20 of them no longer stop a healthy crawl.

**Reading pages**

- Redirects of rendered pages go through the crawler's own client, hop by hop, and the page behind them is rendered.
- PDFs are read off the server's thread: a heavy one no longer freezes the API, and force stop ends it. Chinese and Japanese PDFs keep their text, and words with a font change stay whole.
- Search finds words inside Japanese, Chinese and Thai sentences and English words typed halfway. Word counts work for those languages.
- Pages nested deeper than 128 levels, such as old guestbooks with unclosed tags, are read instead of failing. So are pages whose server sends the Content-Type twice, and PDFs with stray bytes in front.
- Text of server-rendered web components is saved. Hebrew and Arabic PDFs made by browsers keep their reading order. Words with invisible soft hyphens are found.
- Redirects to addresses with unescaped characters, such as `/曲/初音`, reach the page.
- XHTML, late charset declarations, `<meta name="Description">` and older block elements are read correctly.

**Under the hood**

- The crawl's core has one owner per decision: page budgets, link rules, counters, how a run ends (`RunRecord.ts`), when a request may leave (`DocumentAdmission.ts`). Duplicate checks are gone.
- One dependency less: `robots-parser`.
- Gate: static checks run together, tests use one worker per core.
- Crawls saved by 2.0.0 stay readable: databases the 2.0.0 code wrote are opened, searched, exported, resumed and deleted by tests, one of them from a killed server. Another test cuts a crawl off after every single write and finishes it.
- 13 user journeys run through the real server, database, event stream and browser (`server/__tests__/*ourneys.browser.test.ts`): settings that are kept, lost connections, a second tab, every export, hostile page titles, a whole crawl by keyboard.
- The largest test files are split by subject. Tests that could not fail for a real fault are gone. Hundreds of deliberate faults were tried against the old and the new files, and nothing that was caught before slips through now.
- Dependencies moved to releases that are at least 7 days old. Two overrides give cheerio a parse5 without a known fault that lost pages with broken characters.
- `bun run bench`: a generated 200-host site, crawled end to end, rendered, then watched live in the real UI. `--root` measures another checkout.

## Next

1. The bug hunt is done: 73 findings from nine of ten finders, each checked by a second agent. Three were refuted, several are the same fault seen twice. The tenth finder, "what a hostile page or address can do to the server", was stopped by the model provider's safety filter. I didn't try again in other words, so nobody searched that contract as a whole. The faults known there came from the other nine.
2. Let a second agent try to refute the newest changes, listed under "Unfinished". Finish or drop the patches in `night-unfinished/`.
3. Measure again. The figures above are from about 01:00 UTC, before the last changes to the link map, which should have made it smoother.
4. Read README.md and docs/ once more against the code.

## Faults in the visible files

Nearly all of this is fixed now. This list was the work order.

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

- A fake clock in a browser test now stands still until the test moves it (`browserFixture.ts`). It used to run on in real time, which made `ToastRegion.browser.test.ts` fail in a third of the runs under load. If a new test of yours waits for something after `page.clock.install()`, advance the clock with `runFor`.
- The Reader drops `dir` and `lang` of the page's `<html>` and `<body>`, so Arabic and Hebrew pages read from left to right (`pageDocument.ts`).
- One saved page is labelled "1 pages saved". `server/__tests__/heldSite.ts` waits for that text, so change both.
- The Reader and the Links tab leave out `<template shadowrootmode>`, though the crawler now saves that text and follows those links.
- `PageInspector.tsx` shows `text/html, text/html` for a page whose server sends the type twice. `parseContentType` in `shared/documentKind` gives the one type.
- `inspectHtml` in `pageDocument.ts` parses XHTML sources as HTML, so a self-closing script swallows the page in Reader and Links. `isXhtml` in `shared/documentKind.ts` tells them apart. Links in `<template shadowrootmode>` are missing from the Links view.
- When a search refresh is refused, the hook now keeps the last results and reports the error. The status line shows only the error.

## For you to decide

1. **Counters.** Redirects to places your settings exclude now count as skipped, not failed. Japanese, Chinese and Thai pages show real word counts. Saved crawls keep their old numbers. I recommend keeping both.
2. **Resume starts the count of 20 failures again.** Otherwise Resume deletes the queue it just offered. Unit tests of 2.0.0 demanded the old rule, so it may have been meant. Reverting "Work through the kept queue…" restores it.
3. **Export format, unchanged.** `crawledAt` has no time zone, and Excel shows Japanese CSV files garbled because the file lacks a UTF-8 mark. I recommend changing both, but scripts that read your exports would notice.
4. **Crawl delays above 60 s** are capped at 60 s, which is still faster than such a site asks for. Obeying any delay could make a crawl take days.
5. **One new log line** in Activity: "Postponed: … asked to wait …". Please check the wording.
6. **Rendered pages, four choices.** Pop-ups are refused. A page that redirects by script to an address your settings exclude is saved as it looked before. Cookie prompts inside embedded frames are left alone. Closing the terminal ends the server at once, and the next start recovers the crawl. I recommend all four.
7. **A server error on robots.txt** lets the crawl continue without rules, as the README says. The standard asks crawlers to stay away then. I kept your documented choice. Being stricter is one condition in `RobotsService.ts`.
8. **Shorter paths.** When one shows up, "Found on" switches to the page of the shorter path, because the map draws a page below its source. I recommend keeping it.
9. **A tab that is reloaded during a crawl** can't find that crawl again, because Saved crawls lists only paused and interrupted ones. The data stays in the database. I recommend remembering the shown crawl in the browser and reopening it. That is a new feature, so I left it.
10. **A crawl that no longer exists on the server** shows as stopped in its open tab, with its results and "Crawl not found".
11. **Limits I chose.** Reading a document may take 512 MiB, or 350 MiB on a machine of that size. A rendered page may have 20 requests open at once, 4 per site. A page may leave its document 10 times. Page contents can be read 400 times a minute, so that arrow keys work in the inspector. A stalled download is cut after two minutes, before after ten seconds. I recommend all of them.
12. **Closed web components** are read like open ones, because a visitor sees them as well.
13. **Redirect loops** now fail at once with "Too many redirects". That wording is new. Before, they were retried and ended as "Document request failed".
14. **The notice when the server can't render** now reaches every tab: "Tip: Try disabling JavaScript crawling in settings for better performance". It doesn't say what is wrong. I recommend "This server can't render JavaScript. Pages are saved as they were sent."
## Known limits

- A page whose header is a web component and whose article arrives by timer alone can be saved without the article.
- A script from a server that never answers costs a page 10 s. The page is then saved as it was sent.
- Several `X-Robots-Tag` lines arrive joined into one, and such a line can be misread.
- PDF pages that are mostly right-to-left are laid out from the left.
- The database file can exceed `MAX_STORAGE_MB` slightly.
- The benchmark's crawl and rendering scenarios need Linux.
- On phones of 320 px a notice covers the map's zoom buttons while it is shown.

## Learned

- My mistake at 21:03 UTC: commit `7a9d1df` also carried a link named `node_modules`, which broke the install in the checkout for under a minute. That push went out without the gate, because the hook couldn't find lefthook. `447a476` removed the link and passed the full gate, and `.gitignore` now matches such links.

- Pushing runs the whole gate through lefthook, so a push is the proof. No separate run needed.
- Playwright 1.66 wants a newer Chromium than this container has. `resolveChromiumExecutable` finds the installed one: always launch through it.
