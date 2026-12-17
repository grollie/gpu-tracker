# GPU & Mac Studio Tracker

Daily price and availability tracker for parts for a local LLM machine:

- **GeForce:** RTX 5090
- **Ada:** L40, L40S, RTX 6000 Ada (48 GB each)
- **Hopper:** H100, H200, H800, H20
- **Blackwell:** RTX PRO 6000, RTX PRO 5000, RTX PRO 5500, B200, B300
- **Apple:** Mac Studio with M3 or M5 chips only (with caveats for 256 GB RAM or more)

Data-center cards (L40, L40S, the Hopper cards, B200, B300) are passively cooled and have no display outputs.
Many are sold as SXM modules or whole servers, which the dashboard labels.

**Dashboard:** https://grollie.github.io/gpu-tracker/

## How it works

- `fetch.js` (Node 18+, no dependencies) searches the sources below and writes `data.js`.
- `index.html` is the dashboard. It reads `data.js`, so it works from GitHub Pages or straight from disk.
- `config.json` holds the products, search terms, price floors, caveats and the Craigslist city list.
- A scheduled task runs `node fetch.js` once a day. With `"publish": true` in `config.json`, each run commits and pushes the new `data.js`.

## Sources

NVIDIA store finder, NowInStock, Bing Shopping (which carries offers from eBay, Amazon, Newegg, B&H and others),
Walmart, Best Buy, Central Computers, Apple, Craigslist (41 US metro areas), Reddit swap forums and Slickdeals.

eBay's own search needs a free developer key. Put it in `ebay.local.json` (ignored by git), never in `config.json`:

```json
{ "clientId": "YOUR-APP-ID", "clientSecret": "YOUR-CERT-ID" }
```

## Reading the dashboard

- **In stock** means a store confirmed it is buyable. **Listed** means an active ad or offer whose stock is not confirmed.
- Listings priced at or under the floors in `config.json` get a low-price warning. That is a pattern, not proof of anything.
- Second-hand listings are unverified. Confirm the serial number with the manufacturer before paying.

## Run it yourself

```
node fetch.js                  # full run
node fetch.js --no-publish     # full run without pushing to GitHub
node fetch.js --only=walmart   # test one source, writes nothing
node serve.js                  # optional viewer at http://localhost:4174
```
