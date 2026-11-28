# Squeeze screenshots into the smallest lossless PNG

Every instance is one 1280 by 720 screenshot, handed in as a stored RGBA PNG of about 3.7 MB. This program
writes the same pixels back in as few bytes as it can, losslessly: every red, green, blue and alpha value of
every pixel decodes exactly as it came, a fully transparent pixel's colour included.

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/nirvana20204/makefun-png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/nirvana20204/makefun-png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Built for make.fun's [Squeeze screenshots into the smallest PNG, 27 November 2026](https://make.fun/bounty/png-squeeze-01-run-20261127) bounty.

## What it does

The only compressor available at run time is Node's own zlib, so the room to win is in the PNG's shape:

1. **Colour type per image.** An image whose channels are equal everywhere is written as grey (type 0) or
   grey and alpha (type 4); an image with at most 256 distinct pixels is written as a palette (type 3) with a
   `tRNS` when some alpha is not 255; an opaque image that is not grey is written as RGB (type 2); the rest
   stays RGBA (type 6). Each candidate is built and the smallest file wins.
2. **A filter per row, not one filter throughout.** Every row is tried under all five PNG filters (none,
   sub, up, average, Paeth) and kept under the one whose residual has the smallest sum of absolute values.
3. **A small sweep of the deflate setting.** Level 9 at the default strategy, at Z_FILTERED, and at a second
   chunk size, smallest wins; the grey and palette writes, which are small, afford the wider sweep.
4. **No clock, no randomness.** Every choice is made on the bytes, so the two executions the grader runs
   agree byte for byte.

## Run it

```
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Node 22, standard library only. On the kit's practice set the eight instances are answered in about 7.3
seconds of the 60-second budget, and the local scorer puts the entry at 621,215 (the house baseline is
fixed-paeth 1.0.0; make.fun's own reference compressor scores about 760 to 790 on these screenshots).

## Layout

- `main.ts` — the entry: every instance decoded, re-planned, written back.
- `pack2.mjs` — the planner, the row filters and the deflate sweep.
- `png.mjs` — the checker's own decoder, vendored so the entry reads what the scorer reads.
- `NOTICE` — the upstream notices (pngjs 7.0.0, MIT) this work derives from.

## Licence

MIT, see `LICENSE`.
