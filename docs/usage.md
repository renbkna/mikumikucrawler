# using Miku Miku Crawler

[quick start](../README.md#quick-start) · [crawl settings](../README.md#settings) · [configuration](configuration.md)

## launch

**Miku Miku Beam!** starts the crawl while the homepage fades to black. the countdown starts five seconds into the music. the monitor opens immediately after the beam.
tap the black screen, press **Escape**, or use **Skip intro** to go straight to the monitor. the crawl continues.
reduced motion skips the animation. **Quick launch** also skips the music.

## follow a crawl

the heart meter shows saved pages against the configured limit. the live percentage tracks crawl progress. once the run finishes, the outcome and scanned count replace the percentage.

- **Explorer** traces the link that put each URL in the queue. that is the first one found, unless a shorter path from the starting page shows up before the page is finished. crawl depth counts along the same path. select a node to inspect it and light up its discovery path. choose an ancestor in the path above the map to jump back to it. **Found on** opens the immediate source page.
- **Pages** searches across saved pages and shows up to 100 matches. a term matches the beginning and other forms of a word, and any part of text written without spaces, such as Japanese or Thai. PDF text is searchable, but the original PDF isn't stored.
- **Issues** shows failures, skips and HTTP redirects. the inspector keeps the last redirect destination across retries. status and fetch time refer to the final attempt, including rendering and interrupted responses. the fetch time leaves out the crawler's own waits, such as the page delay before a redirect. browser history changes alone don't count as redirects.
- **Activity** shows live requests, retries and errors. log messages are temporary.

## inspect a page

the inspector follows the newest saved page. while a crawl is fast, it loads the text of one page every
two seconds. a page you select loads at once. select a page in **Pages** to pin it,
even if it later drops out of the search results. **Follow latest** clears the search and returns to the newest page.

- **Reader** displays saved HTML offline with embedded images, without site scripts or external styles.
- **Links** filters internal and external links. **Captured** marks URLs in the crawl’s page list. the inspector reads the first 1,000 anchors with an `href`, those in declarative shadow roots included. it leaves out every other template. it resolves relative links against the final URL after redirects and any document base.
- **Source** lets you search and copy saved HTML or JSON. **Find** searches just the open source. if the editor can't load, plain text and copying still work.

**Open original** opens the requested URL in a new tab.

## pause, resume and recover

**Pause crawl** keeps the queue. open **Saved crawls** to resume a paused or
interrupted run with its original settings. **Force stop** cancels active requests
and clears the pending queue. you can still export saved pages.

if the server can't save a crawl, for example because the disk is full, the run is
interrupted with its queue. free some space, then resume it.

a crawl also stops for good after 20 failed pages in a row. resuming a paused run
starts that count again.

if the launch response gets lost, retry with the same settings to reuse the crawl ID.
if you edit the settings first, the app checks the earlier ID. if the earlier crawl
is still active, the monitor opens it and keeps your edits for the next launch.

if the answer to a resume gets lost, the crawl stays in **Saved crawls**. resume it
again. if it already runs, the monitor opens it.

after a disconnect, `GET /api/crawls/:id/snapshot` returns the crawl state,
saved page summaries, URL results and, as `dynamicRendering`, whether its latest run renders
JavaScript. that field is missing if the server has restarted since that run. stop and resume
return the same snapshot format.

## export

**Export** downloads saved pages. JSON includes searchable text and falls back
to the original source when extracted text is empty. CSV omits the `content` column.
