# Pitch

The business pitch for devex-hackathon, which the hackathon rules ask for
alongside the code.

| File | What it is |
|------|------------|
| [`pitch.pdf`](pitch.pdf) | The pitch, 15 pages |
| [`pitch.html`](pitch.html) | Its source |
| [`talk-track.md`](talk-track.md) | Spoken notes for a 20-minute call, page by page |

Dollar figures use ADA = $0.13 (CoinGecko, 10 December 2026). Audit quotes come
from AlphaGrowth's *Cardano DeFi Ecosystem Audit*, published 18 September
2026; page numbers are PDF pages. Preprod transactions and measured costs come
from the repository [README](../README.md) and
[`deployments/preprod.json`](../deployments/preprod.json).

## Rebuild the PDF

Any Chromium or Chrome browser prints the source to the PDF, with no network
access needed (the page uses system fonts):

```bash
chromium --headless --no-pdf-header-footer \
  --print-to-pdf=pitch/pitch.pdf "file://$PWD/pitch/pitch.html"
```

Run it from the repository root.
