<p align="center">
  <a href="./public/beam.webm">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="./src/beam-strip.webp" />
      <img src="./.github/assets/beam.webp" alt="Miku Miku Beam! Open the full-resolution video" width="800" />
    </picture>
  </a>
</p>

<h1 align="center">🌸 Miku Miku Crawler 🌸</h1>

<p align="center">
  <b>💌 a Miku-themed web crawler with a live link map and page inspector.</b>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-2.0.0-39c5bb" alt="Version">
  <img src="https://img.shields.io/badge/runtime-Bun-f472b6" alt="Bun">
  <img src="https://img.shields.io/badge/framework-Elysia-ec4899" alt="Elysia">
  <img src="https://img.shields.io/badge/license-MIT-39c5bb" alt="License">
  <img src="https://img.shields.io/badge/kawaii%20level-maximum-ff69b4" alt="Kawaii Level">
</p>

<p align="center">
  <a href="https://mikumikucrawler.vercel.app/"><b>live demo</b></a> ·
  <a href="#quick-start">quick start</a> ·
  <a href="docs/usage.md">user guide</a> ·
  <a href="docs/deployment.md">deploy</a>
</p>

<p align="center">
  <img src="./public/mikumikucrawler.png" alt="Miku Miku Crawler launch screen" width="800" />
</p>

<a id="quick-start"></a>

## 🚀 quick start

Requires [Bun 1.4.5](https://bun.sh). Chromium handles JavaScript rendering.

```bash
git clone https://github.com/renbkna/mikumikucrawler
cd mikumikucrawler
bun install --frozen-lockfile
bunx playwright install chromium
bun run dev
```

open <http://localhost:5173> or the URL Vite prints. no `.env` needed.

> [!IMPORTANT]
> **Follow external links** is on by default. for a first run, pick a site you have
> permission to crawl. in **Crawl settings**, turn off external links and set **Max pages** to `5`.
> with **Render JavaScript** on, page scripts can send `POST` and `PUT` requests.

choose **Miku Miku Beam!** for the animated intro or **Quick launch** to go straight to the monitor without music.

## 💚 during a crawl

- select a page in **Explorer** to highlight its path. choose an ancestor to return to it.
- search saved HTML, JSON and PDF text in **Pages**. pin a page to keep reading as new ones arrive.
- check **Issues** for failed requests, skipped pages and redirects.
- **Pause crawl** keeps the queue. resume from **Saved crawls**. **Force stop** clears it.
- export saved pages as JSON or download a CSV without page content.

<a id="settings"></a>

<details>
<summary>⚙️ <b>crawl settings and defaults</b></summary>

| Setting               | Default | What it controls                                                                                 |
| --------------------- | ------- | ------------------------------------------------------------------------------------------------ |
| Follow external links | On      | Allow page navigation to other origins, including subdomains                                     |
| Crawl depth           | 2       | 1–5 hops from the starting URL                                                                   |
| Max pages             | 50      | 1–200, including skipped and failed pages                                                        |
| Per domain            | 0       | 0–1,000 per hostname. Zero means unlimited.                                                      |
| Parallel jobs         | 5       | 1–10 pages at once                                                                               |
| Retry limit           | 3       | 0–5 retries per page for retryable failures                                                      |
| Page delay            | 1 s     | 200–10,000 ms between document requests to the same hostname, redirects included                 |
| Render JavaScript     | On      | Use Playwright with Chromium for dynamic pages                                                   |
| Respect robots.txt    | On      | Check exclusions and crawl delays. If rules are unavailable, the crawler logs why and continues. |
| Skip original source  | Off     | Omit original HTML and JSON while keeping extracted text for search and JSON export              |
| Count media           | Off     | Count unique image, video and audio references among up to 1,000 candidates per page             |

</details>

## 📚 docs

<a id="storage"></a>
<a id="deployment"></a>

- [using the crawler](docs/usage.md) · search, inspect, resume and export
- [configuration](docs/configuration.md) · SQLite, storage limits and browser settings
- [deployment](docs/deployment.md) · Bun and Docker
- [contributing](.github/CONTRIBUTING.md) · tests, coverage and mutation testing

## 🌱 roadmap

- discover URLs from sitemaps and filter them by pattern
- detect duplicate content and export pages as Markdown
- reopen and compare saved crawls
- support bounded infinite scrolling

## 💌 credits

built by [renbkna](https://github.com/renbkna), inspired by [Sammwy’s MikuMikuBeam](https://github.com/sammwyy/MikuMikuBeam).

music and [beam footage](https://www.youtube.com/watch?v=LaEgpNBt-bQ&t=95s) from
[SAWTOWNE — M@GICAL☆CURE! LOVE ♥ SHOT! feat. Hatsune Miku](https://www.youtube.com/watch?v=LaEgpNBt-bQ).
the landing portrait is a single AI-assisted redraw based on the [official video thumbnail](https://i.ytimg.com/vi/LaEgpNBt-bQ/maxresdefault.jpg). the launch illustrations are AI adaptations.

[MIT license](LICENSE)
