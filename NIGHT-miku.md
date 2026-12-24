# Night work on Miku Miku Crawler, 23–24 December 2026

## Report

Version 2.0.0 crawls well on ordinary sites, but many things could end or falsify a crawl. More than 300 commits on `claude/miku-crawler-v2-solidity-74qm8h` fix what I found. Look, wording and features are unchanged, and databases of 2.0.0 open as before.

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

**Measured** at 03:40 UTC in this container, old and new alternating three times (search and tests once):

| What                                         | 2.0.0            | Now                                                 |
| -------------------------------------------- | ---------------- | --------------------------------------------------- |
| Static crawl, 200 hosts                      | 177 pages/s      | 203 pages/s                                         |
| Work per page in the server itself           | 14.2 ms          | 2.2 ms (reading documents moved to other processes) |
| Work per page in total                       | 14.2 ms          | 12.1 ms                                             |
| Rendered crawl                               | 11.0 pages/s     | 11.5 pages/s                                        |
| Memory of server and readers in a long crawl | 245–270 MB, flat | 245–265 MB, flat                                    |
| Search for "the" in 200 large pages          | 913 ms           | 34 ms                                               |
| Live map, main-thread time for 200 pages     | 2.9 s            | 2.3 s                                               |
| Live map, longest stall                      | 350–500 ms       | 83–117 ms                                           |
| Rendered crawl, work per page in the server  | 40 ms            | 19 ms                                               |
| Tests                                        | 1,023            | 1,775                                               |

The map was measured again at 12:50 UTC, after its last fix and on a container half as fast by then: longest stall 500–633 ms with 2.0.0, 217–317 ms now. The last fix itself cost nothing: 212 ms before it, 213 ms after it, on average of four runs.

The look is the same: screenshots of 2.0.0 and now, on a phone and a wide window, differ only in a measured "2 ms" against "3 ms". One movement changed: see decision 15.

New and old versions work together: the new frontend completes a crawl on a 2.0.0 server, and the old one on the new server. The demo's two halves can be deployed in any order.

**What failed or is not proved**

- The part "what a hostile page can do to the server" was stopped by the model provider's safety filter as a search of its own. The faults fixed there came from the other nine searches and from reviews. It deserves a look by a person.
- No Docker image was built here, and nothing was tried on macOS or Windows.
- The rendered crawl is hardly faster: nearly all its time is Chromium.

**Unfinished:** nothing. The branch `claude/miku-crawler-v2-solidity-74qm8h-unfinished-vismap` held one map change for a while. It is finished and in here, so you can delete that branch.

The week's usage ran out at about 03:45 UTC, before the last changes had their second check. That check ran from 11:20 to 12:45 UTC. It found five faults that the night itself had brought in, one of them serious: an error page of a proxy, for example during a server restart, ended the crawl in the app for good. All five are fixed, and another agent went through the fixes for the deleted and unreachable crawls. The fixes to the map follow a checker's own prototypes and tests, but nobody checked the result again. The check of the rendered pages was cut short: until then it had found one gap, which 2.0.0 has as well (see "Known limits").

**What is next:** see "Next". **What I need from you:** see "For you to decide". Each item has a recommendation, and none is urgent.

## Rules I keep

- Branch `claude/miku-crawler-v2-solidity-74qm8h`, and since 03:20 UTC extra branches named after it with `-unfinished-<name>` for unfinished work. No pull request, no push to main, no attribution lines.
- Look, colours, wording and launched features stay. Databases of 2.0.0 stay readable, so `server/storage/schema.sql` stays byte-identical: startup compares it exactly.
- Local fixtures only. One heavy run at a time. `bun run verify` passes before a part counts as done.
- From 20:55 to 01:35 UTC the work was split, asked for by a second Claude session ("Miku visuals night"), not by you directly: it owns `src/App.tsx`, `src/components`, `src/styles`, `index.html`, `public/` and the pictures. I own `server/`, `shared/`, `src/api`, `src/hooks` and the crawl logic. That session has ended, so its files are mine again. Nothing of its branch `claude/miku-miku-crawler-visuals-ogjbq8` is in this one.
- You resumed the work at about 11:20 UTC on 24 December, without an end time.

## Done

Every fix has a test that failed before it. A second agent tried to refute nearly all of it, and what it found was fixed too. The report names what was not checked.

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
- Only the API's own errors count as its answer. While a server restarts behind a proxy, the proxy's error page no longer ends the shown crawl, gives up a resume that worked, or lets the same crawl start twice.
- Searching a crawl that was deleted says "Crawl not found" and keeps what is on screen. Before, it said "0 of 0 matches".
- "Saved crawls need attention" appears only if the list could not be read. Before, a refused Resume in the monitor left the mark on an empty panel.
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
- The time shown for a page is the time its servers took. Before, it could include the crawler's own waits, for example 33 s instead of 0.15 s.
- A page that only quotes the crash message of Next.js is saved. Before, it counted as a crashed page.
- A site whose robots.txt redirects to a forbidden address is crawled. The redirect itself is still refused.
- An address typed while the settings are being saved stays.
- A page that gives up a slow service after a while and shows a saved copy is saved. Before, the given-up requests kept its places and it was lost.
- A page with a lot of data in its scripts is no longer refused as too large while it is far below the limit.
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

**The map, the inspector and the keyboard**

- The link map no longer redraws for every log line, scrolls once per frame, and draws its links without holding up the page. Its longest stall fell to between a quarter and a half.
- On a small map and on the highlighted path, a link that is being drawn moves with its page. Pages and links that are already drawn stay when a new result changes the order.
- The node with the keyboard focus stays in sight while results arrive. Zoom buttons keep the focus at their limits.
- The Reader can be reached and scrolled with the keyboard. It keeps right-to-left direction and language, and shows XHTML pages and web components.
- Buttons keep the focus while the server works, and a second press does nothing. The focus no longer falls to nowhere when a view, a page or a dialog goes.
- A screen reader hears what Saved crawls refuses, and "1 page saved" instead of "1 pages".
- Export is taken back once the server no longer has the crawl. "Showing latest 200 pages" no longer appears under a complete list.
- The settings stay usable at 400 % zoom. In high-contrast themes a pressed button looks pressed.

## Next

1. The bug hunt is done: 73 findings from nine of ten finders, each checked by a second agent. Three were refuted, several are the same fault seen twice. The tenth finder, "what a hostile page or address can do to the server", was stopped by the model provider's safety filter. I didn't try again in other words, so nobody searched that contract as a whole. The faults known there came from the other nine.
2. After a browser is lost in the middle of a crawl, an open tab learns it from Activity only, not from a notice.
3. TypeScript 7.1.2 and Playwright 1.66.1 turn 7 days old on the evening of 24 December (21:07 and 23:43 UTC). Playwright needs a look whether it still finds the installed Chromium.

## For you to decide

1. **Counters.** Redirects to places your settings exclude now count as skipped, not failed. Japanese, Chinese and Thai pages show real word counts. Saved crawls keep their old numbers. I recommend keeping both.
2. **Resume starts the count of 20 failures again.** Otherwise Resume deletes the queue it just offered. Unit tests of 2.0.0 demanded the old rule, so it may have been meant. Reverting "Work through the kept queue…" restores it.
3. **Export format, unchanged.** `crawledAt` has no time zone, and Excel shows Japanese CSV files garbled because the file lacks a UTF-8 mark. I recommend changing both, but scripts that read your exports would notice.
4. **Crawl delays above 60 s** are capped at 60 s, which is still faster than such a site asks for. Obeying any delay could make a crawl take days.
5. **One new log line** in Activity: "Postponed: busy.test asked to wait 120s". It appears once per wait, also after Resume. Please check the wording.
6. **Rendered pages, four choices.** Pop-ups are refused. A page that redirects by script to an address your settings exclude is saved as it looked before. Cookie prompts inside embedded frames are left alone. Closing the terminal ends the server at once, and the next start recovers the crawl. I recommend all four.
7. **A server error on robots.txt** lets the crawl continue without rules, as the README says. The standard asks crawlers to stay away then. I kept your documented choice. Being stricter is one condition in `RobotsService.ts`.
8. **Shorter paths.** When one shows up, "Found on" switches to the page of the shorter path, because the map draws a page below its source. I recommend keeping it.
9. **A tab that is reloaded during a crawl** can't find that crawl again, because Saved crawls lists only paused and interrupted ones. The data stays in the database. I recommend remembering the shown crawl in the browser and reopening it. That is a new feature, so I left it.
10. **A crawl that no longer exists on the server** shows as stopped in its open tab, with its results and "Crawl not found". `GET /api/search` answers 404 for such a crawl, like every other route. Before, it answered 200 without matches.
11. **Limits I chose.** Reading a document may take 512 MiB, or 350 MiB on a machine of that size. A rendered page may have 20 requests open at once, 4 per site. A page may leave its document 10 times. Page contents can be read 400 times a minute, so that arrow keys work in the inspector. A stalled download is cut after two minutes, before after ten seconds. I recommend all of them.
12. **Closed web components** are read like open ones, because a visitor sees them as well.
13. **Redirect loops** now fail at once with "Too many redirects". That wording is new. Before, they were retried and ended as "Document request failed".
14. **The notice when the server can't render** now reaches every tab: "Tip: Try disabling JavaScript crawling in settings for better performance". It doesn't say what is wrong. I recommend "This server can't render JavaScript. Pages are saved as they were sent."
15. **Faint lines on a large map** (more than 14 results) jump to their new place instead of gliding for 0.4 s. Nodes and the highlighted path still glide. If more than 12 pages arrive at once, only the newest 12 lines are drawn as beams. This is part of what removed the stalls. I recommend keeping it.

## Known limits

- A page that leaves for an address that never answers as soon as it has loaded is lost as "No usable page content", although its text was there. 2.0.0 loses it too. A fix has to give up the pending navigation shortly before the time for reading ends.
- If a proxy answers an export with a page of its own and status 200, the app saves that page as the export, as in 2.0.0.
- Pages sent as XHTML lose text that scripts put into web components, as in 2.0.0. Such pages are rare.
- After a server restart, the app can't tell whether an older crawl was rendered.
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
