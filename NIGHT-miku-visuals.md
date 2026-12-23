# Visual night, 23–24 December 2026

Report: written at the end. Until then this file is the working memory.

## The idea

**The crawl is hair: every page hangs at the end of its own strand, and a finished crawl is braided into one plait that belongs to that site alone.**

## Decisions

- Ren chose Hatsune Miku as the singer. This session doesn't draw her, because she is a well-known copyrighted character. Another session adds her. This one builds only the map, scenes and screens that need no character.
- The original singer I had started, Tadori, does not go into the app.
- Terms Ren passed on, which I have not opened: <https://piapro.net/intl/en_for_creators.html>, <https://piapro.jp/license/character_guideline>. Ren asked for the credit line, "unofficial fan work", and her artwork marked CC BY-NC 3.0, outside the MIT licence. That comes with the artwork.

## Handed over for the character

- `src/singer/mane.ts`: hair physics. Strands follow any drawn curve and settle to rest.
- `src/singer/performer.ts`, `pose.ts`: springs between poses, expressions, blinking, gaze, cloth.
- `src/singer/geometry.ts`: splines and ribbons.
- `src/singer/draw.ts`, `src/scenes/lobby.ts`: the drawing of Tadori and her first screen. Nothing imports them. Replace or delete them.
- `src/scenes/stage.ts`, `SceneCanvas.tsx`: the canvas loop. It draws only while something moves, lowers its own resolution and frees its memory.

## Look

- One renderer, Canvas 2D, for the cinema and the map. No WebGL and no graphics library, so nothing depends on a graphics card.
- Every colour is a token in `src/styles/theme.css`, so the session that adds Miku can tune one file.

## Measured

- Song: 19.03 s, bars of 1.251 s. Counts at 5.14, 6.42 and 7.65 s sit on bars that start at 5.10, 6.35 and 7.60 s. A quiet breath at 10.0–10.2 s comes before the beam at 10.22 s.

## Learned

- Commit with the hooks on. A commit that switched them off was refused, and rightly.

## Next

1. The strand map and the monitor.
2. The cinema without a character: address, count, beam, landing in the monitor.
3. The end of a crawl and the braid.
4. First screen, settings, saved crawls, inspector, dialogs, messages, with a marked place for the singer.
5. README, docs, pictures, credits.
