# Kerala Lottery Scanner

Static, browser-only explorer for Kerala State Lottery results.
Loads a ~1 MB Parquet snapshot into [DuckDB-WASM](https://duckdb.org/docs/api/wasm/overview) and runs SQL entirely in your browser. No server, no tracking.

**Live site:** https://isuryanarayanan.github.io/lottery-scanner/

## What it does

Pick a 4-digit "set" (e.g. `3100`) and the app shows you, in the same shape as the manual lottery notebook:

- **Ledger view** — every draw in your date window, with chips showing which numbers in the 3100–3199 block won which prize tier.
- **10×10 heatmap** of last-2-digit frequencies (find your hot/cold endings).
- **Top 10 hot / cold endings** for the chosen filter.
- **Jackpot tickets** in the chosen set (1st/2nd/3rd prize + consolation).

Filters: lottery code (KR / SM / BT / SS / DL / KN / SK / W / NR / FF / AK / BR), rolling window (30/90/365/all), or custom From/To range.

## How it's deployed

This repo only contains the published artifact:

```
index.html      # markup
app.js          # DuckDB-WASM queries + Plotly charts
style.css       # styling
data.parquet    # the dataset (~1 MB, zstd+dictionary)
meta.json       # row count, date range, lottery codes, prize amounts
```

Source data is scraped & built privately, then committed here. GitHub Pages serves the folder verbatim.

## Updating the data

Done from a separate private workspace that holds the scraper. The refresh ritual there is one command:

```bash
./scripts/refresh.sh --commit
```

That runs discover → fetch → parse → build → `git commit && git push` from this `site/` repo.

## Local preview

```bash
python3 -m http.server 8000
# open http://127.0.0.1:8000/
```

You **cannot** preview by double-clicking `index.html` — browsers block `fetch()` of `data.parquet` from `file://` origins.

## Tech

- [DuckDB-WASM](https://duckdb.org/docs/api/wasm/overview) — SQL on Parquet, in the browser
- [Apache Arrow](https://arrow.apache.org/) — zero-copy result decoding
- [Plotly.js](https://plotly.com/javascript/) — heatmap rendering

## Data attribution

Results scraped from a public mirror of Kerala State Lotteries Department draws. This site is for personal research only and is not affiliated with the Kerala State Lotteries Department or the Government of Kerala. Always verify winnings against the official gazette.
