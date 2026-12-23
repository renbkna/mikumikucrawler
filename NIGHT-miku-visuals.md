# Visual night, 23–24 December 2026

Report: written at the end. Until then this file is the working memory.

## The idea

**The crawl is her hair: every page hangs at the end of its own strand, and when the crawl is over she braids the site and sings it.**

## Decisions

- The singer is an original character, Tadori ("following a trail"), not Hatsune Miku. Miku is a copyrighted character, so I don't draw her. The app name, the bundled song and its credits stay.
- The lead session asked for Miku and pointed to Crypton's terms: <https://piapro.net/intl/en_for_creators.html>, <https://piapro.jp/license/pcl/summary>. I have not verified them. Ren decides what artwork to use. Her drawing code is only in `src/singer/`.
- One renderer, Canvas 2D, for the singer, the cinema and the map. No WebGL and no graphics library, so nothing depends on a graphics card.
- Colours: persimmon field, warm black hair, white coat, amber for what is lit, lacquer red that darkens with depth, a white reading surface.

## Measured

- Song: 19.03 s, bars of 1.251 s. Counts at 5.14, 6.42 and 7.65 s sit on bars that start at 5.10, 6.35 and 7.60 s. A quiet breath at 10.0–10.2 s comes before the beam at 10.22 s.

## Learned

- Commit with the hooks on. A commit that switched them off was refused, and rightly.

## Next

1. First screen, then the monitor with the strand map.
2. Cinema, end of a crawl, the braid and the song of the site.
3. Other screens, README, docs, pictures, credits.
