# Tapworthy · Eternal SBI Card Teaser

Premium cinematic **9:16** research teaser (~11.2s) for Tapworthy’s upcoming Eternal SBI Credit Card brief.

## Deliverable

- `exports/tapworthy-eternal-sbi-teaser-9x16.mp4` — final vertical MP4 (H.264 + AAC)
- `index.html` — self-playing timed composition (dark luxury, card reveal, brand flashes, endcard)
- `record.mjs` — Playwright capture + ffmpeg mux pipeline

## Preview locally

```bash
cd teaser
npx --yes serve -l 4173 .
# open http://127.0.0.1:4173/?autoplay=1
```

## Re-render

```bash
cd teaser
npm install
npx playwright install chromium
node record.mjs
```

## Sequence

1. A NEW CREDIT CARD. A LOT TO KNOW.
2. ETERNAL × SBI CARD + 3D card reveal
3. Benefits. Cashback. Fees. Hidden T&Cs. + Zomato / Blinkit / District / cashback flashes
4. We've done the research.
5. RESEARCH BY TAPWORTHY · ALL YOU NEED TO KNOW. BEFORE YOU APPLY.
