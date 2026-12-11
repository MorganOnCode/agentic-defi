# Pitch

The business pitch for devex-hackathon, which the hackathon rules ask for
alongside the code.

| File | What it is |
|------|------------|
| [`pitch.pdf`](pitch.pdf) | The pitch, 15 pages |
| [`pitch.html`](pitch.html) | Its source |
| [`one-pager.pdf`](one-pager.pdf) | The pitch on one A4 page |
| [`one-pager.html`](one-pager.html) | Its source |
| [`talk-track.md`](talk-track.md) | Spoken notes for a 20-minute call, page by page |
| [`assets/`](assets) | The mascot artwork and the Inter font both pages embed |

Dollar figures use ADA = $0.13 (CoinGecko, 10 December 2026). Audit quotes come
from AlphaGrowth's *Cardano DeFi Ecosystem Audit*, published 18 September
2026; page numbers are PDF pages. Preprod transactions and measured costs come
from the repository [README](../README.md) and
[`deployments/preprod.json`](../deployments/preprod.json).

## Rebuild the PDFs

Both pages use the project homepage's look: its night indigo and violet
accent, the Inter typeface and the mascot artwork. The cover and header are
dark; the other pages stay light for reading and printing.

Any Chromium or Chrome browser prints the sources to the PDFs, with no network
access needed (Inter and the pictures come from `assets/`):

```bash
for f in pitch one-pager; do
  chromium --headless --no-pdf-header-footer \
    --print-to-pdf=pitch/$f.pdf "file://$PWD/pitch/$f.html"
done
```

Run it from the repository root. Inter is kept as three static weights instanced
from the variable font of `@fontsource-variable/inter` 5.2.8, because Chromium
prints a variable font as Type 3 glyphs; its licence, the SIL Open Font
License 1.1, is in [`assets/Inter-OFL.txt`](assets/Inter-OFL.txt).
