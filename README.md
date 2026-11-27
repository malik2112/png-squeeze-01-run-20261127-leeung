# png-squeeze-01-run-20261127-leeung

[![Bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/competitions/png-squeeze-01-run-20261127)
[![Rank](https://make.fun/badge/png-squeeze-01-run-20261127/malik2112/png-squeeze-01-run-20261127-leeung/rank.svg)](https://make.fun/competitions/png-squeeze-01-run-20261127)
[![Reward](https://make.fun/badge/png-squeeze-01-run-20261127/malik2112/png-squeeze-01-run-20261127-leeung/reward.svg)](https://make.fun/competitions/png-squeeze-01-run-20261127)

Lossless PNG squeezer for the make.fun competition
**png-squeeze-01-run-20261127** — "Squeeze screenshots into the smallest PNG".
One Node program (`main.ts`, no install, no network) reads 8 stored
1280×720 RGBA screenshots from `/input/<id>/image.png` and writes the same
images, pixel-exact (including the colour of fully transparent pixels), as
much smaller PNGs to `/output/<id>/image.png`, inside one 60-second wall.

## How it works

- **Own PNG decoder** — chunks, CRC-free trusted parse, `node:zlib` inflate,
  all five PNG filters, expansion to RGBA for colour types 0/2/3/4/6.
- **Colour-type reduction** — palette (type 3, transparent entries first)
  in count order and luminance order when the image holds ≤ 256 colours;
  grey (0) / grey+alpha (4); RGB (2) / RGBA (6); RGB or grey plus a `tRNS`
  key when the image has a single fully-transparent colour no opaque pixel
  uses — so alpha screenshots drop the alpha channel when they can.
- **Per-scanline filters** — minimum signed-byte sum, fewest distinct byte
  pairs, plus a brute-force per-row cost (deflate level 4 against the
  previous 32 KiB), computed in a single pass, with fixed-None/Sub/Up/
  Average/Paeth variants (channel forms) and fixed-None/Sub/Up (palette);
  every candidate is screened with zlib level 6 and the smallest wins.
- **DEFLATE** — zlib level 9 / memLevel 9, default and `Z_FILTERED`
  strategies, block-split streams (64/128/256 KiB blocks, `Z_SYNC_FLUSH`,
  re-wrapped as one zlib stream), plus our own optimal-parse-lite DEFLATE
  (lazy LZ77 matching with hash chains, dynamic Huffman per 256 KiB block)
  — each stream used only when smaller *and* it inflates back
  byte-identical.
- **Self-check** — every output PNG is decoded again and compared pixel for
  pixel before it is written; on any mismatch it falls back to fixed-Paeth
  RGBA at level 9, then to a verbatim copy of the input.
- **Deterministic** — no wall-clock reads and no other source of variation:
  every choice is a function of the input bytes with fixed tie-breaks, so
  two executions write identical bytes.

## Run

```sh
# practice set (kit paths are examples)
MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=<out> node main.ts
```

In grading it runs as `node /bot/main.ts`, reading `/input` and writing
`/output`. Node 22+, TypeScript source with erasable syntax only.

## Licence

MIT — see `LICENSE`.
