# configuration

[quick start](../README.md#quick-start) · [crawl settings](../README.md#settings) · [deployment](deployment.md)

copy [`.env.example`](../.env.example) to `.env` to change the database path, storage
budget, browser executable or port. Vite proxies backend routes to `PORT` in
development. the [interactive API](http://localhost:3000/openapi) and
[OpenAPI JSON](http://localhost:3000/openapi/json) are available in development only.
the backend defaults to <http://localhost:3000>.

## storage

> [!WARNING]
> **Only the current [SQLite schema](../server/storage/schema.sql) is supported.**
> startup creates an empty database or opens a matching one. if the schema
> differs, startup stops. there are no migrations or automatic resets.
> set `DB_PATH` to a new file to start fresh. use a new data volume with Docker.

one server process owns the SQLite file at `DB_PATH` (default `./data/crawler.db`).
the default `MAX_STORAGE_MB` budget is 2,048 MiB. to make room, the crawler can remove the oldest
completed, stopped or failed runs. active, paused and interrupted runs are protected.

## rendering and memory

active crawls share a Chromium process. each rendered page gets a separate
browser context. **Parallel jobs** defaults to five per crawl. with `bun run dev`,
you can raise it to ten to render more pages concurrently. the shared browser
limit is ten in local development and five in production, on Render and in
other environments. static HTTP requests do not consume browser slots.
page delays, robots rules and memory checks still apply.

the browser closes after the last dynamic crawl. separate worker processes read
the documents, up to two for HTML and JSON and one for PDF, so a document can
neither hold up the server nor fill its memory. workers end after 15 idle seconds
and usually take 70 to 200 MiB each. a document fails beyond any of these limits,
or when its worker reaches 512 MiB:

| Document | Size after decompression | Content                                              | Reading time |
| -------- | ------------------------ | ---------------------------------------------------- | ------------ |
| HTML     | 2 MiB                    | 50,000 nodes in the body                             | 5 seconds    |
| JSON     | 2 MiB                    |                                                      | 5 seconds    |
| PDF      | 50 MiB                   | 1,000 pages, 1 MiB of text in at most 200,000 pieces | 30 seconds   |

each element, comment and stretch of text between tags is a node, also when that
text is only a line break. a rendered page is measured once more as the browser
shows it. **Issues** says "Response too large" or "Content processing failed", and
the server log names the limit behind the second one.

`MEMORY_THRESHOLD_MB` defaults to 600 MiB (350 on Render). before launching
Chromium or opening a page, the server checks its own RSS, without workers and
browser, and, in Docker and Podman, the container's memory counter when
available. at the threshold it falls back to static fetching. already running
pages can still grow, so set a container limit and leave headroom for the
browser and the workers.

with JavaScript rendering on, Chromium can proceed immediately if the page is
readable. on initially empty pages or after dismissing a consent prompt, it
waits up to four seconds for visible text to stay stable for 300 ms.
text that only web components show may be a header or a cookie note, so nothing
may be loading during those 300 ms either.
a stable navigation menu can finish that wait early when there’s no loading
indicator or empty main region. its links can be followed without saving
the menu as an article. a loading label alone doesn't count as readable text. HTML with
neither readable text nor links counts as a failure.
of all buttons on a page, it presses only the one that accepts a visible consent
prompt. a prompt that stays open is saved with the page, except on YouTube, where
it hides the real page and counts as a failure.
page scripts can send `POST` and `PUT` requests. pop-ups they open stay empty.
text and links in web components are saved as well, also from closed shadow roots
that the HTML declares or `attachShadow` creates.
a page that is open and then starts a download, or tries to go somewhere the crawl
may not, is saved as it was.

## links, retries and robots.txt

external navigation and media counting are independent. the API requires
both `followExternalLinks` and `countMedia` as booleans. unknown crawl options,
including the retired `crawlMethod` and `saveMedia` fields, return HTTP 422.

HTTP 429 and 503 responses with a valid `Retry-After` delay further requests
to that hostname, including after a pause. this also applies when robots.txt gets
such a response. the 30-second limit on locally calculated retry delays does not
shorten a server deadline.

if robots.txt still fails after that delay, the crawl continues with the last
rules the server remembers from that site, or without rules. it remembers up to
100 sites, fewer when their files are very long, and forgets them on a restart.
of a robots.txt larger than 512 KiB, the lines in the first 512 KiB apply.

a page that redirects to where robots.txt, the external links setting or a full
hostname budget does not let the crawl go counts as skipped, like a direct link there.
a page that redirects in a circle or more than ten times fails without another try.

**Per domain** also counts the addresses that are still queued. each holds a place of its
hostname until it ends, and a link found while all places are taken isn't queued.
once it ends it counts for the hostname that its redirects led to. an address that
robots.txt excludes gives its place back.

page-level robots rules apply to generic directives and those addressed to
the configured crawler. inactive templates do not supply metadata or media.

the crawler checks discovered links in batches up to **Parallel jobs**, with at
most ten simultaneous robots.txt downloads across runs. within a batch, link
order decides which URLs get the remaining slots. ready pages can start while
the next batch is still checking rules.

backoff and robots rules can increase the page delay, to 60 seconds at most. a
site that asks for a longer crawl delay gets 60 seconds. the delay is measured
between requests as they leave, not as pages start. requests to one hostname leave
in the order they became ready, so a redirect goes before pages that haven't started.
waiting for that turn, for a browser page or for other PDFs uses up neither the
network timeout nor the page processing limit. the four seconds that an empty rendered
page gets to show text stand still too while it waits to go on to another page. when a
hostname stays closed for long, a page that waits for it goes back to the queue without
using a retry.

## stored content

for static HTML and for JSON, a byte order mark takes priority over the HTTP
charset. HTML can also declare its encoding in the first 256 KiB of the document's
head. undeclared text defaults to UTF-8.

**Skip original source** still retains extracted text. JSON documents retain
their text, including large numeric identifiers. a top-level JSON string is
indexed and exported as its decoded text.
